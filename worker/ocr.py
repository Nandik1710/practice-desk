"""Map recognised lines and uncertain regions to the unmodified source."""
import json
import os
import re
import subprocess
import sys
from decimal import localcontext
from pathlib import Path
from statistics import median

from consumer import LostLease, PermanentFailure
from finance import columns, extract_fields, parse, reconcile, row_from
from page_contract import Anchor, Line, Page, Row, ScanInfo, Value, Warning, Word
from vision import Vision


def prepare(data, page, send):
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "TEMP", "TMP") if k in os.environ}
    env.update(OPENBLAS_NUM_THREADS="1", OMP_THREAD_LIMIT="1")
    try:
        child = subprocess.run([sys.executable, str(Path(__file__).with_name("scan.py")),
                                str(page.pageNo-1), str(page.width), str(page.height), str(int(send))],
                               input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env=env, check=True, timeout=110)
        return json.loads(child.stdout)
    except subprocess.TimeoutExpired:
        return {"problem": "timeout"}
    except (OSError, subprocess.CalledProcessError, ValueError):
        return {"problem": "decode"}


def project(box, inverse, width, height):
    x,y,r,b = box
    points = [(i,j) for i in (x,r) for j in (y,b)]
    xs, ys = [[a*i+c*j+t for i,j in points] for a,c,t in inverse[:2]]
    left, top = max(0.,min(xs)), max(0.,min(ys))
    right, bottom = min(width,max(xs)), min(height,max(ys))
    if left >= right or top >= bottom:
        raise ValueError("OCR evidence outside the source")
    return left,top,right,bottom


def anchor(page, box, quote):
    return Anchor(documentId=page.documentId,pageNo=page.pageNo,box=box,quote=quote)


def local_reading(page, result):
    groups = []
    confidences = []
    for text,x,y,r,b,confidence in sorted(result["words"], key=lambda t:(t[2]+t[4],t[1])):
        if not re.search(r"\w",text) and text not in ("|","/","#"):
            continue
        cy = (y+b)/2
        if not groups or abs(cy-groups[-1][0]) > max(4, .58*min(b-y,groups[-1][1])):
            groups.append((cy,b-y,[]))
        groups[-1][2].append(Word(text=text,box=(x,y,r,b)))
        confidences.append(confidence)
    lines, rows, fields, warnings = [], [], {}, []
    cols = None
    for _,_,words in groups:
        words.sort(key=lambda w:w.box[0])
        quote = " ".join(w.text for w in words)
        bounds = (min(w.box[0] for w in words),min(w.box[1] for w in words),
                  max(w.box[2] for w in words),max(w.box[3] for w in words))
        ref = anchor(page,bounds,quote)
        kind = "heading" if quote.isupper() else "text"
        # Interpret common OCR substitutions only for column detection.
        labels = [w.model_copy(update={"text": "qty/uom" if re.fullmatch(r"qty.?uom",w.text,re.I)
                  else "description" if re.fullmatch(r"des\w{4,10}on",w.text,re.I) else w.text}) for w in words]
        header = columns(labels)
        if header:
            cols, kind = header, "header"
        elif cols:
            row = row_from(words,cols,ref)
            if row:
                kind = "row"
                rows.append(row)
            elif re.match(r"^(?:sub.?total|page subtotal|tax and|amount due|printed total)",quote,re.I):
                cols = None
        lines.append((Line(kind=kind,words=words),ref))
    extract_fields(lines,fields,warnings)
    confidence = median(confidences) if confidences else 0
    return lines,rows,fields,warnings,confidence


