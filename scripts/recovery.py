"""CI-only processor. Never imported by the worker image."""
import os
import secrets
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from bson import ObjectId
from pymongo import MongoClient
from consumer import Consumer, Jobs, LostLease, PermanentFailure, TemporaryFailure, scope
from contract import CONTRACT

client = MongoClient(os.environ["MONGODB_URI"])
db = client["recovery_test_" + secrets.token_hex(12)]
past = datetime(2000, 1, 1)


def create(firm=None):
    job = {"_id": ObjectId(), "clientId": ObjectId(), "firmId": firm or ObjectId(),
           "documentId": ObjectId(), "createdAt": past, "nextRunAt": past, "revision": 1,
           "stage": "extraction", "attempts": 0, "status": "Queued"}
    db.jobs.insert_one(job)
    db.documents.insert_one({"_id": job["documentId"], "jobId": job["_id"], "state": "Queued",
                             "clientId": job["clientId"], "firmId": job["firmId"],
                             "filename": "test.pdf", "sha256": "0"*64, "mime": "application/pdf",
                             "size": 1, "uploadedBy": "test", "createdAt": past})
    db.originals.insert_one({**scope(job), "content": b"x"})
    return job["_id"]


def get(key):
    return db.jobs.find_one({"_id": key})


def denied(fn):
    try:
        fn()
    except LostLease:
        return
    raise AssertionError("Stale lease accepted")


def publish(session):
    db.test_publications.insert_one({"_id": "verified"}, session=session)


def race_and_resume():
    key = create()
    barrier = threading.Barrier(2)

    def run(_):
        barrier.wait()
        return Jobs(db).claim()

    with ThreadPoolExecutor(2) as pool:
        owners = [j for j in pool.map(run, range(2)) if j]
    assert len(owners) == 1
    first = owners[0]
    jobs = Jobs(db)
    forged = {**first, "token": "a"*48}
    denied(lambda: jobs.checkpoint(forged, 2))
    jobs.renew(first)
    assert get(key)["leaseUntil"] >= first["leaseUntil"]
    jobs.checkpoint(first, 1, lambda s: db.parts.insert_one({"_id": key}, session=s))
    print("T13 one concurrent claim, renewal and losing-token denial passed")

    # Simulate a crash with no heartbeat and move only this test lease into the past.
    db.jobs.update_one({"_id": key}, {"$set": {"leaseUntil": past}})
    denied(lambda: jobs.renew(first))
    denied(lambda: jobs.checkpoint(first, 2))
    replacement = Jobs(db).claim()
    assert replacement["checkpoints"] == {"extraction": 1} and replacement["attempts"] == 2
    assert replacement["token"] != first["token"]
    denied(lambda: jobs.checkpoint(first, 3))
    jobs.transition(replacement, "Queued")
    index = jobs.claim()
    assert index["stage"] == "indexing" and index["attempts"] == 1
    denied(lambda: jobs.transition({**index, "token": first["token"]}, "Ready", publish=publish))
    assert db.test_publications.count_documents({}) == 0
    jobs.transition(index, "Ready", publish=publish)
    denied(lambda: jobs.transition(index, "Ready", publish=publish))
    assert db.parts.count_documents({}) == db.test_publications.count_documents({}) == 1
    print("T14 persisted checkpoint, expired lease, replacement and guarded publication passed")


def interrupt():
    key = create()
    # A separate interpreter owns its MongoClient and exits without cleanup.
    child = """
import os, sys, time, consumer
from pymongo import MongoClient
db = MongoClient(os.environ['MONGODB_URI'])[sys.argv[1]]
consumer.LEASE_MS = 1000
consumer.RENEW_SECONDS = .15

def pause(job, original, jobs, lost):
    jobs.checkpoint(job, 1)
    before = db.jobs.find_one({'_id':job['_id']})['leaseUntil']
    time.sleep(1.4)
    assert db.jobs.find_one({'_id':job['_id']})['leaseUntil'] > before
    os._exit(73)

consumer.Consumer(db, pause).once()
"""
    result = subprocess.run([sys.executable, "-c", child, db.name], timeout=10)
    assert result.returncode == 73
    assert get(key)["checkpoints"] == {"extraction": 1}
    jobs = Jobs(db)
    assert jobs.claim() is None
    time.sleep(1.1)
    observed = []

    def resume(job, original, jobs, lost):
        if job["stage"] == "extraction":
            observed.append((job["attempts"], job["checkpoints"]["extraction"]))
            jobs.checkpoint(job, 2)
        else:
            return lambda session: db.test_publications.insert_one({"_id": key}, session=session)

    replacement = Consumer(db, resume)
    assert replacement.once() and replacement.once()
    assert observed == [(2, 1)] and get(key)["status"] == "Ready"
    assert db.test_publications.count_documents({"_id": key}) == 1
    print("T14 separate process exited after heartbeat renewal, replacement resumed after actual expiry")


