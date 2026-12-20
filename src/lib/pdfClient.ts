import {
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
} from 'pdf-lib';
import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  analyzePageDigest,
  buildArticleFilename,
  buildArticlePdfPageList,
  buildTocPdfFilename,
  computeSharedContinuationEraseRegions,
  isFrontOrBackEntry,
  mergeAutoEraseRegions,
  normalizeStructuralText,
  normalizeTocPages,
} from './pdfAnalysis';
import { redactPdfPage } from './pdfRedactor';
import type { ArticleRecord, EraseRegion, JournalMetadata, PageTextDigest } from './types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type LoadedPdfHandle = pdfjsLib.PDFDocumentProxy;

/**
 * Loads a PDF ArrayBuffer into pdfjs-dist using bundled local cmaps and standard fonts
 * so Chinese CID fonts render accurately without external CDN dependencies.
 */
export async function openPdfDocument(bytes: Uint8Array): Promise<LoadedPdfHandle> {
  // Always pass a copy so pdfjs worker transfer never detaches caller's master buffer
  const copy = bytes.slice();
  const loadingTask = pdfjsLib.getDocument({
    data: copy,
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
  });
  return loadingTask.promise;
}

/**
 * Safely releases cached resources held by a loaded pdfjs-dist document.
 */
export async function closePdfDocument(doc: LoadedPdfHandle | null): Promise<void> {
  if (!doc) return;
  try {
    await doc.cleanup();
  } catch {
    // Ignore teardown errors when switching documents
  }
}

/**
 * Extracts text digests across all pages of a PDF for TOC detection,
 * page-offset voting, Article ID cross-checking, and 下转/上接 continuation linking.
 */
export async function scanAllPageDigests(
  pdfDoc: LoadedPdfHandle,
  onProgress?: (current: number, total: number) => void,
): Promise<PageTextDigest[]> {
  const total = pdfDoc.numPages;
  const digests: PageTextDigest[] = [];

  for (let p = 1; p <= total; p++) {
    const page = await pdfDoc.getPage(p);
    const content = await page.getTextContent();

    // Group items by baseline Y so TOC lines stay separated cleanly for local parsing
    const lineBuckets = new Map<number, Array<{ x: number; str: string }>>();
    for (const item of content.items) {
      if (!('str' in item) || !item.str || !item.str.trim()) continue;
      const yBucket = Math.round(item.transform[5] / 4) * 4;
      const row = lineBuckets.get(yBucket) || [];
      row.push({ x: item.transform[4], str: item.str });
      lineBuckets.set(yBucket, row);
    }
    const rawText = Array.from(lineBuckets.entries())
      .sort((a, b) => b[0] - a[0])
      .map(([, items]) =>
        items
          .sort((a, b) => a.x - b.x)
          .map((i) => i.str)
          .join(' ')
          .replace(/[ \t]+/g, ' ')
          .trim(),
      )
      .filter(Boolean)
      .join('\n');

    digests.push(analyzePageDigest(p, rawText, total));
    page.cleanup();
    if (onProgress && (p % 4 === 0 || p === total)) {
      onProgress(p, total);
    }
  }

  return digests;
}

const canvasRenderQueues = new WeakMap<HTMLCanvasElement, Promise<void>>();

/**
 * Renders a single PDF page onto an HTMLCanvasElement at the requested CSS width.
 * Serializes renders per canvas and passes back the active RenderTask for cancellation.
 */