def model_reading(page, reading, result):
    lines,rows,fields,warnings = [],[],{},[]
    for entry in reading.lines:
        y,x,b,r = entry.box
        box = (x*result["width"]/1000, y*result["height"]/1000,
               r*result["width"]/1000, b*result["height"]/1000)
        quote = entry.text.strip() if entry.kind != "unclear" else "[illegible]"
        ref = anchor(page,box,quote)
        if entry.uncertain or entry.kind == "unclear":
            warnings.append(Warning(message="Uncertain transcription. Verify against the original.",anchor=ref))
        kind = entry.kind if entry.kind in ("heading","header") else "text"
        if entry.kind in ("register","item"):
            names = (["description","quantity","decision","remarks"] if entry.kind == "register"
                     else ["sku","description","quantity","unit","rate","taxRate","amount"])
            cells = {}
            for key,raw in zip(names,entry.cells):
                raw = raw.strip() or None
                numeric = key in ("quantity","rate","taxRate","amount")
                value = parse(raw) if numeric else None
                if numeric and value is None and (raw or key in ("quantity", "amount")):
                    warnings.append(Warning(message="Unclear numeric cell: " + key,anchor=ref))
                cells[key] = Value(raw=raw,number=value)
            rows.append(Row(kind=entry.kind,cells=cells,anchor=ref))
            kind = "row"
        lines.append((Line(kind=kind,words=[Word(text=quote,box=box)]),ref))
    extract_fields(lines,fields,warnings)
    return lines,rows,fields,warnings


def mark_unreadable(page):
    page.method = "unreadable"
    ref = anchor(page, page.ocrRegions[0], "[unreadable region]")
    page.transcription = (page.transcription + "\n" + ref.quote).strip()
    page.warnings.append(Warning(message="Required scan could not be verified.", anchor=ref))


