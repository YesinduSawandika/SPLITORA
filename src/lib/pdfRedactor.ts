import {
  PDFArray,
  PDFContentStream,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  decodePDFRawStream,
} from 'pdf-lib';
import type { EraseRegion } from './types';

export type PdfMatrix = [number, number, number, number, number, number];

export interface PdfRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PartialImageOverlap {
  xObjectName: string;
  ctm: PdfMatrix;
  bbox: PdfRect;
  /** Overlapping redaction rects in the image's normalized local top-left [0..1] space */
  localNormalizedRects: Array<{ x: number; y: number; width: number; height: number }>;
}

export interface RedactStreamResult {
  stream: Uint8Array;
  removedTextOps: number;
  removedVectorOps: number;
  removedImageOps: number;
  removedInlineImages: number;
  usedXObjects: Set<string>;
  partialImages: PartialImageOverlap[];
}

export interface RedactPageOptions {
  /**
   * Optional browser-side callback to permanently blank overlapping pixels inside
   * a partially-overlapping Image XObject. Must return PNG or JPEG bytes of the
   * cleaned image with erased regions stamped pure white (or transparent->white).
   */
  sanitizePartialImage?: (params: {
    xObjectStream: PDFStream;
    xObjectName: string;
    localRects: Array<{ x: number; y: number; width: number; height: number }>;
  }) => Promise<{ bytes: Uint8Array; format: 'png' | 'jpg' } | null>;
}

export interface RedactPageSummary {
  removedTextOps: number;
  removedVectorOps: number;
  removedImageOps: number;
  removedAnnotations: number;
  sanitizedImages: number;
  prunedXObjects: number;
}

const IDENTITY_MATRIX: PdfMatrix = [1, 0, 0, 1, 0, 0];

/**
 * Multiplies two 2D affine PDF matrices (row-vector convention: [a b c d e f]).
 * Result represents applying `m1` first, then `m2`.
 */
export function multiplyMatrix(m1: PdfMatrix, m2: PdfMatrix): PdfMatrix {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + b1 * c2,
    a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2,
    c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2,
    e1 * b2 + f1 * d2 + f2,
  ];
}

export function transformPoint(x: number, y: number, m: PdfMatrix): { x: number; y: number } {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

export function transformRect(r: PdfRect, m: PdfMatrix): PdfRect {
  const p1 = transformPoint(r.x0, r.y0, m);
  const p2 = transformPoint(r.x1, r.y0, m);
  const p3 = transformPoint(r.x1, r.y1, m);
  const p4 = transformPoint(r.x0, r.y1, m);
  return {
    x0: Math.min(p1.x, p2.x, p3.x, p4.x),
    y0: Math.min(p1.y, p2.y, p3.y, p4.y),
    x1: Math.max(p1.x, p2.x, p3.x, p4.x),
    y1: Math.max(p1.y, p2.y, p3.y, p4.y),
  };
}

export function rectsIntersect(a: PdfRect, b: PdfRect): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

export function rectArea(r: PdfRect): number {
  return Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0);
}

export function intersectionArea(a: PdfRect, b: PdfRect): number {
  const ix0 = Math.max(a.x0, b.x0);
  const iy0 = Math.max(a.y0, b.y0);
  const ix1 = Math.min(a.x1, b.x1);
  const iy1 = Math.min(a.y1, b.y1);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  return (ix1 - ix0) * (iy1 - iy0);
}

function isRectFullyCoveredByAny(target: PdfRect, redactRects: PdfRect[], margin = 1): boolean {
  const expanded = redactRects.map((r) => ({
    x0: r.x0 - margin,
    y0: r.y0 - margin,
    x1: r.x1 + margin,
    y1: r.y1 + margin,
  }));
  // Fast check: single rect covers target
  for (const r of expanded) {
    if (target.x0 >= r.x0 && target.y0 >= r.y0 && target.x1 <= r.x1 && target.y1 <= r.y1) {
      return true;
    }
  }
  // Check corners if multiple adjacent rects tile target
  const area = rectArea(target);
  if (area <= 0) return false;
  let covered = 0;
  for (const r of expanded) {
    covered += intersectionArea(target, r);
  }
  return covered >= area * 0.985;
}

function overlapFraction(target: PdfRect, redactRects: PdfRect[]): number {
  const area = rectArea(target);
  if (area <= 0) {
    // Zero-area point or perfectly flat horizontal/vertical line segment
    return redactRects.some(
      (r) => target.x0 <= r.x1 && target.x1 >= r.x0 && target.y0 <= r.y1 && target.y1 >= r.y0,
    )
      ? 1
      : 0;
  }
  let maxOverlap = 0;
  let sumOverlap = 0;
  for (const r of redactRects) {
    const a = intersectionArea(target, r);
    sumOverlap += a;
    if (a > maxOverlap) maxOverlap = a;
  }
  return Math.min(1, Math.max(maxOverlap, sumOverlap) / area);
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 10000) / 10000;
  if (Object.is(rounded, -0)) return '0';
  return String(rounded);
}

/**
 * Converts normalized top-left UI erase regions into PDF bottom-left CropBox rectangles.
 */
export function eraseRegionsToPdfRects(
  regions: EraseRegion[],
  cropBox: { x: number; y: number; width: number; height: number },
): PdfRect[] {
  const out: PdfRect[] = [];
  for (const r of regions) {
    const x = Math.max(0, Math.min(1, r.x));
    const y = Math.max(0, Math.min(1, r.y));
    const w = Math.max(0, Math.min(1 - x, r.width));
    const h = Math.max(0, Math.min(1 - y, r.height));
    if (w <= 0 || h <= 0) continue;
    const x0 = cropBox.x + x * cropBox.width;
    const x1 = cropBox.x + (x + w) * cropBox.width;
    const y1 = cropBox.y + (1 - y) * cropBox.height;
    const y0 = cropBox.y + (1 - y - h) * cropBox.height;
    out.push({ x0, y0, x1, y1 });
  }
  return out;
}

// ---------------------------------------------------------------------------
// PDF Content Stream Tokenizer
// ---------------------------------------------------------------------------

