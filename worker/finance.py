"""Read column headers and labels from positioned text, retaining source strings."""
import re
from decimal import Decimal, ROUND_HALF_UP

from page_contract import Fact, Row, Totals, Value, Warning

MONEY = r"(?:[-−+]?\d[\d,]*(?:\.\d+)?|\(\d[\d,]*(?:\.\d+)?\))"
CURRENCY = r"(?:INR|USD|EUR|GBP|CAD|AUD|AED|SGD|JPY|₹|\$|€|£)"
LABELS = {
    "vendor": r"(?:legal name|supplier|vendor|seller|billed from|from)",
    "buyer": r"(?:buyer|bill to|customer)",
    "manufacturer": r"manufacturer",
    "originalInvoice": r"(?:po / )?original invoice(?: no\.?| number)?",
    "invoiceNumber": r"(?:invoice|document|credit note)(?:\s*(?:no\.?|number|#|id))?",
    "date": r"(?:(?:invoice|issue|document) )?date",
    "currency": r"currency",
}
TOTAL_LABELS = {
    "subtotal": r"sub[ -]?total|net taxable value|taxable amount",
    "total": r"amount due(?: as printed)?|grand total|printed total|total(?: due| payable| amount)?|balance due",
    "tax": r"(?:[ics]?gst|sales tax|tax|vat)(?: on taxable rows| total| amount| @? ?\d+(?:\.\d+)?%)?",
    "charge": r"(?:handling|shipping|delivery|freight|carriage|packing|service)(?: (?:fees?|charges?|cost))?",
}
COLUMNS = {
    "#": "line", "section": "section", "period": "period", "counterparty": "counterparty",
    "gstin": "gstin", "place": "place", "document": "invoiceNumber", "doc": "date",
    "sku": "sku", "description": "description", "item": "description", "product": "description",
    "service": "description", "particulars": "description", "hsn": "hsn",
    "qty/uom": "quantity", "quantity": "quantity", "qty": "quantity", "units": "unit",
    "uom": "unit", "unit": "unit", "price": "rate", "rate": "rate", "gst": "taxRate",
    "amount": "amount", "taxable": "amount", "tax": "tax", "gross": "gross", "total": "amount",
}
NUMERIC = {"quantity", "rate", "amount", "tax", "gross", "taxRate"}


def parse(raw):
    if not raw:
        return None
    clean = re.sub(r"^" + CURRENCY + r"\s*", "", raw, flags=re.I).rstrip("%")
    if not re.fullmatch(MONEY, clean):
        return None
    return Decimal(clean.replace(",", "").replace("−", "-").replace("(", "-").rstrip(")"))


def columns(words):
    keys = [w.text.lower().rstrip(".:") for w in words]
    if not ({"qty", "quantity", "qty/uom"} & set(keys) or {"section", "taxable", "gross"} <= set(keys)):
        return None
    cols = []
    skip = False
    for i, key in enumerate(keys):
        if skip:
            skip = False
            continue
        name = COLUMNS.get(key)
        if key == "unit" and keys[i+1:i+2] in (["price"], ["rate"], ["cost"]):
            name, skip = "rate", True
        if key == "rate" and "gross" in keys:
            name = "taxRate"
        if name and name not in dict(cols):
            cols.append((name, words[i].box[0]))
    if "amount" in dict(cols) and ("quantity" in dict(cols) or "section" in dict(cols)):
        return cols


def row_from(words, cols, anchor):
    if any(re.fullmatch(r"(?:" + label + r")\s*:?\s*(?:" + CURRENCY + r")?\s*" + MONEY, anchor.quote, re.I)
           for label in TOTAL_LABELS.values()):
        return None
    raw = {name: [] for name, _ in cols}
    for word in words:
        col = next((name for name, x in reversed(cols) if word.box[0] >= x - 4), cols[0][0])
        raw[col].append(word.text)
    data = {k: " ".join(v) or None for k, v in raw.items()}
    tax = "section" in data
    if tax and not (data.get("line") or "").isdigit():
        return None
    if not tax:
        qty = data.get("quantity") or ""
        pair = re.fullmatch(r"(" + MONEY + r")\s*([A-Za-z]+)", qty)
        if pair:
            data["quantity"], data["unit"] = pair.groups()
        for key in ("quantity", "unit", "rate", "amount"):
            data.setdefault(key, None)
        if not data.get("description") or all(parse(data[k]) is None for k in ("quantity", "rate", "amount")):
            return None
    cells = {key: Value(raw=s, number=parse(s) if key in NUMERIC else None) for key, s in data.items()}
    return Row(kind="tax" if tax else "item", cells=cells, anchor=anchor)


def groups(words):
    parts = [[]]
    for word in words:
        if parts[-1] and word.box[0] - parts[-1][-1].box[2] > 22:
            parts.append([])
        parts[-1].append(word)
    return [" ".join(w.text for w in part) for part in parts]


