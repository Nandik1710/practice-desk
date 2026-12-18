"""Wire schema for staged pages. Dates remain verbatim, money stays decimal."""
from decimal import Decimal
from typing import Annotated, Literal

from bson import Decimal128
from pydantic import BaseModel, ConfigDict, Field, model_validator

Number = Annotated[Decimal, Field(max_digits=34, allow_inf_nan=False)]
Box = tuple[float, float, float, float]


class Record(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Anchor(Record):
    documentId: str = Field(pattern=r"^[0-9a-f]{24}$")
    pageNo: int = Field(gt=0)
    box: Box
    quote: str = Field(min_length=1)


class Word(Record):
    text: str
    box: Box


class Line(Record):
    kind: Literal["heading", "text", "header", "row"]
    words: list[Word] = Field(min_length=1)


class Value(Record):
    raw: str | None
    number: Number | None = None


class Fact(Value):
    anchor: Anchor


class Row(Record):
    kind: Literal["item", "tax", "register"]
    cells: dict[str, Value]
    anchor: Anchor


class Warning(Record):
    message: str
    anchor: Anchor


class Totals(Record):
    items: Number | None
    charges: Number | None
    tax: Number | None
    calculatedTax: Number | None
    calculated: Number | None
    printed: Number | None
    difference: Number | None


class ScanInfo(Record):
    rotation: Literal[0, 90, 180, 270]
    skew: float
    inverse: list[list[float]]
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    localStatus: str
    visionStatus: str
    tokens: int = Field(ge=0)
    model: str | None
    printedText: str
    needsReview: bool


class Page(Record):
    version: Literal[1] = 1
    documentId: str = Field(pattern=r"^[0-9a-f]{24}$")
    pageNo: int = Field(gt=0)
    width: float = Field(gt=0)
    height: float = Field(gt=0)
    method: Literal["digital", "mixed", "ocr_pending", "tesseract", "gemini", "unreadable"]
    scan: ScanInfo | None = None
    transcription: str
    layout: list[Line]
    fields: dict[str, Fact]
    rows: list[Row]
    warnings: list[Warning]
    ocrRegions: list[Box]
    totals: Totals | None = None

    @model_validator(mode="after")
    def verify(self):
        boxes = self.ocrRegions + [w.box for line in self.layout for w in line.words]
        for item in [*self.fields.values(), *self.rows, *self.warnings]:
            ref = item.anchor
            if (ref.pageNo != self.pageNo or ref.documentId != self.documentId
                    or ref.quote not in self.transcription):
                raise ValueError("Missing source evidence")
            boxes.append(ref.box)
        for x, y, r, b in boxes:
            if not (0 <= x < r <= self.width and 0 <= y < b <= self.height):
                raise ValueError("Region outside page")
        return self


def bson_values(value):
    if isinstance(value, Decimal):
        return Decimal128(value)
    if isinstance(value, dict):
        return {k: bson_values(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [bson_values(v) for v in value]
    return value