export type PdfToken =
  | { kind: 'number'; value: number; raw: string }
  | { kind: 'string'; bytes: Uint8Array; raw: string }
  | { kind: 'hex'; bytes: Uint8Array; raw: string }
  | { kind: 'name'; value: string; raw: string }
  | { kind: 'array'; items: PdfToken[]; raw: string }
  | { kind: 'dict'; raw: string }
  | { kind: 'bool'; value: boolean; raw: string }
  | { kind: 'null'; raw: string }
  | { kind: 'op'; value: string; raw: string }
  | { kind: 'inline-image'; dictRaw: string; raw: string };

const latin1Decoder = new TextDecoder('latin1');

function isWhitespace(b: number): boolean {
  return b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20;
}

function isDelimiter(b: number): boolean {
  return (
    b === 0x28 || // (
    b === 0x29 || // )
    b === 0x3c || // <
    b === 0x3e || // >
    b === 0x5b || // [
    b === 0x5d || // ]
    b === 0x7b || // {
    b === 0x7d || // }
    b === 0x2f || // /
    b === 0x25 // %
  );
}

function readLiteralString(data: Uint8Array, start: number): { bytes: Uint8Array; raw: string; next: number } {
  const bytes: number[] = [];
  let i = start + 1; // skip '('
  let depth = 1;
  while (i < data.length && depth > 0) {
    const ch = data[i];
    if (ch === 0x5c) {
      // Backslash escape
      i++;
      if (i >= data.length) break;
      const esc = data[i];
      if (esc === 0x6e) {
        bytes.push(0x0a);
        i++;
      } else if (esc === 0x72) {
        bytes.push(0x0d);
        i++;
      } else if (esc === 0x74) {
        bytes.push(0x09);
        i++;
      } else if (esc === 0x62) {
        bytes.push(0x08);
        i++;
      } else if (esc === 0x66) {
        bytes.push(0x0c);
        i++;
      } else if (esc === 0x0d) {
        i++;
        if (i < data.length && data[i] === 0x0a) i++;
      } else if (esc === 0x0a) {
        i++;
      } else if (esc >= 0x30 && esc <= 0x37) {
        // Octal 1..3 digits
        let oct = esc - 0x30;
        i++;
        for (let k = 0; k < 2 && i < data.length; k++) {
          const d = data[i];
          if (d >= 0x30 && d <= 0x37) {
            oct = oct * 8 + (d - 0x30);
            i++;
          } else {
            break;
          }
        }
        bytes.push(oct & 0xff);
      } else {
        bytes.push(esc);
        i++;
      }
    } else if (ch === 0x28) {
      depth++;
      bytes.push(ch);
      i++;
    } else if (ch === 0x29) {
      depth--;
      if (depth > 0) bytes.push(ch);
      i++;
    } else if (ch === 0x0d) {
      // PDF spec normalizes unescaped CR/CRLF inside strings to LF
      bytes.push(0x0a);
      i++;
      if (i < data.length && data[i] === 0x0a) i++;
    } else {
      bytes.push(ch);
      i++;
    }
  }
  return {
    bytes: new Uint8Array(bytes),
    raw: latin1Decoder.decode(data.subarray(start, i)),
    next: i,
  };
}

function readHexString(data: Uint8Array, start: number): { bytes: Uint8Array; raw: string; next: number } {
  const hexChars: number[] = [];
  let i = start + 1; // skip '<'
  while (i < data.length && data[i] !== 0x3e) {
    const ch = data[i];
    if (!isWhitespace(ch)) {
      hexChars.push(ch);
    }
    i++;
  }
  if (i < data.length && data[i] === 0x3e) i++;
  if (hexChars.length % 2 === 1) hexChars.push(0x30); // pad trailing '0'
  const bytes = new Uint8Array(hexChars.length / 2);
  for (let j = 0; j < bytes.length; j++) {
    const hi = parseInt(String.fromCharCode(hexChars[j * 2]), 16);
    const lo = parseInt(String.fromCharCode(hexChars[j * 2 + 1]), 16);
    bytes[j] = ((Number.isNaN(hi) ? 0 : hi) << 4) | (Number.isNaN(lo) ? 0 : lo);
  }
  return {
    bytes,
    raw: latin1Decoder.decode(data.subarray(start, i)),
    next: i,
  };
}

function readDictRaw(data: Uint8Array, start: number): { raw: string; next: number } {
  let i = start + 2; // skip '<<'
  let depth = 1;
  while (i < data.length && depth > 0) {
    const ch = data[i];
    if (ch === 0x28) {
      i = readLiteralString(data, i).next;
    } else if (ch === 0x3c && data[i + 1] === 0x3c) {
      depth++;
      i += 2;
    } else if (ch === 0x3e && data[i + 1] === 0x3e) {
      depth--;
      i += 2;
    } else if (ch === 0x25) {
      while (i < data.length && data[i] !== 0x0a && data[i] !== 0x0d) i++;
    } else {
      i++;
    }
  }
  return { raw: latin1Decoder.decode(data.subarray(start, i)), next: i };
}

function readInlineImage(data: Uint8Array, start: number): { token: PdfToken; next: number } {
  // Positioned right after 'BI'
  let i = start;
  while (i < data.length) {
    // Look for 'ID' delimiter surrounded by whitespace/delimiter
    if (
      data[i] === 0x49 && // I
      data[i + 1] === 0x44 && // D
      (i === start || isWhitespace(data[i - 1]) || isDelimiter(data[i - 1])) &&
      (i + 2 >= data.length || isWhitespace(data[i + 2]) || isDelimiter(data[i + 2]))
    ) {
      break;
    }
    if (data[i] === 0x28) i = readLiteralString(data, i).next;
    else i++;
  }
  const dictRaw = latin1Decoder.decode(data.subarray(start, i));
  let idEnd = i + 2;
  if (idEnd < data.length && isWhitespace(data[idEnd])) idEnd++;

  // Scan binary payload for whitespace + EI + (whitespace | delimiter | EOF)
  let eiPos = idEnd;
  while (eiPos + 1 < data.length) {
    if (
      isWhitespace(data[eiPos]) &&
      data[eiPos + 1] === 0x45 && // E
      data[eiPos + 2] === 0x49 && // I
      (eiPos + 3 >= data.length || isWhitespace(data[eiPos + 3]) || isDelimiter(data[eiPos + 3]))
    ) {
      break;
    }
    eiPos++;
  }
  const end = Math.min(data.length, eiPos + 3);
  return {
    token: {
      kind: 'inline-image',
      dictRaw,
      raw: `BI${latin1Decoder.decode(data.subarray(start, end))}`,
    },
    next: end,
  };
}

