import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  PDFDocument,
  PDFName,
  PDFRawStream,
  StandardFonts,
  decodePDFRawStream,
  rgb,
} from 'pdf-lib';
import { computeSharedContinuationEraseRegions } from './pdfAnalysis';
import {
  eraseRegionsToPdfRects,
  redactContentStream,
  redactPdfPage,
  tokenizePdfStream,
} from './pdfRedactor';
import type { EraseRegion } from './types';

function readDecodedPageStream(doc: PDFDocument, pageIndex: number): string {
  const contents = doc.getPage(pageIndex).node.lookup(PDFName.of('Contents'));
  if (contents instanceof PDFRawStream) {
    return Buffer.from(decodePDFRawStream(contents).decode()).toString('latin1');
  }
  return '';
}

test('tokenizePdfStream handles escaped parens, hex strings, dicts, and arrays', () => {
  const src = `/Part <</MCID 0>> BDC q BT /F1 10 Tf 100 700 Td (Hello \\(world\\)) Tj [<4142> -120 (CD)] TJ ET Q EMC`;
  const tokens = tokenizePdfStream(new TextEncoder().encode(src));
  const ops = tokens.filter((t) => t.kind === 'op').map((t) => t.value);
  assert.deepEqual(ops, ['BDC', 'q', 'BT', 'Tf', 'Td', 'Tj', 'TJ', 'ET', 'Q', 'EMC']);
  const lit = tokens.find((t) => t.kind === 'string');
  assert.ok(lit && lit.kind === 'string');
  assert.equal(Buffer.from(lit.bytes).toString('latin1'), 'Hello (world)');
  const arr = tokens.find((t) => t.kind === 'array');
  assert.ok(arr && arr.kind === 'array');
  assert.equal(arr.items.length, 3);
});

test('redactContentStream permanently strips erased text and keeps surviving text without white cover rect', () => {
  const stream = `
q
BT
/F1 12 Tf
1 0 0 1 72 750 Tm
(SECRET_TOP_CONTENT) Tj
1 0 0 1 72 150 Tm
(KEEP_BOTTOM_CONTENT) Tj
ET
72 740 m 500 740 l S
72 130 m 500 130 l S
Q
`;
  const rects = eraseRegionsToPdfRects(
    [{ id: 'r1', pdfPage: 1, x: 0, y: 0, width: 1, height: 0.4, source: 'manual' }],
    { x: 0, y: 0, width: 600, height: 800 },
  );
  const res = redactContentStream(
    new TextEncoder().encode(stream),
    rects,
    new Map(),
    600 * 800,
  );
  const out = Buffer.from(res.stream).toString('latin1');
  assert.ok(!out.includes('SECRET_TOP_CONTENT'), 'erased text bytes must be gone');
  assert.ok(out.includes('KEEP_BOTTOM_CONTENT'), 'kept text bytes must remain');
  assert.ok(!out.includes('72 740 m'), 'top vector divider inside erase box must be gone');
  assert.ok(out.includes('72 130 m'), 'bottom vector divider outside erase box must remain');
  assert.ok(!out.includes('1 1 1 rg'), 'must not rely on white rectangle cover-ups');
  assert.ok(res.removedTextOps >= 1);
  assert.ok(res.removedVectorOps >= 1);
});

test('redactContentStream splits a single line when only part of it falls inside erase box', () => {
  const stream = `BT /F1 10 Tf 1 0 0 1 50 500 Tm (KEEP_ME   ERASE_ME) Tj ET`;
  // Only redact x >= 110 (right side of line)
  const rects = [{ x0: 105, y0: 480, x1: 250, y1: 525 }];
  const res = redactContentStream(
    new TextEncoder().encode(stream),
    rects,
    new Map(),
    600 * 800,
  );
  const out = Buffer.from(res.stream).toString('latin1');
  assert.ok(out.includes('KEEP_ME'));
  assert.ok(!out.includes('ERASE_ME'));
  assert.ok(res.removedTextOps >= 1);
});

test('redactPdfPage permanently strips overlapping text, vector lines, and link annotations on a generated PDF', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText('Remove this confidential header', { x: 60, y: 740, size: 12, font });
  page.drawText('Keep this article body intact', { x: 60, y: 200, size: 12, font });
  page.drawRectangle({ x: 60, y: 710, width: 300, height: 12, color: rgb(0, 0, 0) });

  // Attach a link annotation inside the top erased region
  const annot = doc.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [60, 730, 320, 755],
    Border: [0, 0, 0],
    A: { Type: 'Action', S: 'URI', URI: 'https://example.com/secret' },
  });
  page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(annot)]));

  const region: EraseRegion = {
    id: 'm1',
    pdfPage: 1,
    x: 0,
    y: 0,
    width: 1,
    height: 0.25,
    source: 'manual',
  };
  const summary = await redactPdfPage(doc, page, [region], 1, true);
  assert.ok(summary.removedTextOps >= 1);
  assert.ok(summary.removedVectorOps >= 1);
  assert.equal(summary.removedAnnotations, 1);

  const saved = await doc.save();
  const reloaded = await PDFDocument.load(saved);
  const raw = readDecodedPageStream(reloaded, 0);
  // Helvetica encodes text as hex or literal depending on pdf-lib; check both
  const secretHex = Buffer.from('Remove this confidential header', 'latin1').toString('hex').toUpperCase();
  assert.ok(!raw.includes('Remove this confidential header'));
  assert.ok(!raw.toUpperCase().includes(secretHex));
  assert.equal(reloaded.getPage(0).node.lookup(PDFName.of('Annots')), undefined);
});

