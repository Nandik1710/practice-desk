import { Worker } from 'node:worker_threads';
import sharp from 'sharp';
import { HttpError } from './workspaces.js';

export const limits = {
  fileBytes: 5 * 1024 * 1024, pdfPages: 50, pdfCount: 50, imagePixels: 20_000_000,
};

function countPages(bytes: Buffer): Promise<number> {
  return new Promise(resolve => {
    const worker = new Worker(new URL('./pdf-check.js', import.meta.url), {
      workerData: bytes, resourceLimits: {maxOldGenerationSizeMb: 64}, execArgv: [],
    });
    const timer = setTimeout(() => void worker.terminate(), 6000);
    worker.once('message', count => resolve(count));
    worker.once('error', () => resolve(0));
    worker.once('exit', () => { clearTimeout(timer); resolve(0); });
  });
}

export function filenameOf(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.length > 200 ||
    /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\p{Surrogate}]/u.test(input)) {
    throw new HttpError(400, 'Use a filename of 1–200 characters without paths or control characters.');
  }
  return input.trim();
}

export async function validateFile(bytes: Buffer, filename: string) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new HttpError(400, 'The file is empty.');
  if (bytes.length > limits.fileBytes) throw new HttpError(413, 'File exceeds the 5 MiB limit.');
  const type = filename.toLowerCase().match(/\.(pdf|png|jpg|jpeg)$/)?.[1];
  if (!type) throw new HttpError(415, 'Choose a PDF, PNG or JPEG file.');
  const invalid = new HttpError(422, 'The file is damaged or does not match its extension.');
  if (type === 'pdf') {
    if (!/^%PDF-\d\.\d/.test(bytes.subarray(0, 8).toString('latin1')) ||
        !/startxref\s+\d+\s+%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1'))) throw invalid;
    const count = await countPages(bytes);
    if (!count) throw new HttpError(422, 'Cannot open this PDF. Check for damage or password protection.');
    if (count > limits.pdfPages) throw new HttpError(422, 'PDF exceeds the 50-page limit.');
    return 'application/pdf';
  }
  const png = type === 'png';
  const signature = png ? [137,80,78,71,13,10,26,10] : [255,216,255];
  if (!bytes.subarray(0, signature.length).equals(Buffer.from(signature))) throw invalid;
  try {
    const image = sharp(bytes, { limitInputPixels: false, failOn: 'warning' });
    const meta = await image.metadata();
    if (meta.format !== (png ? 'png' : 'jpeg') || (meta.pages ?? 1) !== 1) throw invalid;
    if (meta.width * meta.height > limits.imagePixels) {
      throw new HttpError(422, 'Image exceeds the 20-megapixel limit.');
    }
    // Force decoding beyond the header, retaining only a thumbnail in memory.
    await sharp(bytes, { limitInputPixels: limits.imagePixels, failOn: 'warning' })
      .resize(1, 1).raw().toBuffer();
    return png ? 'image/png' : 'image/jpeg';
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalid;
  }
}
