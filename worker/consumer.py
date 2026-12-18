"""Lease-based processing. Processor code runs outside transactions."""
import logging
from secrets import token_hex
from threading import Event, Thread

from pymongo import ReturnDocument
from pymongo.errors import PyMongoError

LEASE_MS = 120_000
RENEW_SECONDS = 30
MAX_ATTEMPTS = 3
BACKOFF = (10, 60)
log = logging.getLogger("uvicorn.error")


class LostLease(Exception):
    pass


class PermanentFailure(Exception):
    code = "invalid"


class Unreadable(PermanentFailure):
    code = "unreadable"


class TemporaryFailure(Exception):
    def __init__(self, retry_after=0):
        self.retry_after = retry_after


def scope(job):
    return {k: job[k] for k in ("firmId", "clientId", "documentId")}


def owner(job):
    return {**scope(job), "_id": job["_id"], "token": job["token"],
            "status": "Processing", "revision": job["revision"], "stage": job["stage"],
            "$expr": {"$gt": ["$leaseUntil", "$$NOW"]}}


def due():
    return {"$or": [
        {"status": "Queued", "$expr": {"$lte": ["$nextRunAt", "$$NOW"]}},
        {"status": "Processing", "$expr": {"$lte": ["$leaseUntil", "$$NOW"]}},
    ]}


class Jobs:
    def __init__(self, db, *, digital_only=False):
        self.db = db
        self.last_firm = None
        self.digital_only = digital_only

    def transaction(self, action):
        with self.db.client.start_session() as session:
            return session.with_transaction(action)

    def document(self, job, changes, session):
        match = scope(job)
        match["_id"] = match.pop("documentId")
        match["jobId"] = job["_id"]
        if not self.db.documents.update_one(match, {"$set": changes}, session=session).matched_count:
            raise LostLease()

    def claim(self):
        # Rotate in firm ID order, then choose the oldest due item for that firm.
        eligible = due()
        if self.digital_only:
            eligible.update({"stage": "extraction"})
        query = dict(eligible)
        if self.last_firm is not None:
            query["firmId"] = {"$gt": self.last_firm}
        candidate = self.db.jobs.find_one(query, {"firmId": 1}, sort=[("firmId", 1)])
        if not candidate and self.last_firm is not None:
            candidate = self.db.jobs.find_one(eligible, {"firmId": 1}, sort=[("firmId", 1)])
        if not candidate:
            return None
        self.last_firm = candidate["firmId"]

        def take(session):
            selection = {**eligible, "firmId": self.last_firm}
            row = self.db.jobs.find_one(selection, session=session,
                                        sort=[("nextRunAt", 1), ("_id", 1)])
            if not row:
                return None
            selection["_id"] = row["_id"]
            if row["attempts"] >= MAX_ATTEMPTS:
                # A crash on the last attempt must not grant a fourth attempt.
                if not self.db.jobs.update_one(selection, {
                    "$set": {"status": "Failed", "errorCode": "interrupted"},
                    "$unset": {"token": "", "leaseUntil": ""},
                }, session=session).matched_count:
                    raise LostLease()
                self.document(row, {"state": "Failed", "stage": row["stage"],
                                    "errorCode": "interrupted"}, session)
                return None
            job = self.db.jobs.find_one_and_update(selection, [
                {"$set": {"status": "Processing", "token": token_hex(24),
                          "leaseUntil": {"$add": ["$$NOW", LEASE_MS]},
                          "attempts": {"$add": ["$attempts", 1]}}},
                {"$unset": "errorCode"},
            ], session=session, return_document=ReturnDocument.AFTER)
            if not job:
                return None
            self.document(job, {"state": "Processing", "stage": job["stage"],
                                "errorCode": None}, session)
            return job

        return self.transaction(take)

    def renew(self, job):
        result = self.db.jobs.update_one(owner(job), [
            {"$set": {"leaseUntil": {"$add": ["$$NOW", LEASE_MS]}}}])
        if not result.matched_count:
            raise LostLease()

    def guarded(self, job, update, write=None):
        def apply(session):
            if not self.db.jobs.update_one(owner(job), update, session=session).matched_count:
                raise LostLease()
            if write:
                write(session)
        self.transaction(apply)

    def checkpoint(self, job, position, write=None):
        # A processor may upsert one scoped page/chunk in the same transaction.
        if type(position) is not int or position < 1:
            raise ValueError("Expected positive checkpoint")
        self.guarded(job, {"$max": {"checkpoints." + job["stage"]: position},
                           "$inc": {"guardVersion": 1}}, write)

    def transition(self, job, status, *, delay=0, error=None, publish=None):
        advance = status == "Queued" and not error
        if advance and job["stage"] != "extraction":
            raise ValueError("Only extraction can advance to indexing")
        if publish and status != "Ready":
            raise ValueError("Publication requires Ready state")
        stage = "indexing" if advance else job["stage"]
        if status == "Ready" and (not publish or stage != "indexing"):
            raise ValueError("A verified publication callback is required")
        change = {"status": status, "stage": stage,
                  "nextRunAt": {"$add": ["$$NOW", int(delay * 1000)]}}
        if advance:
            change["attempts"] = 0
            change["needsOcr"] = False
        if error:
            change["errorCode"] = error

        def finish(session):
            self.document(job, {"state": status, "stage": stage, "errorCode": error,
                                "needsOcr": False}, session)
            if publish:
                publish(session)
        self.guarded(job, [{"$set": change}, {"$unset": ["token", "leaseUntil"]}], finish)

    def fail(self, job, problem):
        if isinstance(problem, PermanentFailure):
            self.transition(job, "Failed", error=problem.code)
        elif job["attempts"] >= MAX_ATTEMPTS:
            self.transition(job, "Failed", error="exhausted")
        else:
            delay = max(BACKOFF[job["attempts"] - 1], getattr(problem, "retry_after", 0))
            self.transition(job, "Queued", error="temporary", delay=delay)


class Consumer:
    def __init__(self, db, processor=None, *, digital_only=False):
        self.jobs = Jobs(db, digital_only=digital_only)
        self.processor = processor
        self.wake = Event()
        self.stop = Event()

    def once(self):
        if self.processor is None:
            # No production processor is registered yet. Leave pending jobs untouched.
            self.jobs.db.jobs.find_one(due(), {"_id": 1})
            return False
        job = self.jobs.claim()
        if not job:
            return False
        done, lost = Event(), Event()

        def heartbeat():
            while not done.wait(RENEW_SECONDS):
                try:
                    self.jobs.renew(job)
                except (LostLease, PyMongoError):
                    lost.set()
                    return

        thread = Thread(target=heartbeat, daemon=True)
        thread.start()
        try:
            original = self.jobs.db.originals.find_one(scope(job))
            if not original:
                raise PermanentFailure()
            publish = self.processor(job, original["content"], self.jobs, lost)
            if lost.is_set():
                raise LostLease()
            if job["stage"] == "extraction":
                self.jobs.transition(job, "Queued")
            else:
                self.jobs.transition(job, "Ready", publish=publish)
        except LostLease:
            pass
        except Exception as problem:
            if not lost.is_set():
                self.jobs.fail(job, problem)
        finally:
            done.set()
            thread.join(timeout=3)
        return True

    def run(self):
        delay = 1
        while not self.stop.is_set():
            try:
                if self.once():
                    delay = 1
                    continue
            except (PyMongoError, LostLease):
                log.warning("Queue temporarily unavailable or claim superseded")
            signaled = self.wake.wait(delay)
            self.wake.clear()
            delay = 1 if signaled else min(30, delay * 2)