test('redactPdfPage permanently cleans real Sample_1 PDF p. 68 for both A7 (continuation) and A8 (host)', async () => {
  const samplePath = 'public/assets/aistudio/Sample_1_f2a9b098.pdf';
  if (!fs.existsSync(samplePath)) return;

  const bytes = fs.readFileSync(samplePath);
  const source = await PDFDocument.load(bytes, { ignoreEncryption: true });

  // Ground-truth marker on PDF p. 68 (printed p. 63): yTop=442.4, x=72.7 on 595x842 page
  const contRegions = computeSharedContinuationEraseRegions({
    pdfPage: 68,
    markerYTop: 442.4,
    markerX: 72.7,
    pageWidth: 595,
    pageHeight: 842,
    role: 'continuation',
  });
  const hostRegions = computeSharedContinuationEraseRegions({
    pdfPage: 68,
    markerYTop: 442.4,
    markerX: 72.7,
    pageWidth: 595,
    pageHeight: 842,
    role: 'host',
  });

  // A7 (continuation): remove upper article #8 references `[19]`–`[31]` & header, keep continuation & footer `63`
  const a7Pdf = await PDFDocument.create();
  const [a7Page] = await a7Pdf.copyPages(source, [67]);
  a7Pdf.addPage(a7Page);
  const a7Summary = await redactPdfPage(a7Pdf, a7Page, contRegions, 68, true);
  assert.ok(a7Summary.removedTextOps > 50, `Expected many removed text ops, got ${a7Summary.removedTextOps}`);
  assert.ok(a7Summary.removedVectorOps >= 1, 'Expected header/divider lines to be removed');
  const a7Bytes = await a7Pdf.save();
  const a7Saved = await PDFDocument.load(a7Bytes);
  const a7Stream = readDecodedPageStream(a7Saved, 0);
  assert.ok(!a7Stream.includes('746.76 l'), 'Header divider line must be removed from A7');
  assert.ok(a7Stream.includes('(63)'), 'Printed page footer 63 must be kept in A7');
  assert.ok(!a7Stream.includes('1 1 1 rg'), 'No white cover rectangle should be added');

  // Verify via pdfjs-dist real text extraction (same engine used by browsers / copy-paste / search)
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const extractText = async (buf: Uint8Array): Promise<string> => {
    const handle = await pdfjsLib.getDocument({ data: buf.slice(), verbosity: 0 }).promise;
    const p = await handle.getPage(1);
    const tc = await p.getTextContent();
    await handle.cleanup();
    return tc.items
      .map((it) => ('str' in it ? it.str : ''))
      .join('')
      .replace(/\s+/g, '');
  };

  const a7Text = await extractText(a7Bytes);
  assert.ok(!a7Text.includes('绿色建筑'), 'Article #8 text must be permanently gone from A7 text layer');
  assert.ok(!a7Text.includes('RUAN'), 'Article #8 ref [24] RUAN must be permanently gone from A7 text layer');
  assert.ok(!a7Text.includes('管杜娟'), 'Running header author must be permanently gone from A7 text layer');
  assert.ok(a7Text.includes('上接第51页'), 'Continuation marker must survive in A7 text layer');
  assert.ok(a7Text.includes('SIMMONS'), 'Article #7 ref [22] SIMMONS must survive in A7 text layer');
  assert.ok(a7Text.includes('63'), 'Printed page number 63 must survive in A7 text layer');

  // A8 (host): keep upper article #8 references `[19]`–`[31]` & header, remove continuation block below
  const a8Pdf = await PDFDocument.create();
  const [a8Page] = await a8Pdf.copyPages(source, [67]);
  a8Pdf.addPage(a8Page);
  const a8Summary = await redactPdfPage(a8Pdf, a8Page, hostRegions, 68, true);
  assert.ok(a8Summary.removedTextOps > 10, `Expected continuation text ops removed, got ${a8Summary.removedTextOps}`);
  const a8Bytes = await a8Pdf.save();
  const a8Saved = await PDFDocument.load(a8Bytes);
  const a8Stream = readDecodedPageStream(a8Saved, 0);
  assert.ok(a8Stream.includes('746.76 l'), 'Header divider line must remain in A8');
  assert.ok(a8Stream.includes('(63)'), 'Printed page footer 63 must remain in A8');
  assert.ok(!a8Stream.includes('1 1 1 rg'), 'No white cover rectangle should be added');

  const a8Text = await extractText(a8Bytes);
  assert.ok(a8Text.includes('绿色建筑'), 'Article #8 text must remain in A8 text layer');
  assert.ok(a8Text.includes('学院学报（社会科'), 'Ref [19] right margin must not shift/clip in A8');
  assert.ok(a8Text.includes('43-49.'), 'Ref [23] right margin must not shift/clip in A8');
  assert.ok(a8Text.includes('RUAN'), 'Article #8 ref [24] RUAN must remain in A8 text layer');
  assert.ok(a8Text.includes('260-264.'), 'Ref [31] right margin must not shift/clip in A8');
  assert.ok(a8Text.includes('管杜娟'), 'Running header author must remain in A8 text layer');
  assert.ok(!a8Text.includes('上接第51页'), 'Continuation marker must be permanently gone from A8 text layer');
  assert.ok(!a8Text.includes('SIMMONS'), 'Article #7 ref [22] SIMMONS must be permanently gone from A8 text layer');
  assert.ok(!a8Text.includes('甘薯卷叶病毒'), 'Article #7 text must be permanently gone from A8 text layer');
  assert.ok(a8Text.includes('63'), 'Printed page number 63 must remain in A8 text layer');
});
