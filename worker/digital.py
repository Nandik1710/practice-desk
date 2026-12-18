"""Positioned PDF extraction, with explicit OCR handoff for image regions."""
from decimal import localcontext
from io import BytesIO
import os
import subprocess
import sys
from pathlib import Path

import pdfplumber
import pypdfium2 as pdfium
from bson import BSON
from PIL import Image

from consumer import TemporaryFailure, Unreadable, LostLease, PermanentFailure, scope
from finance import columns, extract_fields, reconcile, row_from
from page_contract import Anchor, Line, Page, Word, bson_values

MAX_PAGE_BYTES = 2_000_000


def read_page(source, inspected, document_id):
    width, height = float(source.width), float(source.height)
    pdf_width, pdf_height = inspected.get_size()
    if abs(width - pdf_width) > 2 or abs(height - pdf_height) > 2:
        raise PermanentFailure()
    positioned = sorted(source.extract_words(extra_attrs=["fontname"], x_tolerance=1.5),
                        key=lambda w: (w["top"], w["x0"]))
    groups = []
    for word in positioned:
        if not groups or word["top"] - groups[-1][0]["top"] > 2.5:
            groups.append([])
        groups[-1].append(word)

    lines, rows, fields, warnings = [], [], {}, []
    cols = None
    for group in groups:
        words = []
        for w in sorted(group, key=lambda w: w["x0"]):
            left, top = max(0, w["x0"]), max(0, w["top"])
            right, bottom = min(width, w["x1"]), min(height, w["bottom"])
            if right > left and bottom > top:
                words.append(Word(text=w["text"], box=(left, top, right, bottom)))
        if not words:
            continue
        box = (min(w.box[0] for w in words), min(w.box[1] for w in words),
               max(w.box[2] for w in words), max(w.box[3] for w in words))
        quote = " ".join(w.text for w in words)
        anchor = Anchor(documentId=document_id, pageNo=source.page_number, box=box, quote=quote)
        kind = "heading" if "bold" in group[0]["fontname"].lower() or quote.isupper() else "text"
        header = columns(words)
        if header:
            cols, kind = header, "header"
        elif cols:
            result = row_from(words, cols, anchor)
            if result:
                rows.append(result)
                kind = "row"
            else:
                cols = None
        lines.append((Line(kind=kind, words=words), anchor))
    extract_fields(lines, fields, warnings)
    regions = []
    for obj in inspected.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE]):
        x, y, r, b = obj.get_bounds()
        if (r-x)*(b-y) >= 0.01 * width * height:
            regions.append((max(x, 0), max(0, height-b), min(r, width), min(height, height-y)))
    if not lines:
        regions = [(0, 0, width, height)]
    return Page(documentId=document_id, pageNo=source.page_number, width=width, height=height,
                method="ocr_pending" if not lines else "mixed" if regions else "digital",
                transcription="\n".join(a.quote for _, a in lines), layout=[line for line, _ in lines],
                fields=fields, rows=rows, warnings=warnings, ocrRegions=regions)


def extract(content, document_id):
    if not content.startswith(b"%PDF-"):
        with Image.open(BytesIO(content)) as image:
            w, h = image.size
            return [Page(documentId=document_id, pageNo=1, width=w, height=h, method="ocr_pending",
                         transcription="", layout=[], fields={}, rows=[], warnings=[], ocrRegions=[(0,0,w,h)])]
    pages = []
    total_bytes = 0
    with pdfium.PdfDocument(content) as inspected, pdfplumber.open(BytesIO(content)) as source:
        if not 1 <= len(inspected) <= 50 or len(inspected) != len(source.pages):
            raise PermanentFailure()
        for index, page in enumerate(source.pages):
            view = inspected[index]
            try:
                result = read_page(page, view, document_id)
                length = len(result.model_dump_json().encode())
                total_bytes += length
                if length > MAX_PAGE_BYTES or total_bytes > 12_000_000:
                    raise PermanentFailure()
                pages.append(result)
            finally:
                view.close()
                page.close()
    with localcontext() as ctx:
        ctx.prec = 68
        if not any(p.ocrRegions for p in pages):
            reconcile(pages)
    return [Page.model_validate(p.model_dump()) for p in pages]


def stage(job, content, jobs, lost):
    # Keep native PDF parsing outside the queue process and away from secrets.
    try:
        result = subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), str(job["documentId"])],
            input=content, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60,
            env={k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "TEMP", "TMP") if k in os.environ},
            check=True)
        pages = [Page.model_validate_json(line) for line in result.stdout.splitlines()]
        if not pages or any(p.documentId != str(job["documentId"]) or p.pageNo != n
                            for n, p in enumerate(pages, 1)):
            raise PermanentFailure()
    except (ValueError, subprocess.CalledProcessError) as exc:
        raise PermanentFailure() from exc
    failures = []
    if any(page.ocrRegions for page in pages):
        from ocr import process_scans
        failures = process_scans(pages, content, job, jobs, lost)
        pages = [Page.model_validate(p.model_dump()) for p in pages]
        if sum(len(p.model_dump_json().encode()) for p in pages) > 12_000_000:
            raise PermanentFailure()
    base = {**scope(job), "revision": job["revision"]}
    for page in pages:
        if lost.is_set():
            raise LostLease()
        key = {**base, "pageNo": page.pageNo}
        record = {**bson_values(page.model_dump()), **key}
        if len(BSON.encode(record)) > MAX_PAGE_BYTES:
            raise PermanentFailure()

        def save(session):
            jobs.db.pages.replace_one(key, record, upsert=True, session=session)

        jobs.checkpoint(job, page.pageNo, save)
    if failures:
        jobs.guarded(job, {"$set": {"pageCount": len(pages), "needsOcr": False}})
        if any(issue in ("quota", "timeout", "unavailable") for issue in failures):
            raise TemporaryFailure(retry_after=60)
        raise Unreadable()
    review = {"warnings": sum(len(p.warnings) for p in pages),
              "methods": sorted({p.method for p in pages}),
              "fallback": any(p.scan and p.scan.visionStatus not in ("ok", "not_needed")
                              for p in pages)}
    for page in pages:
        if page.totals:
            for key in ("calculated", "printed", "difference"):
                value = getattr(page.totals, key)
                if value is not None:
                    review[key] = str(value)
    jobs.guarded(job, {"$set": {"pageCount": len(pages), "needsOcr": False}},
                 lambda session: jobs.document(job, {"review": review}, session))


if __name__ == "__main__":
    if sys.platform.startswith("linux"):
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (384 << 20, 384 << 20))
    for output in extract(sys.stdin.buffer.read(), sys.argv[1]):
        sys.stdout.buffer.write(output.model_dump_json().encode() + b"\n")