/**
 * Tokenizes a decoded PDF content stream into operands and operators without corrupting
 * string literals, hex strings, dicts, arrays, or inline images.
 */
export function tokenizePdfStream(data: Uint8Array): PdfToken[] {
  const tokens: PdfToken[] = [];
  const stack: PdfToken[][] = [];
  let i = 0;

  const emit = (tok: PdfToken) => {
    if (stack.length > 0) {
      stack[stack.length - 1].push(tok);
    } else {
      tokens.push(tok);
    }
  };

  while (i < data.length) {
    const ch = data[i];
    if (isWhitespace(ch)) {
      i++;
      continue;
    }
    if (ch === 0x25) {
      // Comment
      while (i < data.length && data[i] !== 0x0a && data[i] !== 0x0d) i++;
      continue;
    }
    if (ch === 0x28) {
      const s = readLiteralString(data, i);
      emit({ kind: 'string', bytes: s.bytes, raw: s.raw });
      i = s.next;
      continue;
    }
    if (ch === 0x3c) {
      if (data[i + 1] === 0x3c) {
        const d = readDictRaw(data, i);
        emit({ kind: 'dict', raw: d.raw });
        i = d.next;
      } else {
        const h = readHexString(data, i);
        emit({ kind: 'hex', bytes: h.bytes, raw: h.raw });
        i = h.next;
      }
      continue;
    }
    if (ch === 0x5b) {
      // Start array
      stack.push([]);
      i++;
      continue;
    }
    if (ch === 0x5d) {
      // End array
      i++;
      if (stack.length > 0) {
        const items = stack.pop()!;
        emit({
          kind: 'array',
          items,
          raw: `[${items.map((it) => it.raw).join(' ')}]`,
        });
      }
      continue;
    }
    if (ch === 0x2f) {
      // Name
      const start = i;
      i++;
      while (i < data.length && !isWhitespace(data[i]) && !isDelimiter(data[i])) i++;
      const raw = latin1Decoder.decode(data.subarray(start, i));
      emit({ kind: 'name', value: raw.slice(1), raw });
      continue;
    }
    // Regular token (number, bool, null, or operator)
    const start = i;
    while (i < data.length && !isWhitespace(data[i]) && !isDelimiter(data[i])) i++;
    const raw = latin1Decoder.decode(data.subarray(start, i));
    if (!raw) {
      i++;
      continue;
    }
    if (raw === 'BI' && stack.length === 0) {
      const img = readInlineImage(data, i);
      emit(img.token);
      i = img.next;
      continue;
    }
    if (raw === 'true' || raw === 'false') {
      emit({ kind: 'bool', value: raw === 'true', raw });
    } else if (raw === 'null') {
      emit({ kind: 'null', raw });
    } else if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw)) {
      emit({ kind: 'number', value: Number(raw), raw });
    } else {
      emit({ kind: 'op', value: raw, raw });
    }
  }

  return tokens;
}

/**
 * Encodes arbitrary byte sequences cleanly as PDF hex strings `<...>` (for high/control bytes)
 * or compact escaped literal strings `(...)` (for plain printable ASCII).
 */
export function encodePdfBytes(bytes: Uint8Array): string {
  let useHex = false;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 0x20 || b > 0x7e) {
      useHex = true;
      break;
    }
  }
  if (useHex) {
    let hex = '<';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0').toUpperCase();
    }
    return `${hex}>`;
  }
  let out = '(';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x5c || b === 0x28 || b === 0x29) {
      out += '\\' + String.fromCharCode(b);
    } else {
      out += String.fromCharCode(b);
    }
  }
  return `${out})`;
}

// ---------------------------------------------------------------------------
// Font Width Extraction (Simple TrueType/Type1 & Type0 CID Fonts)
// ---------------------------------------------------------------------------

export interface FontMetrics {
  isTwoByte: boolean;
  defaultWidth: number;
  widths: Map<number, number>;
  missingWidth: number;
}

function buildFontMetrics(doc: PDFDocument, fontObj: PDFDict): FontMetrics {
  const subtype = fontObj.get(PDFName.of('Subtype'))?.toString() || '';
  const widths = new Map<number, number>();
  let defaultWidth = 500;
  let missingWidth = 500;
  let isTwoByte = false;

  if (subtype === '/Type0') {
    isTwoByte = true;
    defaultWidth = 1000;
    const descArr = fontObj.lookup(PDFName.of('DescendantFonts'));
    if (descArr instanceof PDFArray && descArr.size() > 0) {
      const cidFont = doc.context.lookup(descArr.get(0));
      if (cidFont instanceof PDFDict) {
        const dw = cidFont.get(PDFName.of('DW'));
        if (dw instanceof PDFNumber) defaultWidth = dw.asNumber();
        const wArr = cidFont.lookup(PDFName.of('W'));
        if (wArr instanceof PDFArray) {
          let idx = 0;
          while (idx < wArr.size()) {
            const cFirstObj = wArr.lookup(idx);
            const nextObj = wArr.lookup(idx + 1);
            if (!(cFirstObj instanceof PDFNumber)) break;
            const cFirst = cFirstObj.asNumber();
            if (nextObj instanceof PDFArray) {
              for (let k = 0; k < nextObj.size(); k++) {
                const v = nextObj.lookup(k);
                if (v instanceof PDFNumber) widths.set(cFirst + k, v.asNumber());
              }
              idx += 2;
            } else if (nextObj instanceof PDFNumber) {
              const cLast = nextObj.asNumber();
              const wVal = wArr.lookup(idx + 2);
              if (wVal instanceof PDFNumber) {
                for (let c = cFirst; c <= cLast; c++) widths.set(c, wVal.asNumber());
              }
              idx += 3;
            } else {
              break;
            }
          }
        }
      }
    }
    return { isTwoByte, defaultWidth, widths, missingWidth: defaultWidth };
  }

  // Simple font (/TrueType, /Type1, /MMType1, /Type3)
  const firstCharObj = fontObj.get(PDFName.of('FirstChar'));
  const firstChar = firstCharObj instanceof PDFNumber ? firstCharObj.asNumber() : 0;
  const wArr = fontObj.lookup(PDFName.of('Widths'));
  const scale = subtype === '/Type3' ? (() => {
    const fm = fontObj.lookup(PDFName.of('FontMatrix'));
    if (fm instanceof PDFArray && fm.size() >= 1) {
      const s = fm.lookup(0);
      if (s instanceof PDFNumber) return s.asNumber() * 1000;
    }
    return 1;
  })() : 1;

  if (wArr instanceof PDFArray) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < wArr.size(); i++) {
      const v = wArr.lookup(i);
      if (v instanceof PDFNumber) {
        const w = v.asNumber() * scale;
        widths.set(firstChar + i, w);
        if (w > 0) {
          sum += w;
          count++;
        }
      }
    }
    if (count > 0) defaultWidth = sum / count;
  }

  const fd = fontObj.lookup(PDFName.of('FontDescriptor'));
  if (fd instanceof PDFDict) {
    const mw = fd.get(PDFName.of('MissingWidth'));
    if (mw instanceof PDFNumber && mw.asNumber() > 0) {
      missingWidth = mw.asNumber();
    } else {
      missingWidth = defaultWidth;
    }
  } else {
    missingWidth = defaultWidth;
  }

  return { isTwoByte, defaultWidth, widths, missingWidth };
}

