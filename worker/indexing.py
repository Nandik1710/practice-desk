"""Stage scoped, source-backed passages and publish under the indexing lease."""
import re
from bson import Decimal128
from consumer import PermanentFailure, LostLease, scope
from page_contract import Page
from digital import stage


def native(value):
    if isinstance(value, Decimal128):
        return value.to_decimal()
    if isinstance(value, dict):
        return {k: native(v) for k,v in value.items()}
    if isinstance(value, list):
        return [native(v) for v in value]
    return value


def passages(page, context):
    for name, fact in page.fields.items():
        if name in ("buyer","vendor","manufacturer","registrant") and fact.raw:
            context["roles"][name] = fact.raw
        if name == "invoiceNumber":
            context["invoice"] = fact.raw or ""
    pending = []
    output = []

    def flush():
        if not pending:
            return
        text = "\n".join(a["quote"] for a in pending)
        identifiers = sorted(set(re.findall(r"[\w]+(?:[-./][\w]+)*",
                             (text + " " + context["invoice"]).upper())))
        output.append(dict(pageNo=page.pageNo, ordinal=len(output)+1,
                           heading=context["heading"], context=context["header"],
                           roles=dict(context["roles"]), identifiers=identifiers,
                           kind=context["kind"], passage=text, anchors=pending.copy()))
        pending.clear()

    for line in page.layout:
        words = line.words
        quote = " ".join(w.text for w in words)
        if not quote.strip():
            continue
        if quote not in page.transcription:
            raise PermanentFailure()
        clause = re.match(r"^(?:clause\s+|section\s+)?\d+(?:\.\d+)*[.)]?\s+",quote,re.I)
        if line.kind != "text" or clause or sum(len(a["quote"]) for a in pending)+len(quote)>900:
            flush()
        if line.kind == "heading" or (clause and line.kind == "text"):
            context.update(heading=quote, header="", kind="clause")
        elif line.kind == "header":
            context.update(header=quote,kind="header")
        elif line.kind == "row":
            context["kind"] = "row"
        elif not pending:
            context["kind"] = "passage"
        box = [min(w.box[0] for w in words), min(w.box[1] for w in words),
               max(w.box[2] for w in words), max(w.box[3] for w in words)]
        pending.append(dict(documentId=page.documentId,pageNo=page.pageNo,quote=quote,box=box))
        if line.kind in ("row","header"):
            flush()
    flush()
    if not output:
        raise PermanentFailure()
    return output


def index(job, jobs, lost):
    db = jobs.db
    key = {**scope(job), "revision":job["revision"]}
    count = job.get("pageCount",0)
    if not 1 <= count <= 50 or db.pages.count_documents(key) != count:
        raise PermanentFailure()
    expected = []
    context = dict(heading="",header="",invoice="",roles={},kind="passage")
    for n in range(1,count+1):
        if lost.is_set():
            raise LostLease()
        selector = {**key,"pageNo":n}
        record = db.pages.find_one(selector, {"_id":0,"firmId":0,"clientId":0,"revision":0})
        if not record:
            raise PermanentFailure()
        record["documentId"] = str(record["documentId"])
        page = Page.model_validate(native(record))
        if page.method in ("unreadable","ocr_pending"):
            raise PermanentFailure()
        rows = [{**key,**p} for p in passages(page,context)]
        def save(session):
            db.chunks.delete_many(selector,session=session)
            db.chunks.insert_many(rows,session=session)
        jobs.checkpoint(job,n,save)
        expected.append(len(rows))

    def publish(session):
        # Recheck every ordinal inside the transaction that flips visibility.
        actual = db.chunks.find(key,{"pageNo":1,"ordinal":1,"_id":0},session=session).sort(
            [("pageNo",1),("ordinal",1)])
        if (db.pages.count_documents(key,session=session) != count or
                [(r["pageNo"],r["ordinal"]) for r in actual] !=
                [(n,i) for n,k in enumerate(expected,1) for i in range(1,k+1)]):
            raise PermanentFailure()
        jobs.document(job,{"activeRevision":job["revision"],"pageCount":count},session)
        workspace = {k:job[k] for k in ("firmId","clientId")}
        if not db.workspaceIndexes.update_one(workspace,{"$inc":{"version":1}},session=session).matched_count:
            raise PermanentFailure()
    return publish


def process(job, content, jobs, lost):
    if job["stage"] == "extraction":
        return stage(job,content,jobs,lost)
    return index(job,jobs,lost)
