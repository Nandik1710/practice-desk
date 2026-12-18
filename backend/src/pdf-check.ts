import { parentPort, workerData } from 'node:worker_threads';
import { PDFDocument } from 'pdf-lib';

// Run parsing off the Express event loop. Never render pages or execute embedded actions.
try {
  const pdf = await PDFDocument.load(workerData, {
    throwOnInvalidObject: true, updateMetadata: false,
  });
  const pages = pdf.getPages();
  if (!pages.length || pages.some(page => {
    const { width, height } = page.getSize();
    return !(width > 0 && height > 0 && Number.isFinite(width + height));
  })) throw new Error('Invalid page tree');
  parentPort!.postMessage(pages.length);
} catch {
  parentPort!.postMessage(0);
}