function getPageFontMetricsMap(doc: PDFDocument, resources: PDFDict | undefined): Map<string, FontMetrics> {
  const map = new Map<string, FontMetrics>();
  if (!resources) return map;
  const fonts = resources.lookup(PDFName.of('Font'));
  if (!(fonts instanceof PDFDict)) return map;
  for (const key of fonts.keys()) {
    const fObj = fonts.lookup(key);
    if (fObj instanceof PDFDict) {
      const name = key.toString().replace(/^\//, '');
      map.set(name, buildFontMetrics(doc, fObj));
    }
  }
  return map;
}

function charCodeAdvanceTextSpace(
  code: number,
  isTwoByte: boolean,
  metrics: FontMetrics | undefined,
  fontSize: number,
  charSpace: number,
  wordSpace: number,
  horizScale: number,
): number {
  const w0 = metrics?.widths.get(code) ?? metrics?.missingWidth ?? (isTwoByte ? 1000 : 500);
  const ws = !isTwoByte && code === 32 ? wordSpace : 0;
  return ((w0 / 1000) * fontSize + charSpace + ws) * (horizScale / 100);
}

interface GlyphRunSlice {
  bytes: Uint8Array;
  advance: number;
  startOffset: number;
  endOffset: number;
  code: number;
}

function splitBytesIntoGlyphUnits(
  bytes: Uint8Array,
  metrics: FontMetrics | undefined,
  fontSize: number,
  charSpace: number,
  wordSpace: number,
  horizScale: number,
): GlyphRunSlice[] {
  const twoByte = Boolean(metrics?.isTwoByte);
  const step = twoByte ? 2 : 1;
  const units: GlyphRunSlice[] = [];
  let offset = 0;

  for (let i = 0; i < bytes.length; i += step) {
    const endIdx = Math.min(bytes.length, i + step);
    const slice = bytes.subarray(i, endIdx);
    const code = twoByte && slice.length === 2 ? (slice[0] << 8) | slice[1] : slice[0];
    const advance = charCodeAdvanceTextSpace(
      code,
      twoByte,
      metrics,
      fontSize,
      charSpace,
      wordSpace,
      horizScale,
    );
    units.push({
      bytes: slice,
      advance,
      startOffset: offset,
      endOffset: offset + advance,
      code,
    });
    offset += advance;
  }

  return units;
}

// ---------------------------------------------------------------------------
// Content Stream Redactor
// ---------------------------------------------------------------------------

interface GraphicsState {
  ctm: PdfMatrix;
  fontName: string;
  fontSize: number;
  charSpace: number;
  wordSpace: number;
  horizScale: number;
  leading: number;
  textRise: number;
}

function cloneState(s: GraphicsState): GraphicsState {
  return {
    ctm: [...s.ctm] as PdfMatrix,
    fontName: s.fontName,
    fontSize: s.fontSize,
    charSpace: s.charSpace,
    wordSpace: s.wordSpace,
    horizScale: s.horizScale,
    leading: s.leading,
    textRise: s.textRise,
  };
}

function glyphBBoxInPage(
  startX: number,
  endX: number,
  fontSize: number,
  textRise: number,
  tm: PdfMatrix,
  ctm: PdfMatrix,
): PdfRect {
  const trm = multiplyMatrix(tm, ctm);
  // Cover descender (-0.2 * fs) through cap/ascent (+0.85 * fs)
  const yLo = textRise - 0.18 * fontSize;
  const yHi = textRise + 0.85 * fontSize;
  return transformRect(
    {
      x0: Math.min(startX, endX),
      y0: Math.min(yLo, yHi),
      x1: Math.max(startX, endX),
      y1: Math.max(yLo, yHi),
    },
    trm,
  );
}

function shouldRedactGlyph(
  glyphBox: PdfRect,
  redactRects: PdfRect[],
): boolean {
  // Check glyph center AND generous overlap so partially clipped text lines are truly removed
  const cx = (glyphBox.x0 + glyphBox.x1) / 2;
  const cy = (glyphBox.y0 + glyphBox.y1) / 2;
  for (const r of redactRects) {
    if (cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1) return true;
    if (rectsIntersect(glyphBox, r)) {
      const area = rectArea(glyphBox);
      if (area > 0 && intersectionArea(glyphBox, r) / area >= 0.35) {
        return true;
      }
    }
  }
  return false;
}

function joinBytes(chunks: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * Redacts a single decoded PDF content stream by physically stripping text characters,
 * vector strokes/fills, inline images, and fully-covered XObjects inside `redactRects`.
 */
export function redactContentStream(
  rawStreamBytes: Uint8Array,
  redactRects: PdfRect[],
  fontMetricsMap: Map<string, FontMetrics>,
  pageArea: number,
  xObjectSubtypes: Map<string, string> = new Map(),
): RedactStreamResult {
  const tokens = tokenizePdfStream(rawStreamBytes);
  const out: string[] = [];
  const stateStack: GraphicsState[] = [];
  let state: GraphicsState = {
    ctm: [...IDENTITY_MATRIX],
    fontName: '',
    fontSize: 10,
    charSpace: 0,
    wordSpace: 0,
    horizScale: 100,
    leading: 0,
    textRise: 0,
  };

  let textMatrix: PdfMatrix = [...IDENTITY_MATRIX];
  let textLineMatrix: PdfMatrix = [...IDENTITY_MATRIX];
  let tmNeedsSync = false;
  let tlmCorrupted = false;

  const syncTmForSurvivingText = () => {
    if (tmNeedsSync) {
      out.push(`${textMatrix.map(fmtNum).join(' ')} Tm`);
      tmNeedsSync = false;
      tlmCorrupted = true;
    }
  };

  const emitLineMatrixMove = (opName: string, rawArgs: string[], nextLeading?: number) => {
    if (tlmCorrupted) {
      if (nextLeading !== undefined) {
        out.push(`${fmtNum(nextLeading)} TL`);
      }
      out.push(`${textLineMatrix.map(fmtNum).join(' ')} Tm`);
      tlmCorrupted = false;
      tmNeedsSync = false;
    } else {
      emitRawOp(opName, rawArgs);
      tmNeedsSync = false;
    }
  };

  // Track pending path tokens & bounding box until painting or 'n'
  let pathTokens: string[] = [];
  let pathPoints: Array<{ x: number; y: number }> = [];
  let pendingClip = false;

  const usedXObjects = new Set<string>();
  const partialImages: PartialImageOverlap[] = [];
  let removedTextOps = 0;
  let removedVectorOps = 0;
  let removedImageOps = 0;
  let removedInlineImages = 0;

  let operands: PdfToken[] = [];

  const flushOperands = () => {
    const raws = operands.map((o) => o.raw);
    operands = [];
    return raws;
  };

  const emitRawOp = (op: string, args: string[]) => {
    if (args.length > 0) {
      out.push(`${args.join(' ')} ${op}`);
    } else {
      out.push(op);
    }
  };

  const resetPath = () => {
    pathTokens = [];
    pathPoints = [];
    pendingClip = false;
  };

  const extendPathPoint = (x: number, y: number) => {
    pathPoints.push(transformPoint(x, y, state.ctm));
  };

  const getPathBBox = (): PdfRect | null => {
    if (pathPoints.length === 0) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of pathPoints) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    return { x0, y0, x1, y1 };
  };

  const emitTextSegment = (
    bytes: Uint8Array,
    metrics: FontMetrics | undefined,
  ) => {
    const units = splitBytesIntoGlyphUnits(
      bytes,
      metrics,
      state.fontSize,
      state.charSpace,
      state.wordSpace,
      state.horizScale,
    );
    if (units.length === 0) return;

    const totalAdv = units[units.length - 1].endOffset;
    const redactedFlags = units.map((u) => {
      const box = glyphBBoxInPage(
        u.startOffset,
        u.endOffset,
        state.fontSize,
        state.textRise,
        textMatrix,
        state.ctm,
      );
      return shouldRedactGlyph(box, redactRects);
    });

    const allKept = redactedFlags.every((f) => !f);
    const allRemoved = redactedFlags.every((f) => f);

    if (allKept) {
      syncTmForSurvivingText();
      out.push(`${encodePdfBytes(bytes)} Tj`);
      textMatrix = multiplyMatrix([1, 0, 0, 1, totalAdv, 0], textMatrix);
      return;
    }

    if (allRemoved) {
      removedTextOps += 1;
      textMatrix = multiplyMatrix([1, 0, 0, 1, totalAdv, 0], textMatrix);
      // Defer Tm sync until the next surviving text draw so Tlm is never unnecessarily corrupted
      tmNeedsSync = true;
      return;
    }

    // Partial line hit: keep only surviving glyph byte runs and advance past deleted bytes
    removedTextOps += 1;
    let i = 0;
    while (i < units.length) {
      if (redactedFlags[i]) {
        i++;
        continue;
      }
      const startAdv = units[i].startOffset;
      const runChunks: Uint8Array[] = [];
      while (i < units.length && !redactedFlags[i]) {
        runChunks.push(units[i].bytes);
        i++;
      }
      const runTm = multiplyMatrix([1, 0, 0, 1, startAdv, 0], textMatrix);
      out.push(`${runTm.map(fmtNum).join(' ')} Tm`);
      tlmCorrupted = true;
      tmNeedsSync = false;
      out.push(`${encodePdfBytes(joinBytes(runChunks))} Tj`);
    }
    textMatrix = multiplyMatrix([1, 0, 0, 1, totalAdv, 0], textMatrix);
    tmNeedsSync = true;
  };

  for (const tok of tokens) {
    if (tok.kind === 'inline-image') {
      const unitBox = transformRect({ x0: 0, y0: 0, x1: 1, y1: 1 }, state.ctm);
      const frac = overlapFraction(unitBox, redactRects);
      if (frac >= 0.25) {
        removedInlineImages += 1;
      } else {
        out.push(tok.raw);
      }
      operands = [];
      continue;
    }

    if (tok.kind !== 'op') {
      operands.push(tok);
      continue;
    }

    const op = tok.value;

    // 1. Path construction operators — buffer until painting/clip operator
    if (op === 'm' || op === 'l') {
      const x = operands[0]?.kind === 'number' ? operands[0].value : 0;
      const y = operands[1]?.kind === 'number' ? operands[1].value : 0;
      extendPathPoint(x, y);
      pathTokens.push(`${flushOperands().join(' ')} ${op}`);
      continue;
    }
    if (op === 'c') {
      for (let k = 0; k < 6; k += 2) {
        const ox = operands[k];
        const oy = operands[k + 1];
        const x = ox?.kind === 'number' ? ox.value : 0;
        const y = oy?.kind === 'number' ? oy.value : 0;
        extendPathPoint(x, y);
      }
      pathTokens.push(`${flushOperands().join(' ')} ${op}`);
      continue;
    }
    if (op === 'v' || op === 'y') {
      for (let k = 0; k < 4; k += 2) {
        const ox = operands[k];
        const oy = operands[k + 1];
        const x = ox?.kind === 'number' ? ox.value : 0;
        const y = oy?.kind === 'number' ? oy.value : 0;
        extendPathPoint(x, y);
      }
      pathTokens.push(`${flushOperands().join(' ')} ${op}`);
      continue;
    }
    if (op === 're') {
      const x = operands[0]?.kind === 'number' ? operands[0].value : 0;
      const y = operands[1]?.kind === 'number' ? operands[1].value : 0;
      const w = operands[2]?.kind === 'number' ? operands[2].value : 0;
      const h = operands[3]?.kind === 'number' ? operands[3].value : 0;
      extendPathPoint(x, y);
      extendPathPoint(x + w, y);
      extendPathPoint(x + w, y + h);
      extendPathPoint(x, y + h);
      pathTokens.push(`${flushOperands().join(' ')} ${op}`);
      continue;
    }
    if (op === 'h') {
      pathTokens.push('h');
      operands = [];
      continue;
    }
    if (op === 'W' || op === 'W*') {
      pendingClip = true;
      pathTokens.push(op);
      operands = [];
      continue;
    }

    // 2. Path painting / ending operators
    if (op === 'n' || op === 'S' || op === 's' || op === 'f' || op === 'F' || op === 'f*' || op === 'B' || op === 'B*' || op === 'b' || op === 'b*') {
      const bbox = getPathBBox();
      const args = flushOperands();
      if (op === 'n' || pendingClip || !bbox) {
        out.push(...pathTokens);
        emitRawOp(op, args);
      } else {
        const pArea = rectArea(bbox);
        const isPageBg = pageArea > 0 && pArea >= pageArea * 0.85;
        const frac = overlapFraction(bbox, redactRects);
        if (!isPageBg && frac >= 0.45) {
          // Completely or predominantly inside redaction rect — drop path entirely
          removedVectorOps += 1;
        } else {
          out.push(...pathTokens);
          emitRawOp(op, args);
        }
      }
      resetPath();
      continue;
    }

    // If any non-path operator appears while pathTokens are buffered, flush them defensively
    if (pathTokens.length > 0) {
      out.push(...pathTokens);
      resetPath();
    }

    // 3. Graphics state stack & transforms
    if (op === 'q') {
      stateStack.push(cloneState(state));
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Q') {
      if (stateStack.length > 0) state = stateStack.pop()!;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'cm') {
      if (operands.length >= 6) {
        const m: PdfMatrix = [
          operands[0].kind === 'number' ? operands[0].value : 1,
          operands[1].kind === 'number' ? operands[1].value : 0,
          operands[2].kind === 'number' ? operands[2].value : 0,
          operands[3].kind === 'number' ? operands[3].value : 1,
          operands[4].kind === 'number' ? operands[4].value : 0,
          operands[5].kind === 'number' ? operands[5].value : 0,
        ];
        state.ctm = multiplyMatrix(m, state.ctm);
      }
      emitRawOp(op, flushOperands());
      continue;
    }

    // 4. Text object & text state operators
    if (op === 'BT') {
      textMatrix = [...IDENTITY_MATRIX];
      textLineMatrix = [...IDENTITY_MATRIX];
      tmNeedsSync = false;
      tlmCorrupted = false;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'ET') {
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Tf') {
      if (operands.length >= 2) {
        if (operands[0].kind === 'name') state.fontName = operands[0].value;
        if (operands[1].kind === 'number') state.fontSize = Math.abs(operands[1].value) || 10;
      }
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Tc') {
      if (operands[0]?.kind === 'number') state.charSpace = operands[0].value;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Tw') {
      if (operands[0]?.kind === 'number') state.wordSpace = operands[0].value;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Tz') {
      if (operands[0]?.kind === 'number') state.horizScale = operands[0].value;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'TL') {
      if (operands[0]?.kind === 'number') state.leading = operands[0].value;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Ts') {
      if (operands[0]?.kind === 'number') state.textRise = operands[0].value;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Tm') {
      if (operands.length >= 6) {
        const m: PdfMatrix = [
          operands[0].kind === 'number' ? operands[0].value : 1,
          operands[1].kind === 'number' ? operands[1].value : 0,
          operands[2].kind === 'number' ? operands[2].value : 0,
          operands[3].kind === 'number' ? operands[3].value : 1,
          operands[4].kind === 'number' ? operands[4].value : 0,
          operands[5].kind === 'number' ? operands[5].value : 0,
        ];
        textMatrix = m;
        textLineMatrix = [...m];
      }
      tmNeedsSync = false;
      tlmCorrupted = false;
      emitRawOp(op, flushOperands());
      continue;
    }
    if (op === 'Td') {
      const tx = operands[0]?.kind === 'number' ? operands[0].value : 0;
      const ty = operands[1]?.kind === 'number' ? operands[1].value : 0;
      textLineMatrix = multiplyMatrix([1, 0, 0, 1, tx, ty], textLineMatrix);
      textMatrix = [...textLineMatrix];
      emitLineMatrixMove(op, flushOperands());
      continue;
    }
    if (op === 'TD') {
      const tx = operands[0]?.kind === 'number' ? operands[0].value : 0;
      const ty = operands[1]?.kind === 'number' ? operands[1].value : 0;
      state.leading = -ty;
      textLineMatrix = multiplyMatrix([1, 0, 0, 1, tx, ty], textLineMatrix);
      textMatrix = [...textLineMatrix];
      emitLineMatrixMove(op, flushOperands(), state.leading);
      continue;
    }
    if (op === 'T*') {
      textLineMatrix = multiplyMatrix([1, 0, 0, 1, 0, -state.leading], textLineMatrix);
      textMatrix = [...textLineMatrix];
      emitLineMatrixMove(op, flushOperands());
      continue;
    }

    // 5. Text showing operators — permanent character-level redaction
    if (op === 'Tj') {
      const arg = operands[0];
      operands = [];
      if (arg && (arg.kind === 'string' || arg.kind === 'hex')) {
        const metrics = fontMetricsMap.get(state.fontName);
        emitTextSegment(arg.bytes, metrics);
      }
      continue;
    }
    if (op === "'") {
      const arg = operands[0];
      operands = [];
      textLineMatrix = multiplyMatrix([1, 0, 0, 1, 0, -state.leading], textLineMatrix);
      textMatrix = [...textLineMatrix];
      emitLineMatrixMove('T*', []);
      if (arg && (arg.kind === 'string' || arg.kind === 'hex')) {
        const metrics = fontMetricsMap.get(state.fontName);
        emitTextSegment(arg.bytes, metrics);
      }
      continue;
    }
    if (op === '"') {
      const aw = operands[0]?.kind === 'number' ? operands[0].value : state.wordSpace;
      const ac = operands[1]?.kind === 'number' ? operands[1].value : state.charSpace;
      const arg = operands[2];
      operands = [];
      state.wordSpace = aw;
      state.charSpace = ac;
      out.push(`${fmtNum(aw)} Tw ${fmtNum(ac)} Tc`);
      textLineMatrix = multiplyMatrix([1, 0, 0, 1, 0, -state.leading], textLineMatrix);
      textMatrix = [...textLineMatrix];
      emitLineMatrixMove('T*', []);
      if (arg && (arg.kind === 'string' || arg.kind === 'hex')) {
        const metrics = fontMetricsMap.get(state.fontName);
        emitTextSegment(arg.bytes, metrics);
      }
      continue;
    }
    if (op === 'TJ') {
      const arr = operands[0];
      operands = [];
      if (arr && arr.kind === 'array') {
        const metrics = fontMetricsMap.get(state.fontName);
        for (const item of arr.items) {
          if (item.kind === 'number') {
            const dx = (-item.value / 1000) * state.fontSize * (state.horizScale / 100);
            textMatrix = multiplyMatrix([1, 0, 0, 1, dx, 0], textMatrix);
            tmNeedsSync = true;
          } else if (item.kind === 'string' || item.kind === 'hex') {
            emitTextSegment(item.bytes, metrics);
          }
        }
      }
      continue;
    }

    // 6. XObject invocation (`Do`)
    if (op === 'Do') {
      const nameTok = operands[0];
      const args = flushOperands();
      if (nameTok?.kind === 'name') {
        const xoName = nameTok.value;
        const subtype = xObjectSubtypes.get(xoName);
        if (subtype === '/Image') {
          const bbox = transformRect({ x0: 0, y0: 0, x1: 1, y1: 1 }, state.ctm);
          if (isRectFullyCoveredByAny(bbox, redactRects)) {
            removedImageOps += 1;
            continue;
          }
          const overlaps = redactRects.filter((r) => rectsIntersect(bbox, r));
          if (overlaps.length > 0) {
            const bw = bbox.x1 - bbox.x0;
            const bh = bbox.y1 - bbox.y0;
            if (bw > 0 && bh > 0) {
              const localNormalizedRects = overlaps.map((r) => {
                const lx0 = Math.max(0, Math.min(1, (r.x0 - bbox.x0) / bw));
                const lx1 = Math.max(0, Math.min(1, (r.x1 - bbox.x0) / bw));
                const ly0 = Math.max(0, Math.min(1, (bbox.y1 - r.y1) / bh));
                const ly1 = Math.max(0, Math.min(1, (bbox.y1 - r.y0) / bh));
                return { x: lx0, y: ly0, width: lx1 - lx0, height: ly1 - ly0 };
              });
              partialImages.push({
                xObjectName: xoName,
                ctm: [...state.ctm],
                bbox,
                localNormalizedRects,
              });
            }
          }
        }
        usedXObjects.add(xoName);
      }
      emitRawOp(op, args);
      continue;
    }

    // All other operators pass through unchanged
    emitRawOp(op, flushOperands());
  }

  if (pathTokens.length > 0) {
    out.push(...pathTokens);
  }

  const encoded = new TextEncoder().encode(out.join('\n'));
  return {
    stream: encoded,
    removedTextOps,
    removedVectorOps,
    removedImageOps,
    removedInlineImages,
    usedXObjects,
    partialImages,
  };
}

// ---------------------------------------------------------------------------
// High-Level Page Redaction (Handles Streams, Form XObjects, Images, Annots)
// ---------------------------------------------------------------------------

function decodePdfStreamBytes(stream: PDFStream): Uint8Array {
  if (stream instanceof PDFContentStream) {
    return stream.getUnencodedContents();
  }
  if (stream instanceof PDFRawStream) {
    return decodePDFRawStream(stream).decode();
  }
  return stream.getContents();
}

function readPageContentBytes(doc: PDFDocument, pageNode: PDFDict): Uint8Array {
  const contents = pageNode.lookup(PDFName.of('Contents'));
  if (!contents) return new Uint8Array(0);
  if (contents instanceof PDFStream) {
    return decodePdfStreamBytes(contents);
  }
  if (contents instanceof PDFArray) {
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < contents.size(); i++) {
      const item = doc.context.lookup(contents.get(i));
      if (item instanceof PDFStream) {
        chunks.push(decodePdfStreamBytes(item));
        chunks.push(new Uint8Array([0x0a]));
      }
    }
    return joinBytes(chunks);
  }
  return new Uint8Array(0);
}

