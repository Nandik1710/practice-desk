import { z } from 'zod';
import { Decimal128 } from 'mongodb';

const box = z.tuple([z.number(),z.number(),z.number(),z.number()]);
const id = z.string().regex(/^[0-9a-f]{24}$/);
const pageNo = z.number().int().positive();
const anchor = z.strictObject({documentId:id, pageNo, box, quote:z.string().min(1)});
const decimal = z.preprocess(v => v instanceof Decimal128 ? v.toString() : v,
  z.string().regex(/^-?\d+(?:\.\d+)?(?:E[+-]?\d+)?$/i).nullable());
const value = z.strictObject({raw:z.string().nullable(), number:decimal});
const totals = z.strictObject({
  items:decimal, charges:decimal, tax:decimal, calculatedTax:decimal,
  calculated:decimal, printed:decimal, difference:decimal,
});

export const pageSchema = z.strictObject({
  version:z.literal(1), documentId:id, pageNo, width:z.number().positive(), height:z.number().positive(),
  method:z.enum(['digital','mixed','ocr_pending','tesseract','gemini','unreadable']), transcription:z.string(),
  scan:z.strictObject({
    rotation:z.union([z.literal(0),z.literal(90),z.literal(180),z.literal(270)]),
    skew:z.number(),inverse:z.array(z.array(z.number()).length(3)).length(3),
    width:z.number().int().positive(),height:z.number().int().positive(),
    localStatus:z.string(),visionStatus:z.string(),tokens:z.number().int().nonnegative(),
    model:z.string().nullable(),printedText:z.string(),needsReview:z.boolean(),
  }).nullish(),
  layout:z.array(z.strictObject({kind:z.enum(['heading','text','header','row']),
    words:z.array(z.strictObject({text:z.string(),box})).min(1)})),
  fields:z.record(z.string(), value.extend({anchor})),
  rows:z.array(z.strictObject({kind:z.enum(['item','tax','register']),cells:z.record(z.string(),value),anchor})),
  warnings:z.array(z.strictObject({message:z.string(),anchor})),
  ocrRegions:z.array(box), totals:totals.nullable(),
}).superRefine((p, ctx) => {
  const boxes = [...p.ocrRegions, ...p.layout.flatMap(l => l.words.map(w => w.box))];
  for (const {anchor: a} of [...Object.values(p.fields), ...p.rows, ...p.warnings]) {
    if (p.documentId !== a.documentId || p.pageNo !== a.pageNo || !p.transcription.includes(a.quote)) {
      ctx.addIssue({code:'custom',message:'Missing source evidence'});
    }
    boxes.push(a.box);
  }
  if (boxes.some(([x,y,r,b]) => x < 0 || y < 0 || r <= x || b <= y || r > p.width || b > p.height)) {
    ctx.addIssue({code:'custom', message:'Region outside page'});
  }
});

export type StagedPage = z.output<typeof pageSchema>;