def extract_fields(lines, fields, warnings):
    def add(name, raw, anchor, monetary=False):
        if name in fields:
            if fields[name].raw == raw and not monetary:
                return
            if name not in ("tax", "charge"):
                warnings.append(Warning(message="Multiple printed values for " + name, anchor=anchor))
            name += "_" + str(len(fields))
        fields[name] = Fact(raw=raw, number=parse(raw) if monetary else None, anchor=anchor)

    for i, (line, anchor) in enumerate(lines):
        text = anchor.quote
        if line.kind == "header" and "currency" not in fields:
            currencies = {w.text for w in line.words if re.fullmatch(CURRENCY, w.text)}
            if len(currencies) == 1:
                add("currency", currencies.pop(), anchor)
        if line.kind in ("header", "row"):
            continue
        if i < 5:
            match = re.match(r"^Invoice\s+([A-Z0-9][\w./-]*\d[\w./-]*)$", text, re.I)
            if match:
                add("invoiceNumber", match[1], anchor)
            for part in text.split("|"):
                value = part.strip()
                if re.fullmatch(r"\d{1,2} [A-Za-z]{3,9} \d{4}", value):
                    add("date", value, anchor)
                if re.fullmatch(CURRENCY, value):
                    add("currency", value, anchor)
                elif re.fullmatch("Currency: " + CURRENCY, value, re.I):
                    add("currency", value.split(":")[-1].strip(), anchor)
        parts = groups(line.words)
        for j, part in enumerate(parts):
            for key, label in LABELS.items():
                m = re.fullmatch(label + r"\s*[:#]\s*(.+)", part, re.I)
                if m:
                    raw = m[1].split("|")[0].strip()
                    if key == "originalInvoice" and raw.upper().startswith("PO-"):
                        key = "purchaseOrder"
                    add(key, raw, anchor)
                elif part.upper() in ("SUPPLIER", "BILL TO", "VENDOR") and re.fullmatch(label, part, re.I):
                    if i+1 < len(lines):
                        below = groups(lines[i+1][0].words)
                        if len(below) > j:
                            add(key, below[j], lines[i+1][1])
            if part.lower().startswith("name:") and i and "BILL TO" in lines[i-1][1].quote and j == 0:
                add("buyer", part.split(":", 1)[1].strip(), anchor)
        for key, label in TOTAL_LABELS.items():
            m = re.fullmatch(r"(?:" + label + r")\s*:?\s*(" + CURRENCY + r")?\s*(" + MONEY + ")", text, re.I)
            if m:
                add(key, m[2], anchor, True)
                if m[1] and "currency" not in fields:
                    add("currency", m[1], anchor)


def cents(value):
    return value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def reconcile(pages):
    items, rates = [], []
    for page in pages:
        for row in page.rows:
            if row.kind == "register":
                continue
            cells = {k: v.number for k, v in row.cells.items()}
            amount = cells["amount"]
            rate = cells.get("taxRate")
            if row.kind == "item":
                items.append(amount)
                rates.append(rate)
                if None not in (cells["quantity"], cells["rate"], amount):
                    if cents(cells["quantity"] * cells["rate"]) != amount:
                        page.warnings.append(Warning(message="Quantity × rate differs from amount", anchor=row.anchor))
            elif None not in (amount, cells["tax"], cells["gross"], rate):
                if cents(amount * rate / 100) != cells["tax"] or amount + cells["tax"] != cells["gross"]:
                    page.warnings.append(Warning(message="Tax line does not reconcile", anchor=row.anchor))
    if not items or any(p.method in ("ocr_pending", "unreadable") for p in pages):
        return
    target = next((p for p in reversed(pages) if "total" in p.fields), pages[-1])
    fields = target.fields

    def total_for(name):
        values = [v.number for k, v in fields.items() if k.split("_")[0] == name and not k.endswith("_local")]
        return sum(values) if values and None not in values else None

    subtotal = sum(items) if None not in items else None
    calculated_tax = None
    if subtotal is not None and None not in rates:
        calculated_tax = sum(cents(v * r / 100) for v, r in zip(items, rates))
    charges, tax = total_for("charge"), total_for("tax")
    printed = fields["total"].number if "total" in fields else None
    calculated = None
    if subtotal is not None:
        calculated = subtotal + (charges or 0) + (calculated_tax if calculated_tax is not None else tax or 0)
    diff = printed - calculated if printed is not None and calculated is not None else None
    target.totals = Totals(items=subtotal, charges=charges, tax=tax, calculatedTax=calculated_tax,
                           calculated=calculated, printed=printed, difference=diff)
    for key, computed, recorded in (("subtotal", subtotal, total_for("subtotal")),
                                    ("tax", calculated_tax, tax), ("total", calculated, printed)):
        if computed is not None and recorded is not None and computed != recorded:
            target.warnings.append(Warning(message=f"Calculated {key} {computed} differs from printed {recorded}",
                                           anchor=fields[key].anchor))