def retries():
    for stage in ("extraction", "indexing"):
        key = create()
        def processor(job, original, jobs, lost):
            assert original == b"x"
            if job["stage"] != stage:
                jobs.checkpoint(job, 1)
                return
            raise TemporaryFailure(15 if stage == "indexing" else 0)

        worker = Consumer(db, processor)
        if stage == "indexing":
            assert worker.once()
        for attempt in range(1, 4):
            assert worker.once()
            job = get(key)
            assert job["attempts"] == attempt and job["stage"] == stage
            if attempt < 3:
                seconds = (job["nextRunAt"] - datetime.now(timezone.utc).replace(tzinfo=None)).total_seconds()
                expected = 60 if attempt == 2 else (15 if stage == "indexing" else 10)
                assert expected-3 < seconds <= expected+1
                assert job["status"] == "Queued" and not worker.once()
                db.jobs.update_one({"_id": key}, {"$set": {"nextRunAt": past}})
        assert job["status"] == "Failed" and job["errorCode"] == "exhausted"
        assert not worker.once()
        if stage == "indexing":
            assert job["checkpoints"]["extraction"] == 1
    key = create()
    jobs = Jobs(db)
    for _ in range(3):
        assert jobs.claim()["_id"] == key
        db.jobs.update_one({"_id": key}, {"$set": {"leaseUntil": past}})
    assert jobs.claim() is None and get(key)["errorCode"] == "interrupted"
    a, b = ObjectId(), ObjectId()
    create(a)
    create(a)
    create(b)
    jobs = Jobs(db)
    order = []
    for _ in range(3):
        row = jobs.claim()
        order.append(row["firmId"])
        jobs.fail(row, PermanentFailure())
    assert order == [a, b, a]
    print("T15 independent stage attempts, delayed retries, exhaustion, abandoned attempts and firm rotation passed")


def wakes():
    secret = os.environ["WORKER_WAKE_SECRET"]
    for token, data, code in [("", b"", 401), ("wrong", b"", 401),
                              (secret, b"payload", 400), (secret, b"", 202)]:
        req = Request("http://127.0.0.1:8000/wake", data=data,
                      headers={"Authorization": "Bearer " + token})
        try:
            with urlopen(req, timeout=5) as response:
                status = response.status
        except HTTPError as e:
            status = e.code
        assert status == code
    key = create()
    def simulate(job, original, jobs, lost):
        if job["stage"] == "indexing":
            return lambda s: db.test_publications.insert_one({"_id": key}, session=s)
        jobs.checkpoint(job, 1)
    worker = Consumer(db, simulate)
    thread = threading.Thread(target=worker.run, daemon=True)
    thread.start()
    try:
        for _ in range(50):
            if get(key)["status"] == "Ready":
                break
            time.sleep(.1)
        assert get(key)["status"] == "Ready"
        assert db.test_publications.count_documents({"_id": key}) == 1
    finally:
        worker.stop.set()
        worker.wake.set()
        thread.join(3)
    print("T16 authenticated empty wake and polling without a signal passed")


def replay_index():
    from indexing import index
    key = create()
    db.jobs.update_one({"_id":key},{"$set":{"stage":"indexing","pageCount":2}})
    jobs = Jobs(db)
    job = jobs.claim()
    assert job["_id"] == key
    workspace = {k:job[k] for k in ("firmId","clientId")}
    db.workspaceIndexes.insert_one({**workspace,"version":0})
    for n in (1,2):
        db.pages.insert_one({**scope(job),"revision":1,"version":1,"pageNo":n,"method":"digital",
            "width":100,"height":100,"transcription":"Clause 123","fields":{},"warnings":[],
            "layout":[{"kind":"heading","words":[{"text":"Clause 123","box":[1,1,55,8]}]}],
            "rows":[],"ocrRegions":[],"totals":None})
    stop = threading.Event()
    checkpoint = jobs.checkpoint
    def halt(*args):
        checkpoint(*args)
        stop.set()
    jobs.checkpoint = halt
    denied(lambda:index(job,jobs,stop))
    assert db.chunks.count_documents(scope(job)) == 1
    assert db.workspaceIndexes.find_one(workspace)["version"] == 0
    db.jobs.update_one({"_id":key},{"$set":{"leaseUntil":past}})
    jobs = Jobs(db)
    replacement = jobs.claim()
    publish_index = index(replacement,jobs,threading.Event())
    denied(lambda:jobs.transition(job,"Ready",publish=publish_index))
    jobs.transition(replacement,"Ready",publish=publish_index)
    denied(lambda:jobs.transition(replacement,"Ready",publish=publish_index))
    assert db.workspaceIndexes.find_one(workspace)["version"] == 1
    assert db.chunks.count_documents(scope(job)) == 2
    assert db.documents.find_one({"jobId":key})["activeRevision"] == 1
    print("T26 partial index replaced and published exactly once")


try:
    for name in ("jobs", "documents", "originals"):
        spec = CONTRACT["collections"][name]
        db.create_collection(name, validator={"$jsonSchema": {
            "bsonType": "object", "required": spec["required"], "properties": spec["properties"]}})
        for index in spec["indexes"]:
            db[name].create_index(list(index["key"].items()), unique=index.get("unique", False))
    race_and_resume()
    interrupt()
    retries()
    wakes()
    replay_index()
finally:
    client.drop_database(db.name)
    client.close()