function getXObjectSubtypeMap(resources: PDFDict | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!resources) return map;
  const xobjs = resources.lookup(PDFName.of('XObject'));
  if (!(xobjs instanceof PDFDict)) return map;
  for (const key of xobjs.keys()) {
    const obj = xobjs.lookup(key);
    if (obj instanceof PDFStream) {
      const sub = obj.dict.get(PDFName.of('Subtype'))?.toString() || '';
      map.set(key.toString().replace(/^\//, ''), sub);
    }
  }
  return map;
}

function removeOverlappingAnnotations(pageNode: PDFDict, redactRects: PdfRect[]): number {
  const annots = pageNode.lookup(PDFName.of('Annots'));
  if (!(annots instanceof PDFArray)) return 0;
  let removed = 0;
  const keep: ReturnType<PDFArray['get']>[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const ref = annots.get(i);
    const annotDict = pageNode.context.lookup(ref);
    if (annotDict instanceof PDFDict) {
      const rectArr = annotDict.lookup(PDFName.of('Rect'));
      if (rectArr instanceof PDFArray && rectArr.size() >= 4) {
        const vals = [0, 1, 2, 3].map((idx) => {
          const n = rectArr.lookup(idx);
          return n instanceof PDFNumber ? n.asNumber() : 0;
        });
        const aRect: PdfRect = {
          x0: Math.min(vals[0], vals[2]),
          y0: Math.min(vals[1], vals[3]),
          x1: Math.max(vals[0], vals[2]),
          y1: Math.max(vals[1], vals[3]),
        };
        if (overlapFraction(aRect, redactRects) >= 0.35) {
          removed += 1;
          continue;
        }
      }
    }
    keep.push(ref);
  }
  if (removed > 0) {
    if (keep.length === 0) {
      pageNode.delete(PDFName.of('Annots'));
    } else {
      const next = pageNode.context.obj(keep);
      pageNode.set(PDFName.of('Annots'), next);
    }
  }
  return removed;
}

/**
 * Permanently redacts all text, vector lines/shapes, overlapping annotations, Form XObjects,
 * and Image XObjects inside `eraseRegions` on the given pdf-lib page — without drawing
 * cover-up white rectangles over hidden content.
 */
export async function redactPdfPage(
  outPdf: PDFDocument,
  page: ReturnType<PDFDocument['getPage']>,
  eraseRegions: EraseRegion[] | undefined,
  sourcePdfPage: number,
  includeAuto: boolean,
  options?: RedactPageOptions,
): Promise<RedactPageSummary> {
  const summary: RedactPageSummary = {
    removedTextOps: 0,
    removedVectorOps: 0,
    removedImageOps: 0,
    removedAnnotations: 0,
    sanitizedImages: 0,
    prunedXObjects: 0,
  };

  if (!eraseRegions || eraseRegions.length === 0) return summary;
  const active = eraseRegions.filter(
    (r) => r.pdfPage === sourcePdfPage && (includeAuto || r.source === 'manual'),
  );
  if (active.length === 0) return summary;

  const box = page.getCropBox();
  const redactRects = eraseRegionsToPdfRects(active, box);
  if (redactRects.length === 0) return summary;

  const pageArea = Math.max(1, box.width * box.height);
  const resources = page.node.Resources();
  const fontMetricsMap = getPageFontMetricsMap(outPdf, resources);
  const xObjectSubtypes = getXObjectSubtypeMap(resources);

  // 1. Redact main page content stream
  const contentBytes = readPageContentBytes(outPdf, page.node);
  const result = redactContentStream(
    contentBytes,
    redactRects,
    fontMetricsMap,
    pageArea,
    xObjectSubtypes,
  );
  summary.removedTextOps += result.removedTextOps;
  summary.removedVectorOps += result.removedVectorOps;
  summary.removedImageOps += result.removedImageOps + result.removedInlineImages;

  const newContentStream = outPdf.context.flateStream(result.stream);
  const newContentRef = outPdf.context.register(newContentStream);
  page.node.set(PDFName.of('Contents'), newContentRef);

  // 2. Sanitize partially overlapping Image XObjects (destroy erased pixels permanently)
  const xObjsDict = resources?.lookup(PDFName.of('XObject'));
  if (xObjsDict instanceof PDFDict) {
    if (options?.sanitizePartialImage && result.partialImages.length > 0) {
      // Group partial overlaps by XObject name so each image is sanitized once
      const grouped = new Map<string, Array<{ x: number; y: number; width: number; height: number }>>();
      for (const p of result.partialImages) {
        const list = grouped.get(p.xObjectName) || [];
        list.push(...p.localNormalizedRects);
        grouped.set(p.xObjectName, list);
      }
      for (const [name, localRects] of grouped.entries()) {
        const xoKey = PDFName.of(name);
        const xoObj = xObjsDict.lookup(xoKey);
        if (!(xoObj instanceof PDFStream)) continue;
        try {
          const replacement = await options.sanitizePartialImage({
            xObjectStream: xoObj,
            xObjectName: name,
            localRects,
          });
          if (replacement) {
            const embedded =
              replacement.format === 'jpg'
                ? await outPdf.embedJpg(replacement.bytes)
                : await outPdf.embedPng(replacement.bytes);
            xObjsDict.set(xoKey, embedded.ref);
            summary.sanitizedImages += 1;
          }
        } catch {
          // If an exotic image filter cannot be decoded in canvas, leave safely untouched
        }
      }
    }

    // 3. Recursively redact any Form XObjects invoked on this page
    const allKeys = xObjsDict.keys();
    for (const key of allKeys) {
      const xoName = key.toString().replace(/^\//, '');
      if (!result.usedXObjects.has(xoName)) {
        // Unreferenced after redaction — prune so erased image/form bytes aren't kept in file
        xObjsDict.delete(key);
        summary.prunedXObjects += 1;
        continue;
      }
      const xoObj = xObjsDict.lookup(key);
      if (xoObj instanceof PDFRawStream && xoObj.dict.get(PDFName.of('Subtype'))?.toString() === '/Form') {
        try {
          const decoded = decodePDFRawStream(xoObj).decode();
          const formRes = xoObj.dict.lookup(PDFName.of('Resources'));
          const formFonts = getPageFontMetricsMap(
            outPdf,
            formRes instanceof PDFDict ? formRes : resources,
          );
          const formXObjTypes = getXObjectSubtypeMap(formRes instanceof PDFDict ? formRes : undefined);
          const formRedacted = redactContentStream(
            decoded,
            redactRects,
            formFonts,
            pageArea,
            formXObjTypes,
          );
          const newFormDict = xoObj.dict.clone(outPdf.context);
          newFormDict.delete(PDFName.of('Filter'));
          newFormDict.delete(PDFName.of('DecodeParms'));
          const nextFormStream = outPdf.context.flateStream(formRedacted.stream);
          for (const fk of newFormDict.keys()) {
            const fkStr = fk.toString();
            if (fkStr !== '/Length' && fkStr !== '/Filter' && fkStr !== '/DecodeParms') {
              nextFormStream.dict.set(fk, newFormDict.get(fk)!);
            }
          }
          xObjsDict.set(key, outPdf.context.register(nextFormStream));
          summary.removedTextOps += formRedacted.removedTextOps;
          summary.removedVectorOps += formRedacted.removedVectorOps;
          summary.removedImageOps += formRedacted.removedImageOps + formRedacted.removedInlineImages;
        } catch {
          // Skip unparseable Form XObjects safely
        }
      }
    }
  }

  // 4. Remove annotations (hyperlinks, comments) overlapping erased regions
  summary.removedAnnotations = removeOverlappingAnnotations(page.node, redactRects);

  // 5. Clear stale StructParents pointer if text operators were removed
  if (summary.removedTextOps > 0 || summary.removedImageOps > 0) {
    page.node.delete(PDFName.of('StructParents'));
  }

  return summary;
}

// Re-export helpers for direct unit testing
export { PDFString, PDFHexString, PDFRef };