export async function renderPdfPageToCanvas(
  pdfDoc: LoadedPdfHandle,
  pdfPageNumber: number,
  canvas: HTMLCanvasElement,
  targetWidth = 760,
  onTaskCreated?: (task: { cancel: () => void }) => void,
): Promise<void> {
  const previous = canvasRenderQueues.get(canvas) || Promise.resolve();

  const run = previous
    .catch(() => {
      // Wait for prior cancelled/failed render to release the canvas
    })
    .then(async () => {
      const safePage = Math.max(1, Math.min(pdfDoc.numPages, pdfPageNumber));
      const page = await pdfDoc.getPage(safePage);
      const baseViewport = page.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssScale = targetWidth / baseViewport.width;
      const viewport = page.getViewport({ scale: cssScale * dpr });

      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.style.width = `${Math.ceil(targetWidth)}px`;
      canvas.style.height = `${Math.ceil(baseViewport.height * cssScale)}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) {
        page.cleanup();
        return;
      }

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const renderTask = page.render({
        canvas,
        canvasContext: ctx,
        viewport,
      });
      onTaskCreated?.(renderTask);
      try {
        await renderTask.promise;
      } finally {
        page.cleanup();
      }
    });

  canvasRenderQueues.set(canvas, run);
  return run;
}

/**
 * Inspects a PDF page's text geometry to locate `（上接第 X 页）` and compute automatic
 * whiteout regions that remove unwanted content from the other article.
 */
export async function detectContinuationEraseRegionsForPage(
  pdfDoc: LoadedPdfHandle,
  pdfPage: number,
  role: 'continuation' | 'host',
): Promise<EraseRegion[]> {
  if (!pdfDoc || pdfPage < 1 || pdfPage > pdfDoc.numPages) return [];
  const page = await pdfDoc.getPage(pdfPage);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();

    interface PositionedItem {
      x: number;
      yTop: number;
      text: string;
    }

    const items: PositionedItem[] = [];
    for (const raw of textContent.items) {
      if (!('str' in raw) || !raw.str || !raw.str.trim()) continue;
      const x = raw.transform[4];
      const yTop = viewport.height - raw.transform[5];
      items.push({ x, yTop, text: raw.str });
    }

    // Group items into horizontal lines (within 5pt vertical tolerance)
    items.sort((a, b) => a.yTop - b.yTop || a.x - b.x);
    const lines: Array<{ yTop: number; minX: number; items: PositionedItem[] }> = [];
    for (const item of items) {
      const lastLine = lines[lines.length - 1];
      if (lastLine && Math.abs(item.yTop - lastLine.yTop) <= 5) {
        lastLine.items.push(item);
        lastLine.minX = Math.min(lastLine.minX, item.x);
      } else {
        lines.push({ yTop: item.yTop, minX: item.x, items: [item] });
      }
    }

    for (const line of lines) {
      line.items.sort((a, b) => a.x - b.x);
      const joined = normalizeStructuralText(line.items.map((i) => i.text).join(''));
      const compact = joined.replace(/\s+/g, '');
      const matchIdx = compact.search(/\(?(上接第?\d{1,4}页)\)?/);
      if (matchIdx !== -1) {
        // Approximate the X coordinate of the matched marker on the line
        let acc = 0;
        let markerX = line.minX;
        for (const it of line.items) {
          const cleaned = normalizeStructuralText(it.text).replace(/\s+/g, '');
          if (acc + cleaned.length > matchIdx) {
            markerX = it.x;
            break;
          }
          acc += cleaned.length;
        }
        return computeSharedContinuationEraseRegions({
          pdfPage,
          markerYTop: line.yTop,
          markerX,
          pageWidth: viewport.width,
          pageHeight: viewport.height,
          role,
        });
      }
    }
    return [];
  } finally {
    page.cleanup();
  }
}

/**
 * Automatically detects and attaches whiteout regions on shared continuation pages
 * for all articles (preserving any user-created manual erase boxes).
 */
export async function autoDetectEraseRegionsForArticles(
  pdfDoc: LoadedPdfHandle,
  articles: ArticleRecord[],
  pageOffset: number,
): Promise<ArticleRecord[]> {
  const updated = [...articles];
  const autoByArticleId = new Map<string, EraseRegion[]>();

  for (const art of articles) {
    if (isFrontOrBackEntry(art)) continue;
    for (const contPrinted of art.continuationPrintedPages) {
      const pdfPage = contPrinted + pageOffset;
      if (pdfPage < 1 || pdfPage > pdfDoc.numPages) continue;

      const host = articles.find(
        (other) =>
          !isFrontOrBackEntry(other) &&
          other.id !== art.id &&
          contPrinted >= other.printedStart &&
          contPrinted <= other.printedEnd,
      );
      if (!host) continue;

      const contRegions = await detectContinuationEraseRegionsForPage(pdfDoc, pdfPage, 'continuation');
      if (contRegions.length > 0) {
        autoByArticleId.set(art.id, [...(autoByArticleId.get(art.id) || []), ...contRegions]);
      }

      const hostRegions = await detectContinuationEraseRegionsForPage(pdfDoc, pdfPage, 'host');
      if (hostRegions.length > 0) {
        autoByArticleId.set(host.id, [...(autoByArticleId.get(host.id) || []), ...hostRegions]);
      }
    }
  }

  for (let i = 0; i < updated.length; i++) {
    const art = updated[i];
    const autoList = autoByArticleId.get(art.id) || [];
    updated[i] = {
      ...art,
      eraseRegions: mergeAutoEraseRegions(art.eraseRegions, autoList),
    };
  }
  return updated;
}

/**
 * Decodes a partially-overlapping PDF Image XObject (JPEG/Flate RGB/Gray) onto an
 * offscreen canvas, permanently blanks the erased pixel regions to pure white, and
 * returns replacement PNG/JPEG bytes so original pixels cannot be recovered.
 */
async function sanitizePartialImageXObject(params: {
  xObjectStream: PDFStream;
  xObjectName: string;
  localRects: Array<{ x: number; y: number; width: number; height: number }>;
}): Promise<{ bytes: Uint8Array; format: 'png' | 'jpg' } | null> {
  if (typeof document === 'undefined' || !(params.xObjectStream instanceof PDFRawStream)) {
    return null;
  }
  const { dict } = params.xObjectStream;
  const widthObj = dict.get(PDFName.of('Width'));
  const heightObj = dict.get(PDFName.of('Height'));
  const width = widthObj instanceof PDFNumber ? widthObj.asNumber() : 0;
  const height = heightObj instanceof PDFNumber ? heightObj.asNumber() : 0;
  if (width <= 0 || height <= 0 || width > 8000 || height > 8000) return null;

  const filterRaw = dict.get(PDFName.of('Filter'))?.toString() || '';
  const colorSpaceRaw = dict.get(PDFName.of('ColorSpace'))?.toString() || '';
  const bpcObj = dict.get(PDFName.of('BitsPerComponent'));
  const bpc = bpcObj instanceof PDFNumber ? bpcObj.asNumber() : 8;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  let outputFormat: 'png' | 'jpg' = 'png';

  if (filterRaw.includes('/DCTDecode')) {
    const rawBytes = params.xObjectStream.getContents();
    const blob = new Blob([rawBytes.slice()], { type: 'image/jpeg' });
    const bitmap = await createImageBitmap(blob);
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    outputFormat = 'jpg';
  } else if (filterRaw.includes('/FlateDecode') && bpc === 8) {
    const decoded = decodePDFRawStream(params.xObjectStream).decode();
    const pixelCount = width * height;
    const imgData = ctx.createImageData(width, height);
    if (decoded.length === pixelCount * 3 && (!colorSpaceRaw || colorSpaceRaw.includes('RGB'))) {
      for (let i = 0, j = 0; i < pixelCount; i++, j += 3) {
        imgData.data[i * 4] = decoded[j];
        imgData.data[i * 4 + 1] = decoded[j + 1];
        imgData.data[i * 4 + 2] = decoded[j + 2];
        imgData.data[i * 4 + 3] = 255;
      }
    } else if (decoded.length === pixelCount && colorSpaceRaw.includes('Gray')) {
      for (let i = 0; i < pixelCount; i++) {
        const g = decoded[i];
        imgData.data[i * 4] = g;
        imgData.data[i * 4 + 1] = g;
        imgData.data[i * 4 + 2] = g;
        imgData.data[i * 4 + 3] = 255;
      }
    } else {
      return null;
    }
    ctx.putImageData(imgData, 0, 0);
    outputFormat = 'png';
  } else {
    return null;
  }

  // Permanently overwrite erased image pixels with white
  ctx.fillStyle = '#FFFFFF';
  for (const r of params.localRects) {
    ctx.fillRect(
      Math.floor(r.x * width),
      Math.floor(r.y * height),
      Math.ceil(r.width * width),
      Math.ceil(r.height * height),
    );
  }

  const mime = outputFormat === 'jpg' ? 'image/jpeg' : 'image/png';
  const outBlob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, mime, outputFormat === 'jpg' ? 0.92 : undefined),
  );
  if (!outBlob) return null;
  const buf = await outBlob.arrayBuffer();
  return { bytes: new Uint8Array(buf), format: outputFormat };
}

/**
 * Losslessly extracts a single article PDF (including non-contiguous continuation pages
 * and user-added extra pages) using pdf-lib, permanently stripping any erased text,
 * vector graphics, annotations, and image pixels inside active erase regions.
 */
export async function extractSingleArticlePdf(
  sourcePdfDoc: PDFDocument,
  article: ArticleRecord,
  metadata: JournalMetadata,
  includeContinuations = true,
  autoCleanContinuations = true,
): Promise<Uint8Array> {
  const pdfPages = buildArticlePdfPageList(
    article,
    metadata.pageOffset,
    metadata.totalPdfPages,
    includeContinuations,
  );
  if (pdfPages.length === 0) {
    throw new Error(`A${article.index} has no valid PDF pages to extract.`);
  }

  const outPdf = await PDFDocument.create();
  const zeroBasedIndices = pdfPages.map((p) => p - 1);
  const copiedPages = await outPdf.copyPages(sourcePdfDoc, zeroBasedIndices);

  for (let i = 0; i < copiedPages.length; i++) {
    const copied = copiedPages[i];
    outPdf.addPage(copied);
    await redactPdfPage(outPdf, copied, article.eraseRegions, pdfPages[i], autoCleanContinuations, {
      sanitizePartialImage: sanitizePartialImageXObject,
    });
  }

  outPdf.setTitle(article.titleZh || article.titleEn || `A${article.index}`);
  if (article.authorsZh.length > 0 || article.authorsEn.length > 0) {
    outPdf.setAuthor([...article.authorsZh, ...article.authorsEn].join(', '));
  }
  const subjectParts = [
    metadata.titleZh || metadata.titleEn,
    metadata.volume ? `Vol. ${metadata.volume}` : '',
    metadata.issue ? `No. ${metadata.issue}` : '',
    article.doi ? `DOI: ${article.doi}` : '',
  ].filter(Boolean);
  if (subjectParts.length > 0) {
    outPdf.setSubject(subjectParts.join(' · '));
  }
  outPdf.setCreator('Splitora PDF Splitter');

  return outPdf.save();
}

/**
 * Losslessly extracts the journal's Table of Contents pages into a standalone TOC.pdf,
 * permanently stripping any erased content and omitting excluded pages.
 */
export async function extractTocPdf(
  sourcePdfDoc: PDFDocument,
  metadata: JournalMetadata,
  tocPdfPages = metadata.tocPdfPages,
  options?: {
    eraseRegions?: EraseRegion[];
    excludedPdfPages?: number[];
  },
): Promise<Uint8Array> {
  const excluded = new Set(options?.excludedPdfPages || []);
  const pages = normalizeTocPages(tocPdfPages, metadata.totalPdfPages).filter(
    (p) => !excluded.has(p),
  );
  if (pages.length === 0) {
    throw new Error('No valid Table of Contents PDF pages configured.');
  }

  const outPdf = await PDFDocument.create();
  const copiedPages = await outPdf.copyPages(
    sourcePdfDoc,
    pages.map((p) => p - 1),
  );
  for (let i = 0; i < copiedPages.length; i++) {
    const copied = copiedPages[i];
    outPdf.addPage(copied);
    await redactPdfPage(outPdf, copied, options?.eraseRegions, pages[i], true, {
      sanitizePartialImage: sanitizePartialImageXObject,
    });
  }

  outPdf.setTitle('TOC');
  const subjectParts = [
    metadata.titleZh || metadata.titleEn,
    metadata.volume ? `Vol. ${metadata.volume}` : '',
    metadata.issue ? `No. ${metadata.issue}` : '',
    'Table of Contents',
  ].filter(Boolean);
  if (subjectParts.length > 0) {
    outPdf.setSubject(subjectParts.join(' · '));
  }
  outPdf.setCreator('Splitora PDF Splitter');

  return outPdf.save();
}

/**
 * Triggers a clean browser download for a binary Blob.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Splits all selected files losslessly and bundles ONLY the extracted PDFs
 * (TOC.pdf + A1.pdf, A2.pdf, ...) into a downloadable ZIP archive.
 */
export async function exportArticlesZip(
  sourcePdfBytes: Uint8Array,
  articles: ArticleRecord[],
  metadata: JournalMetadata,
  options: {
    includeContinuations: boolean;
    autoCleanContinuations?: boolean;
    includeToc?: boolean;
    tocPdfPages?: number[];
    tocEraseRegions?: EraseRegion[];
    tocExcludedPdfPages?: number[];
    filenamePrefix: string;
    onProgress?: (current: number, total: number, title: string) => void;
  },
): Promise<{ blob: Blob; fileCount: number; includedToc: boolean }> {
  const selected = articles.filter((a) => a.selected);
  const excludedToc = new Set(options.tocExcludedPdfPages || []);
  const tocPages = normalizeTocPages(
    options.tocPdfPages ?? metadata.tocPdfPages,
    metadata.totalPdfPages,
  ).filter((p) => !excludedToc.has(p));
  const shouldIncludeToc = Boolean(options.includeToc ?? true) && tocPages.length > 0;
  const autoClean = options.autoCleanContinuations ?? true;

  if (selected.length === 0 && !shouldIncludeToc) {
    throw new Error('Select at least one article or TOC to export.');
  }

  const sourcePdfDoc = await PDFDocument.load(sourcePdfBytes, { ignoreEncryption: true });
  const zip = new JSZip();
  const totalSteps = selected.length + (shouldIncludeToc ? 1 : 0);
  let step = 0;

  if (shouldIncludeToc) {
    step += 1;
    options.onProgress?.(step, totalSteps, 'TOC.pdf');
    const tocBytes = await extractTocPdf(sourcePdfDoc, metadata, tocPages, {
      eraseRegions: options.tocEraseRegions,
      excludedPdfPages: options.tocExcludedPdfPages,
    });
    zip.file(buildTocPdfFilename(), tocBytes);
  }

  for (let i = 0; i < selected.length; i++) {
    step += 1;
    const article = selected[i];
    const filename = buildArticleFilename(article, options.filenamePrefix);
    options.onProgress?.(step, totalSteps, filename);
    const bytes = await extractSingleArticlePdf(
      sourcePdfDoc,
      article,
      metadata,
      options.includeContinuations,
      autoClean,
    );
    zip.file(filename, bytes);
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  return { blob, fileCount: selected.length, includedToc: shouldIncludeToc };
}