def process_page(page, result, vision):
    if result.get("problem"):
        mark_unreadable(page)
        return result["problem"]
    local, printed_rows, printed_fields, warnings, confidence = local_reading(page,result)
    transcript = "\n".join(ref.quote for _,ref in local)
    for value, raw in result.get("corrections",{}).items():
        for _,ref in local:
            if value in ref.quote:
                warnings.append(Warning(message=f"Check GSTIN prefix. First OCR read {raw}. "
                                        "Two numeric passes agreed on a different prefix.", anchor=ref))
    manual = bool(re.search(r"\b(?:hand.?filled|manual record|operator remarks|receiving (?:log|register)|handwritten (?:log|register))\b",transcript,re.I))
    registration = re.search(r"\bregistrant\b",transcript,re.I) and "GSTIN" in transcript
    dense_ink = len(result["ink"]) >= 8 and not printed_rows and not registration
    difficult = (bool(result["ink"]) or manual or confidence < 85 or
                 not printed_rows or any(row.cells.get("amount") and row.cells["amount"].number is None
                                         for row in printed_rows))
    notes_only = bool(result["ink"] and not manual and confidence >= 85 and printed_rows and
                      all(row.kind == "item" and all(row.cells[k].number is not None
                          for k in ("amount","rate","quantity")) for row in printed_rows))
    reading, status, tokens = (vision.read(result.get("image"),notes_only=notes_only)
                               if difficult else (None,"not_needed",0))
    lines, rows, fields = local, printed_rows, printed_fields
    method = "tesseract"
    if reading and notes_only:
        # Annotation text is never a second set of invoice fields or monetary rows.
        notes, _, _, flags = model_reading(page,reading,result)
        lines = local + notes
        warnings.extend(flags)
        method = "mixed"
    elif reading:
        model_lines,model_rows,model_fields,model_warnings = model_reading(page,reading,result)
        warnings.extend(model_warnings)
        lines, method = model_lines, "gemini"
        if model_rows and len(model_rows) >= len(printed_rows):
            rows = model_rows
        elif printed_rows:
            lines = local + model_lines
            warnings.append(Warning(message="Vision returned fewer rows. Verify the printed table.",
                                    anchor=printed_rows[0].anchor))
        fields = dict(model_fields)
        for key,fact in printed_fields.items():
            if key not in fields:
                fields[key] = fact
            elif fact.number is not None and fields[key].number != fact.number:
                fields[key + "_local"] = fact
                warnings.append(Warning(message="OCR readings disagree on " + key,anchor=fact.anchor))
        # Keep local source lines for values absent from or conflicting with the model.
        missing = {f.anchor.quote for f in fields.values()} | {w.anchor.quote for w in warnings}
        selected = {ref.quote for _,ref in lines}
        lines += [(l,a) for l,a in local if a.quote in missing - selected]

    if not reading or not any(e.kind in ("note", "register", "unclear") for e in reading.lines):
        for box in result["ink"]:
            ref = anchor(page,box,"[unverified ink]")
            lines.append((Line(kind="text",words=[Word(text=ref.quote,box=box)]),ref))
            warnings.append(Warning(message="Possible handwriting or mark. Read the original.",anchor=ref))
    if not reading:
        for row in printed_rows:
            if row.kind == "item":
                for key in ("quantity","rate","amount"):
                    if row.cells[key].number is None:
                        warnings.append(Warning(message="Unclear printed " + key + ". Check original.",
                                                anchor=row.anchor))
    if confidence < 65 and local and not reading:
        warnings.append(Warning(message="Low printed-text confidence.",anchor=local[0][1]))
    if status not in ("ok","not_needed") and lines:
        warnings.append(Warning(message="Vision " + status + ". Review the printed fallback.",anchor=lines[0][1]))

    # OCR boxes are measured in upright working pixels. Convert each shared anchor once.
    def original(box):
        return project(box,result["inverse"],page.width,page.height)

    refs = [x.anchor for x in [*fields.values(),*rows,*warnings]]
    for ref in {id(a):a for a in refs}.values():
        ref.box = original(ref.box)
    for line,_ in lines:
        for word in line.words:
            word.box = original(word.box)

    if page.layout:
        # A mixed page already has selectable evidence. Retain only additional image text.
        regions = page.ocrRegions
        def inside(box):
            x,y,r,b = box
            return any(l <= (x+r)/2 <= u and t <= (y+b)/2 <= v for l,t,u,v in regions)
        def additional(ref):
            return inside(ref.box) and ref.quote not in page.transcription
        rows = [row for row in rows if additional(row.anchor)]
        fields = {k:v for k,v in fields.items() if additional(v.anchor)}
        warnings = [w for w in warnings if additional(w.anchor)]
        lines = [(l,a) for l,a in lines if inside((min(w.box[0] for w in l.words),
                 min(w.box[1] for w in l.words),max(w.box[2] for w in l.words),max(w.box[3] for w in l.words)))
                 and a.quote not in page.transcription]
        method = "mixed"

    for key,fact in fields.items():
        page.fields[key if key not in page.fields else "scan_"+key] = fact
    page.layout.extend(l for l,_ in lines)
    page.rows.extend(rows)
    page.warnings.extend(warnings)
    page.transcription = "\n".join(s for s in [page.transcription,*(a.quote for _,a in lines)] if s)
    register = [r for r in rows if r.kind == "register"]
    usable = any(len(re.findall(r"\w",a.quote)) >= 3 and a.quote not in
                 ("[unverified ink]", "[illegible]") for _,a in lines)
    if not reading and (confidence < 35 or manual or dense_ink):
        usable = False
    if (manual or register) and not any(r.cells["quantity"].number is not None for r in register):
        usable = False
    if not usable:
        mark_unreadable(page)
    else:
        page.method = method
    page.scan = ScanInfo(rotation=result["rotation"],skew=result["skew"],inverse=result["inverse"],
                         width=result["width"],height=result["height"],
                         localStatus="ok" if local else "empty",visionStatus=status,tokens=tokens,
                         model=vision.model if status not in ("disabled","not_needed","limit") else None,
                         printedText=transcript,needsReview=bool(warnings) or not usable)
    return None if usable else status if status in ("quota","timeout","unavailable") else "unreadable"


def process_scans(pages, content, job, jobs, lost):
    vision = Vision(job,jobs)
    failures = []
    staged_bytes = 0
    for page in pages:
        if not page.ocrRegions:
            continue
        if lost.is_set():
            raise LostLease()
        result = prepare(content,page,bool(vision.key and vision.remaining and not vision.disabled))
        if lost.is_set():
            raise LostLease()
        issue = process_page(page,result,vision)
        staged_bytes += len(page.model_dump_json().encode())
        if staged_bytes > 12_000_000:
            raise PermanentFailure()
        if issue:
            failures.append(issue)
            if issue in ("timeout","quota","unavailable"):
                break
    if not failures:
        with localcontext() as ctx:
            ctx.prec = 68
            reconcile(pages)
    return failures
