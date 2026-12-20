import type {
  ArticleRecord,
  ContinuationLink,
  CoverageAudit,
  EraseRegion,
  JournalMetadata,
  PageTextDigest,
} from './types';

/**
 * Normalizes common Founder Typesetting (方正书版) PUA/legacy character substitutions
 * frequently encountered in Chinese academic journal PDFs (CNKI / Wanfang).
 */
export function normalizeFounderText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\u6e0a/g, '(') // 渊 -> (
    .replace(/\u51a4/g, ')') // 冤 -> )
    .replace(/\u63d6/g, '【') // 揖 -> 【
    .replace(/\u94f1/g, '】') // 铱 -> 】
    .replace(/\u66f0/g, '；') // 曰 -> ;
    .replace(/\u57df/g, 'Ⅱ') // 域 -> Ⅱ
    .replace(/\u9884\s*(?=\d+\.\d{2})/g, '¥') // 预 -> ¥ only before monetary prices like ¥25.00
    .replace(/\u3000/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Collapses artificial PDF glyph gaps strictly between CJK characters/punctuation
 * while preserving normal ASCII spacing around English terms, numbers, and symbols.
 */
export function compactCjkSpaces(input: string): string {
  if (!input) return '';
  let out = input.replace(/[ \t]+/g, ' ').trim();
  const cjkGap = /([\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef（）【】《》“”‘’、，。；：！？])\s+([\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef（）【】《》“”‘’、，。；：！？])/g;
  // Run twice to catch overlapping single-char spans (e.g. "河 南 科 技")
  out = out.replace(cjkGap, '$1$2').replace(cjkGap, '$1$2');
  return out
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/（\s+/g, '（')
    .replace(/\s+）/g, '）')
    .replace(/\s*,\s*/g, ', ')
    .trim();
}

/**
 * Safer Founder normalization specifically for parsing numeric/structural patterns
 * without altering Chinese words like 学院 or 研究院.
 */
export function normalizeStructuralText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\u6e0a/g, '(')
    .replace(/\u51a4/g, ')')
    .replace(/\u63d6/g, '【')
    .replace(/\u94f1/g, '】')
    .replace(/\u66f0/g, '；')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts Chinese Article ID (文章编号), e.g. 2096-9473(2025)04-0001-07
 * and parses start printed page + expected main-body page count.
 */
export function parseArticleCode(text: string): {
  articleCode: string;
  startPage: number | null;
  pageCount: number | null;
} {
  const normalized = normalizeStructuralText(text);
  const match = normalized.match(
    /(\d{4}\s*[-–—]\s*\d{4}\s*\(\s*\d{4}\s*\)\s*\d{2}\s*[-–—]\s*(\d{4})\s*[-–—]\s*(\d{2}))/,
  );
  if (!match) {
    return { articleCode: '', startPage: null, pageCount: null };
  }
  const cleanCode = match[1].replace(/\s+/g, '').replace(/[–—]/g, '-');
  const startPage = Number.parseInt(match[2], 10);
  const pageCount = Number.parseInt(match[3], 10);
  return {
    articleCode: cleanCode,
    startPage: Number.isFinite(startPage) ? startPage : null,
    pageCount: Number.isFinite(pageCount) && pageCount > 0 ? pageCount : null,
  };
}

/**
 * Extracts DOI identifier if present on a page.
 */
export function extractDoi(text: string): string {
  const normalized = normalizeStructuralText(text);
  const match = normalized.match(/doi\s*[:：]?\s*(10\.\d{4,9}\/[^\s,;，；)]+)/i);
  return match ? match[1].replace(/[.,;]+$/, '') : '';
}

/**
 * Detects Chinese journal continuation markers:
 * - Forward: （下转第 63 页） / 下转63页
 * - Backward: （上接第 51 页） / 上接51页
 */
export function detectPageContinuations(text: string): {
  forwardTo: number | null;
  backwardFrom: number | null;
  forwardRaw: string;
  backwardRaw: string;
} {
  const normalized = normalizeStructuralText(text);
  const compact = normalized.replace(/\s+/g, '');

  const fwdMatch = compact.match(/\(?(下转第?(\d{1,4})页)\)?/);
  const bwdMatch = compact.match(/\(?(上接第?(\d{1,4})页)\)?/);

  return {
    forwardTo: fwdMatch ? Number.parseInt(fwdMatch[2], 10) : null,
    backwardFrom: bwdMatch ? Number.parseInt(bwdMatch[2], 10) : null,
    forwardRaw: fwdMatch ? `（${fwdMatch[1]}）` : '',
    backwardRaw: bwdMatch ? `（${bwdMatch[1]}）` : '',
  };
}

/**
 * Extracts the printed journal page number typically located at the end/footer
 * of a page text dump.
 */
export function detectPrintedPageNumber(
  text: string,
  pdfPage: number,
  totalPdfPages: number,
): number | null {
  const normalized = normalizeStructuralText(text);
  if (!normalized) return null;

  // Prefer the page number directly from 文章编号 when it is an article start page
  const code = parseArticleCode(normalized);
  if (code.startPage !== null && code.startPage <= totalPdfPages) {
    return code.startPage;
  }

  // Look at trailing standalone number at the footer (e.g. "... 第 4 期 51")
  const tail = normalized.slice(-120);
  const endMatch = tail.match(/(?:^|\s|第\s*\d+\s*期\s*|Aug\.\s*\d{4}\s*|月\s*)(\d{1,4})\s*$/);
  if (endMatch) {
    const candidate = Number.parseInt(endMatch[1], 10);
    if (candidate >= 1 && candidate <= totalPdfPages && candidate !== 2025 && candidate !== 2024 && candidate !== 2026) {
      // Avoid picking up a year or page count from CN line
      if (Math.abs(candidate - pdfPage) <= Math.min(35, Math.ceil(totalPdfPages * 0.4))) {
        return candidate;
      }
    }
  }

  // Also check leading standalone number on even pages (e.g. "2 2025 年 ...")
  const head = normalized.slice(0, 60);
  const headMatch = head.match(/^(\d{1,4})(?:\s|$)/);
  if (headMatch) {
    const candidate = Number.parseInt(headMatch[1], 10);
    if (
      candidate >= 1 &&
      candidate <= totalPdfPages &&
      Math.abs(candidate - pdfPage) <= Math.min(35, Math.ceil(totalPdfPages * 0.4))
    ) {
      return candidate;
    }
  }

  return null;
}

/**
 * Extracts 【期刊基本参数】 (Chinese Journal Basic Metadata Line) if present on TOC page.
 * Format: CN 41-1417/N * 1973 * b * A4 * 100 * zh * P * ¥25.00 * 500 * 12 * 2025-04
 */
export function parseJournalBasicParams(text: string): {
  cn: string;
  expectedPrintedPages: number | null;
  expectedArticleCount: number | null;
} {
  const normalized = normalizeStructuralText(text);
  const cnMatch = normalized.match(/CN\s*(\d{2}\s*[-–—]\s*\d{4}\s*\/\s*[A-Z])/i);
  const cn = cnMatch ? cnMatch[1].replace(/\s+/g, '').replace(/[–—]/g, '-') : '';

  // Match the CN line pattern ending with <totalPages> zh P <price> <circulation> <articleCount> <YYYY-MM>
  const statsMatch = normalized.match(
    /A4\s*\*?\s*(\d{2,4})\s*\*?\s*zh\s*\*?\s*P\s*.*?\s+(\d{1,3})\s*\*?\s*\d{4}\s*[-–—]\s*\d{2}/i,
  );
  if (statsMatch) {
    return {
      cn,
      expectedPrintedPages: Number.parseInt(statsMatch[1], 10),
      expectedArticleCount: Number.parseInt(statsMatch[2], 10),
    };
  }
  return { cn, expectedPrintedPages: null, expectedArticleCount: null };
}

/**
 * Analyzes a single page's extracted text into a compact digest.
 */
export function analyzePageDigest(
  pdfPage: number,
  rawText: string,
  totalPdfPages: number,
): PageTextDigest {
  const normalizedText = normalizeStructuralText(rawText);
  const compact = normalizedText.replace(/\s+/g, '');

  const doi = extractDoi(normalizedText);
  const code = parseArticleCode(normalizedText);
  const hasBodySignals =
    Boolean(code.articleCode) ||
    Boolean(doi) ||
    /摘要\s*[:：]|参考文献|References|收稿日期/i.test(compact);

  const isFrontZone = pdfPage <= Math.min(14, Math.max(8, Math.ceil(totalPdfPages * 0.15)));
  const hasChineseTocHeader =
    isFrontZone && !hasBodySignals && /目\s*次|目\s*录/.test(normalizedText) && compact.length > 60;
  const hasEnglishTocHeader =
    isFrontZone &&
    !hasBodySignals &&
    (/\bCONTENTS\b/.test(normalizedText) || /\bC\s+O\s+N\s+T\s+E\s+N\s+T\s+S\b/.test(normalizedText)) &&
    compact.length > 80;

  const pageParenCount = (normalizedText.match(/\(\s*\d{1,3}\s*\)/g) || []).length;
  const isTocCandidate =
    isFrontZone &&
    (hasChineseTocHeader || hasEnglishTocHeader || (!hasBodySignals && pageParenCount >= 5));

  const hasArticleStartSignals =
    Boolean(code.articleCode) ||
    Boolean(doi) ||
    (/摘要\s*[:：]/.test(compact) && /关键词\s*[:：]/.test(compact)) ||
    (/中图分类号/.test(compact) && /文献标志码/.test(compact));

  const cont = detectPageContinuations(normalizedText);
  const detectedPrintedPage = detectPrintedPageNumber(normalizedText, pdfPage, totalPdfPages);

  return {
    pdfPage,
    text: rawText,
    normalizedText,
    detectedPrintedPage,
    isTocCandidate,
    hasArticleStartSignals,
    doi,
    articleCode: code.articleCode,
    forwardContinuationTo: cont.forwardTo,
    backwardContinuationFrom: cont.backwardFrom,
    hasChineseTocHeader,
    hasEnglishTocHeader,
  };
}

/**
 * Computes consensus page offset (pdfPage = printedPage + pageOffset)
 * from article-start pages and footer page numbers.
 */
export function inferPageOffset(digests: PageTextDigest[]): number {
  const votes = new Map<number, number>();

  for (const d of digests) {
    // High-confidence vote from 文章编号 start page
    if (d.articleCode) {
      const code = parseArticleCode(d.articleCode);
      if (code.startPage !== null && code.startPage >= 1) {
        const offset = d.pdfPage - code.startPage;
        if (offset >= 0 && offset <= 40) {
          votes.set(offset, (votes.get(offset) || 0) + 5);
        }
      }
    }
    // Standard vote from detected printed page footer
    if (d.detectedPrintedPage !== null) {
      const offset = d.pdfPage - d.detectedPrintedPage;
      if (offset >= 0 && offset <= 40) {
        votes.set(offset, (votes.get(offset) || 0) + 1);
      }
    }
  }

  let bestOffset = 0;
  let bestScore = -1;
  for (const [offset, score] of votes.entries()) {
    if (score > bestScore) {
      bestScore = score;
      bestOffset = offset;
    }
  }
  return bestScore > 0 ? bestOffset : 0;
}

/**
 * Builds deduplicated continuation links across the entire journal using pageOffset.
 */
export function extractContinuationLinks(
  digests: PageTextDigest[],
  pageOffset: number,
): ContinuationLink[] {
  const links: ContinuationLink[] = [];
  const seen = new Set<string>();

  for (const d of digests) {
    const printedHere = d.pdfPage - pageOffset;
    if (printedHere < 1) continue;

    if (d.forwardContinuationTo !== null) {
      const key = `${printedHere}->${d.forwardContinuationTo}`;
      if (!seen.has(key)) {
        seen.add(key);
        links.push({
          fromPrintedPage: printedHere,
          toPrintedPage: d.forwardContinuationTo,
          rawText: `（下转第 ${d.forwardContinuationTo} 页）`,
          direction: 'forward',
        });
      }
    }
    if (d.backwardContinuationFrom !== null) {
      const key = `${d.backwardContinuationFrom}->${printedHere}`;
      if (!seen.has(key)) {
        seen.add(key);
        links.push({
          fromPrintedPage: d.backwardContinuationFrom,
          toPrintedPage: printedHere,
          rawText: `（上接第 ${d.backwardContinuationFrom} 页）`,
          direction: 'backward',
        });
      }
    }
  }

  return links.sort((a, b) => a.fromPrintedPage - b.fromPrintedPage);
}

/**
 * Reconciles raw article records (e.g. from Gemini TOC extraction or local scan)
 * by filling missing printedEnd values, enriching DOIs/article codes from digests,
 * and attaching continuation pages (下转 / 上接).
 */
export function reconcileArticles(
  rawArticles: Array<{
    index: number;
    titleZh: string;
    titleEn?: string;
    authorsZh?: string[];
    authorsEn?: string[];
    printedStart: number;
    printedEnd?: number | null;
    continuationPrintedPages?: number[];
    doi?: string;
    articleCode?: string;
    section?: string;
    note?: string;
  }>,
  digests: PageTextDigest[],
  pageOffset: number,
  totalPdfPages: number,
  continuations: ContinuationLink[],
): ArticleRecord[] {
  const maxPrinted = Math.max(1, totalPdfPages - pageOffset);

  // Determine the last content page by excluding trailing back-cover-like pages
  const lastContentPdfPage = findLastContentPdfPage(digests, pageOffset, totalPdfPages);
  const lastContentPrinted = Math.max(1, lastContentPdfPage - pageOffset);

  const sorted = [...rawArticles]
    .filter((a) => Number.isFinite(a.printedStart) && a.printedStart >= 1)
    .sort((a, b) => a.printedStart - b.printedStart);

  const records: ArticleRecord[] = sorted.map((item, idx) => {
    const next = sorted[idx + 1];
    const computedEnd = next
      ? Math.max(item.printedStart, next.printedStart - 1)
      : Math.max(item.printedStart, lastContentPrinted);

    // Enrich with start-page digest metadata if missing
    const startPdfPage = item.printedStart + pageOffset;
    const startDigest = digests.find((d) => d.pdfPage === startPdfPage);
    const articleCode = item.articleCode || startDigest?.articleCode || '';
    const parsedCode = parseArticleCode(articleCode);
    const doi = item.doi || startDigest?.doi || '';

    // Never silently drop a shared page between this article and the next one:
    // if computedEnd matches expectedPageCount (or item.printedEnd falls short of next start), keep computedEnd.
    let printedEnd = computedEnd;
    const rawEnd = item.printedEnd;
    if (rawEnd && rawEnd >= item.printedStart && rawEnd <= maxPrinted) {
      const codeExpectedEnd =
        parsedCode.pageCount !== null ? item.printedStart + parsedCode.pageCount - 1 : null;
      if (rawEnd < computedEnd && codeExpectedEnd !== null && computedEnd === codeExpectedEnd) {
        printedEnd = computedEnd;
      } else if (rawEnd < computedEnd && !next) {
        printedEnd = computedEnd;
      } else if (rawEnd < computedEnd) {
        // Check whether the skipped page(s) between rawEnd and next.printedStart are continuation targets
        const skippedAreSharedContinuations = continuations.some(
          (l) => l.toPrintedPage > rawEnd && l.toPrintedPage <= computedEnd,
        );
        printedEnd = skippedAreSharedContinuations ? computedEnd : rawEnd;
      } else {
        printedEnd = rawEnd;
      }
    }

    // Collect continuation pages belonging to this article's main range
    const contSet = new Set<number>(
      (item.continuationPrintedPages || []).filter(
        (p) => Number.isFinite(p) && p >= 1 && p <= maxPrinted && (p < item.printedStart || p > printedEnd),
      ),
    );
    for (const link of continuations) {
      if (link.fromPrintedPage >= item.printedStart && link.fromPrintedPage <= printedEnd) {
        if (link.toPrintedPage >= 1 && link.toPrintedPage <= maxPrinted) {
          if (link.toPrintedPage < item.printedStart || link.toPrintedPage > printedEnd) {
            contSet.add(link.toPrintedPage);
          }
        }
      }
    }

    const continuationPrintedPages = Array.from(contSet).sort((a, b) => a - b);

    const notes: string[] = [];
    if (item.note) notes.push(item.note);
    if (continuationPrintedPages.length > 0) {
      notes.push(`Continues on p. ${continuationPrintedPages.join(', ')}`);
    }

    return {
      id: `art-${idx + 1}-${item.printedStart}`,
      index: idx + 1,
      titleZh: item.titleZh.trim(),
      titleEn: (item.titleEn || '').trim(),
      authorsZh: (item.authorsZh || []).map((s) => s.trim()).filter(Boolean),
      authorsEn: (item.authorsEn || []).map((s) => s.trim()).filter(Boolean),
      printedStart: item.printedStart,
      printedEnd,
      continuationPrintedPages,
      sharedContinuationPages: [],
      doi,
      articleCode,
      expectedPageCount: parsedCode.pageCount,
      section: (item.section || '').trim(),
      selected: true,
      note: notes.join(' · '),
    };
  });

  // Mark shared continuation pages (when article A continues onto a page inside article B's main span)
  for (const art of records) {
    const shared: number[] = [];
    for (const cp of art.continuationPrintedPages) {
      const host = records.find(
        (other) => other.id !== art.id && cp >= other.printedStart && cp <= other.printedEnd,
      );
      if (host) {
        shared.push(cp);
        if (!host.note.includes(`p. ${cp} shares tail`)) {
          host.note = [host.note, `p. ${cp} shares tail with #${art.index}`].filter(Boolean).join(' · ');
        }
      }
    }
    art.sharedContinuationPages = shared;
  }

  return records;
}

/**
 * Estimates the last PDF page belonging to article content (before back cover).
 */
export function findLastContentPdfPage(
  digests: PageTextDigest[],
  pageOffset: number,
  totalPdfPages: number,
): number {
  if (digests.length === 0) return totalPdfPages;
  for (let p = totalPdfPages; p >= Math.max(1, totalPdfPages - 5); p--) {
    const d = digests.find((x) => x.pdfPage === p);
    if (!d) continue;
    const isBackCover =
      /ISSN\s*\d{4}/i.test(d.normalizedText) &&
      (/主编|主管单位|定价|封底|印刷单位|Publisher|Editor and Publisher/i.test(d.normalizedText));
    if (isBackCover) continue;
    if (d.detectedPrintedPage !== null && d.detectedPrintedPage === p - pageOffset) {
      return p;
    }
    if (d.normalizedText.length > 250) {
      return p;
    }
  }
  return totalPdfPages;
}

/**
 * Parses a human-friendly page or range expression (e.g. "63", "65-67", "10–12, 68")
 * into a sorted, deduplicated array of 1-based page numbers clamped to [1, maxPage].
 */
export function parsePageRangeExpression(expr: string, maxPage: number): number[] {
  if (!expr || !Number.isFinite(maxPage) || maxPage < 1) return [];
  const limit = Math.floor(maxPage);
  const tokens = expr
    .replace(/[，、;；]+/g, ',')
    .split(/[,\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const out = new Set<number>();
  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d{1,5})\s*[-–—~至到]\s*(\d{1,5})$/);
    if (rangeMatch) {
      const a = Number.parseInt(rangeMatch[1], 10);
      const b = Number.parseInt(rangeMatch[2], 10);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const start = Math.max(1, Math.min(a, b));
        const end = Math.min(limit, Math.max(a, b));
        for (let p = start; p <= end; p++) {
          out.add(p);
        }
      }
      continue;
    }
    const single = Number.parseInt(token, 10);
    if (Number.isFinite(single) && single >= 1 && single <= limit && /^\d+$/.test(token)) {
      out.add(single);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

/**
 * Computes normalized [0..1] top-left whiteout mask rectangles for a shared continuation page
 * containing a `（上接第 X 页）` marker.
 * - `role === 'continuation'`: removes the OTHER article's content above the continuation marker.
 * - `role === 'host'`: removes the continuation article's block below the marker while keeping the footer page number.
 */
export function computeSharedContinuationEraseRegions(params: {
  pdfPage: number;
  markerYTop: number;
  markerX: number;
  pageWidth: number;
  pageHeight: number;
  role: 'continuation' | 'host';
}): EraseRegion[] {
  const { pdfPage, markerYTop, markerX, pageWidth, pageHeight, role } = params;
  if (pageWidth <= 0 || pageHeight <= 0 || !Number.isFinite(markerYTop)) return [];

  // Keep a small safe margin above the marker baseline so parentheses & ascenders are never clipped
  const cutY = Math.max(0.06, Math.min(0.9, (markerYTop - 16) / pageHeight));
  // Preserve bottom printed page number (typically around y = 791/842 ≈ 0.94 on A4 journals)
  const footerSafeBottom = 0.922;
  const xRatio = markerX / pageWidth;

  if (role === 'continuation') {
    if (xRatio >= 0.45) {
      // Mid-right column continuation: remove left column body + top region above marker
      return [
        {
          id: `auto-cont-${pdfPage}-top`,
          pdfPage,
          x: 0,
          y: 0,
          width: 1,
          height: Number(cutY.toFixed(4)),
          source: 'auto',
          label: `Upper article (PDF p. ${pdfPage})`,
        },
        {
          id: `auto-cont-${pdfPage}-left`,
          pdfPage,
          x: 0,
          y: Number(cutY.toFixed(4)),
          width: Number(Math.max(0.45, xRatio - 0.02).toFixed(4)),
          height: Number(Math.max(0.02, footerSafeBottom - cutY).toFixed(4)),
          source: 'auto',
          label: `Left column (PDF p. ${pdfPage})`,
        },
      ];
    }
    return [
      {
        id: `auto-cont-${pdfPage}-top`,
        pdfPage,
        x: 0,
        y: 0,
        width: 1,
        height: Number(cutY.toFixed(4)),
        source: 'auto',
        label: `Upper article (PDF p. ${pdfPage})`,
      },
    ];
  }

  // role === 'host': remove the continuation section belonging to the earlier article
  if (xRatio >= 0.45) {
    return [
      {
        id: `auto-host-${pdfPage}-right`,
        pdfPage,
        x: Number(Math.max(0.45, xRatio - 0.02).toFixed(4)),
        y: Number(cutY.toFixed(4)),
        width: Number((1 - Math.max(0.45, xRatio - 0.02)).toFixed(4)),
        height: Number(Math.max(0.02, footerSafeBottom - cutY).toFixed(4)),
        source: 'auto',
        label: `Continuation block (PDF p. ${pdfPage})`,
      },
    ];
  }

  return [
    {
      id: `auto-host-${pdfPage}-bottom`,
      pdfPage,
      x: 0,
      y: Number(cutY.toFixed(4)),
      width: 1,
      height: Number(Math.max(0.02, footerSafeBottom - cutY).toFixed(4)),
      source: 'auto',
      label: `Continuation block (PDF p. ${pdfPage})`,
    },
  ];
}

/**
 * Replaces previously auto-detected erase regions while preserving all manual user erase boxes.
 */
export function mergeAutoEraseRegions(
  existing: EraseRegion[] | undefined,
  autoDetected: EraseRegion[],
): EraseRegion[] {
  const manual = (existing || []).filter((r) => r.source === 'manual');
  return [...autoDetected, ...manual];
}

/**
 * Returns true when an entry represents captured Cover Pages or Back Pages
 * rather than a numbered journal article.
 */
export function isFrontOrBackEntry(
  article: Pick<ArticleRecord, 'entryType'>,
): boolean {
  return article.entryType === 'cover' || article.entryType === 'back';
}

/**
 * Returns the exact ordered 1-based PDF page list to extract for an article (or cover/back PDF),
 * including main range, optional continuations, user-added extra PDF pages,
 * and omitting any user-excluded PDF pages.
 */
export function buildArticlePdfPageList(
  article: Pick<
    ArticleRecord,
    | 'entryType'
    | 'explicitPdfPages'
    | 'printedStart'
    | 'printedEnd'
    | 'continuationPrintedPages'
    | 'extraPdfPages'
    | 'excludedPdfPages'
  >,
  pageOffset: number,
  totalPdfPages: number,
  includeContinuations = true,
): number[] {
  const excluded = new Set(article.excludedPdfPages || []);
  const pages: number[] = [];

  if (article.explicitPdfPages && article.explicitPdfPages.length > 0) {
    for (const ep of article.explicitPdfPages) {
      if (ep >= 1 && ep <= totalPdfPages && !pages.includes(ep) && !excluded.has(ep)) {
        pages.push(ep);
      }
    }
    if (article.extraPdfPages && article.extraPdfPages.length > 0) {
      for (const ep of article.extraPdfPages) {
        if (ep >= 1 && ep <= totalPdfPages && !pages.includes(ep) && !excluded.has(ep)) {
          pages.push(ep);
        }
      }
    }
    return pages.sort((a, b) => a - b);
  }

  const startPdf = article.printedStart + pageOffset;
  const endPdf = article.printedEnd + pageOffset;

  for (let p = startPdf; p <= endPdf; p++) {
    if (p >= 1 && p <= totalPdfPages && !excluded.has(p)) {
      pages.push(p);
    }
  }
  if (includeContinuations && article.continuationPrintedPages.length > 0) {
    for (const cp of article.continuationPrintedPages) {
      const pdfPage = cp + pageOffset;
      if (pdfPage >= 1 && pdfPage <= totalPdfPages && !pages.includes(pdfPage) && !excluded.has(pdfPage)) {
        pages.push(pdfPage);
      }
    }
  }
  if (article.extraPdfPages && article.extraPdfPages.length > 0) {
    for (const ep of article.extraPdfPages) {
      if (ep >= 1 && ep <= totalPdfPages && !pages.includes(ep) && !excluded.has(ep)) {
        pages.push(ep);
      }
    }
  }
  return pages;
}

/**
 * Automatically captures front cover pages (excluding TOC pages and article pages)
 * and back cover pages as separate chopped PDF entries, numbered sequentially with
 * the articles as A1, A2, A3, ... (keeping TOC.pdf separate and unnumbered).
 * Preserves existing user edits (selection, erase regions, added/removed pages).
 */
export function attachCoverAndBackEntries(
  items: ArticleRecord[],
  metadata: Pick<
    JournalMetadata,
    'frontMatterPdfPages' | 'backMatterPdfPages' | 'tocPdfPages' | 'pageOffset' | 'totalPdfPages'
  >,
): ArticleRecord[] {
  const existingCover = items.find((a) => a.entryType === 'cover') || null;
  const existingBack = items.find((a) => a.entryType === 'back') || null;
  const realArticles = items.filter((a) => !isFrontOrBackEntry(a));

  const tocSet = new Set(normalizeTocPages(metadata.tocPdfPages, metadata.totalPdfPages));
  const articlePdfSet = new Set<number>();
  for (const art of realArticles) {
    for (const p of buildArticlePdfPageList(art, metadata.pageOffset, metadata.totalPdfPages, true)) {
      articlePdfSet.add(p);
    }
  }

  const coverPdfPages = normalizeTocPages(
    metadata.frontMatterPdfPages.filter((p) => !tocSet.has(p) && !articlePdfSet.has(p)),
    metadata.totalPdfPages,
  );
  const backPdfPages = normalizeTocPages(
    metadata.backMatterPdfPages.filter(
      (p) => !tocSet.has(p) && !articlePdfSet.has(p) && !coverPdfPages.includes(p),
    ),
    metadata.totalPdfPages,
  );

  const combined: ArticleRecord[] = [];

  if (coverPdfPages.length > 0) {
    combined.push({
      id: existingCover?.id || 'matter-cover',
      index: 1,
      entryType: 'cover',
      explicitPdfPages: coverPdfPages,
      titleZh: existingCover?.titleZh || '封面 / 扉页 / 版权页',
      titleEn: existingCover?.titleEn || 'Cover Pages',
      authorsZh: existingCover?.authorsZh || [],
      authorsEn: existingCover?.authorsEn || [],
      printedStart: 0,
      printedEnd: 0,
      continuationPrintedPages: [],
      sharedContinuationPages: [],
      extraPdfPages: existingCover?.extraPdfPages || [],
      excludedPdfPages: existingCover?.excludedPdfPages || [],
      eraseRegions: existingCover?.eraseRegions || [],
      doi: '',
      articleCode: '',
      expectedPageCount: null,
      section: 'Front Matter',
      selected: existingCover?.selected ?? true,
      note: `Front cover pages (${formatPageRanges(coverPdfPages)})`,
    });
  }

  combined.push(...realArticles);

  if (backPdfPages.length > 0) {
    combined.push({
      id: existingBack?.id || 'matter-back',
      index: combined.length + 1,
      entryType: 'back',
      explicitPdfPages: backPdfPages,
      titleZh: existingBack?.titleZh || '封底',
      titleEn: existingBack?.titleEn || 'Back Pages',
      authorsZh: existingBack?.authorsZh || [],
      authorsEn: existingBack?.authorsEn || [],
      printedStart: 0,
      printedEnd: 0,
      continuationPrintedPages: [],
      sharedContinuationPages: [],
      extraPdfPages: existingBack?.extraPdfPages || [],
      excludedPdfPages: existingBack?.excludedPdfPages || [],
      eraseRegions: existingBack?.eraseRegions || [],
      doi: '',
      articleCode: '',
      expectedPageCount: null,
      section: 'Back Matter',
      selected: existingBack?.selected ?? true,
      note: `Back cover pages (${formatPageRanges(backPdfPages)})`,
    });
  }

  return combined.map((item, idx) => ({
    ...item,
    index: idx + 1,
  }));
}

/**
 * Audits full-issue page coverage to guarantee no missing articles or dropped pages.
 */
export function auditCoverage(
  articles: ArticleRecord[],
  metadata: JournalMetadata,
  continuations: ContinuationLink[],
): CoverageAudit {
  const pageOwners = new Map<number, number[]>();
  const invalidRangeArticleIds: string[] = [];
  const seenIndices = new Set<number>();
  const duplicateArticleIndices: number[] = [];
  const codeLengthMismatches: CoverageAudit['codeLengthMismatches'] = [];

  const contentArticles = articles.filter((a) => !isFrontOrBackEntry(a));

  for (const art of articles) {
    if (seenIndices.has(art.index)) {
      duplicateArticleIndices.push(art.index);
    }
    seenIndices.add(art.index);

    if (isFrontOrBackEntry(art)) continue;

    if (
      art.printedStart < 1 ||
      art.printedEnd < art.printedStart ||
      art.printedEnd + metadata.pageOffset > metadata.totalPdfPages
    ) {
      invalidRangeArticleIds.push(art.id);
    }

    const mainPages = buildArticlePdfPageList(art, metadata.pageOffset, metadata.totalPdfPages, false);
    for (const p of mainPages) {
      const list = pageOwners.get(p) || [];
      if (!list.includes(art.index)) list.push(art.index);
      pageOwners.set(p, list);
    }

    // Check against Chinese Article ID page count (main body length)
    if (art.expectedPageCount !== null) {
      const actualMainCount = art.printedEnd - art.printedStart + 1;
      if (actualMainCount !== art.expectedPageCount) {
        codeLengthMismatches.push({
          articleId: art.id,
          index: art.index,
          expected: art.expectedPageCount,
          actual: actualMainCount,
        });
      }
    }
  }

  const frontSet = new Set(metadata.frontMatterPdfPages);
  const backSet = new Set(metadata.backMatterPdfPages);
  const assignedPdfPages = Array.from(pageOwners.keys()).sort((a, b) => a - b);
  const missingContentPdfPages: number[] = [];
  const overlappingPdfPages: CoverageAudit['overlappingPdfPages'] = [];

  for (let p = 1; p <= metadata.totalPdfPages; p++) {
    const owners = pageOwners.get(p) || [];
    if (owners.length > 1) {
      overlappingPdfPages.push({ pdfPage: p, articleIndices: owners });
    }
    if (owners.length === 0 && !frontSet.has(p) && !backSet.has(p)) {
      missingContentPdfPages.push(p);
    }
  }

  // Verify every detected continuation link is attached to its owning article
  const unresolvedContinuations = continuations.filter((link) => {
    const owner = contentArticles.find(
      (a) => link.fromPrintedPage >= a.printedStart && link.fromPrintedPage <= a.printedEnd,
    );
    if (!owner) return true;
    const alreadyCovered =
      (link.toPrintedPage >= owner.printedStart && link.toPrintedPage <= owner.printedEnd) ||
      owner.continuationPrintedPages.includes(link.toPrintedPage);
    return !alreadyCovered;
  });

  const hasZeroMissingPages = missingContentPdfPages.length === 0;
  const allChecksPassed =
    contentArticles.length > 0 &&
    hasZeroMissingPages &&
    overlappingPdfPages.length === 0 &&
    invalidRangeArticleIds.length === 0 &&
    unresolvedContinuations.length === 0 &&
    (metadata.expectedArticleCount === null ||
      contentArticles.length === metadata.expectedArticleCount);

  return {
    totalPdfPages: metadata.totalPdfPages,
    assignedPdfPages,
    missingContentPdfPages,
    overlappingPdfPages,
    duplicateArticleIndices,
    invalidRangeArticleIds,
    codeLengthMismatches,
    unresolvedContinuations,
    hasZeroMissingPages,
    allChecksPassed,
  };
}

/**
 * Returns the short display label for an article PDF (e.g. "A1", "A2", "A12").
 */
export function buildArticleShortName(article: Pick<ArticleRecord, 'index'>): string {
  return `A${article.index}`;
}

/**
 * Generates the output PDF filename for an extracted article: A1.pdf, A2.pdf, A3.pdf, ...
 * (with optional user prefix when specified).
 */
export function buildArticleFilename(article: Pick<ArticleRecord, 'index'>, prefix = ''): string {
  const shortName = buildArticleShortName(article);
  const cleanPrefix = prefix
    ? `${prefix.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')}_`
    : '';
  return `${cleanPrefix}${shortName}.pdf`;
}

/**
 * Returns the canonical filename for the extracted Table of Contents PDF.
 */
export function buildTocPdfFilename(): string {
  return 'TOC.pdf';
}

/**
 * Normalizes a list of 1-based TOC PDF page numbers (deduplicated, sorted, clamped).
 */
export function normalizeTocPages(pages: number[], totalPdfPages: number): number[] {
  if (!Number.isFinite(totalPdfPages) || totalPdfPages < 1) return [];
  return Array.from(
    new Set(
      pages
        .map((p) => Math.round(p))
        .filter((p) => Number.isFinite(p) && p >= 1 && p <= totalPdfPages),
    ),
  ).sort((a, b) => a - b);
}

/**
 * Deterministic local parser for Chinese TOC pages (supports Founder text,
 * parenthesized page numbers, and dot-leader line-end page numbers).
 */
export function parseChineseTocText(
  rawTocText: string,
): Array<{
  index: number;
  titleZh: string;
  authorsZh: string[];
  printedStart: number;
}> {
  const normalized = normalizeFounderText(rawTocText)
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[…·.]{3,}/g, ' ');

  // Remove trailing metadata block and everything up to & including the 目次/目录 heading
  const flattened = normalized.replace(/\s+/g, ' ').trim();
  const cleaned = flattened
    .replace(/【\s*期刊基本参数\s*】[\s\S]*$/i, '')
    .replace(/^[\s\S]*?目\s*[次录](?:\s*\([^)]*\))?\s*/, '')
    .replace(/目\s*[次录]/g, ' ');

  const entries: Array<{
    index: number;
    titleZh: string;
    authorsZh: string[];
    printedStart: number;
  }> = [];

  const splitTitleAndAuthorsZh = (rawChunk: string) => {
    const chunk = rawChunk.replace(/[…·.\-—]+$/, '').trim();
    const commaIdx = chunk.search(/[,，、]/);
    if (commaIdx > 2) {
      const headRaw = chunk.slice(0, commaIdx);
      const tailRaw = chunk.slice(commaIdx + 1);
      const restAuthors = compactCjkSpaces(tailRaw)
        .split(/[,，、]+/)
        .map((s) => s.replace(/\s+/g, '').trim())
        .filter((s) => /^[\u4e00-\u9fa5]{2,4}$/.test(s));

      if (restAuthors.length >= 1) {
        // Check if headRaw ends with `<title> <1stAuthor>` (even when 1st author had spaces like "李 琳芳")
        const headJoinedFirst = headRaw.replace(/\s+([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5]{1,2})\s*$/, ' $1$2');
        const firstAuthorMatch = headJoinedFirst.match(/^(.*?)\s+([\u4e00-\u9fa5]{2,4})\s*$/);
        if (firstAuthorMatch && firstAuthorMatch[1].trim().length >= 3) {
          return {
            titleZh: compactCjkSpaces(firstAuthorMatch[1]),
            authorsZh: [firstAuthorMatch[2], ...restAuthors],
          };
        }

        // Check without space after title endings like "...研究李纯女"
        const noSpaceFirst = compactCjkSpaces(headRaw).match(
          /^(.{4,}?(?:研究|分析|应用|机理|算法|预测|分割|试验|影响|特性|评价|进展|探讨|制备|机制))([\u4e00-\u9fa5]{2,3})$/,
        );
        if (noSpaceFirst) {
          return {
            titleZh: noSpaceFirst[1],
            authorsZh: [noSpaceFirst[2], ...restAuthors],
          };
        }
      }
    }

    const tailJoined = chunk
      .replace(/\s*[,，、]\s*/g, ',')
      .replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])(?=,|$)/g, '$1$2');
    const singleAuthorMatch = tailJoined.match(/^(.*?)\s+([\u4e00-\u9fa5]{2,4})$/);
    if (singleAuthorMatch && singleAuthorMatch[1].trim().length >= 3) {
      return {
        titleZh: compactCjkSpaces(singleAuthorMatch[1]),
        authorsZh: [singleAuthorMatch[2]],
      };
    }

    return {
      titleZh: compactCjkSpaces(chunk),
      authorsZh: [] as string[],
    };
  };

  // Strategy 1: Parenthesized printed page numbers, e.g. "(1)", "（14）", "渊 1 冤"
  // Using cursor slicing guarantees inner parentheses like Pb(Ⅱ) stay intact.
  const pageDelimiterRe = /\(\s*(\d{1,4})\s*\)/g;
  let match: RegExpExecArray | null;
  let lastPage = 0;
  let cursor = 0;

  while ((match = pageDelimiterRe.exec(cleaned)) !== null) {
    const pageNum = Number.parseInt(match[1], 10);
    if (!Number.isFinite(pageNum) || pageNum < 1) continue;
    // Ignore year tokens like (2025) or non-monotonic tiny numbers inside a title
    if (pageNum >= 1900 && entries.length === 0) continue;
    if (entries.length > 0 && (pageNum < lastPage || (pageNum >= 1900 && pageNum - lastPage > 400))) {
      continue;
    }

    const chunk = cleaned.slice(cursor, match.index).trim();
    if (/第\s*\d+\s*卷|自然科学版|ISSN|CN\s*\d{2}/i.test(chunk) && pageNum > 1000) {
      cursor = match.index + match[0].length;
      continue;
    }

    const { titleZh, authorsZh } = splitTitleAndAuthorsZh(chunk);
    if (titleZh.length < 3) continue;
    cursor = match.index + match[0].length;
    lastPage = pageNum;
    entries.push({
      index: entries.length + 1,
      titleZh,
      authorsZh,
      printedStart: pageNum,
    });
  }

  if (entries.length >= 2) {
    return entries;
  }

  // Strategy 2: Line-based TOCs with trailing page numbers (e.g. "Title ...... Author 15" or "Title 15-21")
  const rawLines = normalized
    .replace(/【\s*期刊基本参数\s*】[\s\S]*$/i, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const lineEntries: typeof entries = [];
  let pendingText = '';
  let lastLinePage = 0;

  for (const line of rawLines) {
    if (/^目\s*[次录]$/.test(line.replace(/\s+/g, ''))) {
      pendingText = '';
      continue;
    }
    const endNumMatch = line.match(/^(.*?)\s+(\d{1,4})(?:\s*[-–—~]\s*\d{1,4})?\s*$/);
    if (endNumMatch) {
      const pageNum = Number.parseInt(endNumMatch[2], 10);
      const body = `${pendingText} ${endNumMatch[1]}`.trim();
      pendingText = '';
      if (
        Number.isFinite(pageNum) &&
        pageNum >= 1 &&
        pageNum <= 2000 &&
        (lineEntries.length === 0 || pageNum >= lastLinePage) &&
        body.length >= 4 &&
        !/第\s*\d+\s*卷\s*第\s*\d+\s*期/.test(body)
      ) {
        const { titleZh, authorsZh } = splitTitleAndAuthorsZh(body);
        if (titleZh.length >= 3) {
          lastLinePage = pageNum;
          lineEntries.push({
            index: lineEntries.length + 1,
            titleZh,
            authorsZh,
            printedStart: pageNum,
          });
        }
      }
    } else if (!/^(第\s*\d+\s*卷|ISSN|CN\s*\d)/i.test(line)) {
      pendingText = `${pendingText} ${line}`.trim();
    }
  }

  return lineEntries.length > entries.length ? lineEntries : entries;
}

/**
 * Deterministic local parser for English TOC (CONTENTS) pages.
 */
export function parseEnglishTocText(
  rawTocText: string,
): Array<{
  titleEn: string;
  authorsEn: string[];
  printedStart: number;
}> {
  if (!rawTocText) return [];
  const normalized = normalizeFounderText(rawTocText)
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[…·]{3,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const cleaned = normalized
    .replace(/^[\s\S]*?\bCONTENTS\b\s*/i, '')
    .replace(/JOURNAL OF[\s\S]{0,160}$/i, (m) => (/\(\s*\d+\s*\)/.test(m) ? m : ''));

  const entries: Array<{
    titleEn: string;
    authorsEn: string[];
    printedStart: number;
  }> = [];

  const pageDelimiterRe = /\(\s*(\d{1,4})\s*\)/g;
  let match: RegExpExecArray | null;
  let lastPage = 0;
  let cursor = 0;

  while ((match = pageDelimiterRe.exec(cleaned)) !== null) {
    const pageNum = Number.parseInt(match[1], 10);
    if (!Number.isFinite(pageNum) || pageNum < 1) continue;
    if (pageNum >= 1900 && entries.length === 0) continue;
    if (entries.length > 0 && (pageNum < lastPage || (pageNum >= 1900 && pageNum - lastPage > 400))) {
      continue;
    }

    const chunk = cleaned.slice(cursor, match.index).replace(/\s+/g, ' ').trim();
    if (chunk.length < 5) continue;
    cursor = match.index + match[0].length;

    // Match trailing Romanized author list such as "LI Yanyan,HE Weizhao,WANG Meng"
    const authorMatch = chunk.match(
      /^(.*?)\s+([A-Z]{2,}(?:-[A-Z]+)?\s+[A-Z][a-zA-Z-]+(?:\s*,\s*[A-Z]{2,}(?:-[A-Z]+)?\s+[A-Z][a-zA-Z-]+)*)$/,
    );
    let titleEn = chunk;
    let authorsEn: string[] = [];
    if (authorMatch && authorMatch[1].trim().length >= 5) {
      titleEn = authorMatch[1].trim();
      authorsEn = authorMatch[2]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }

    lastPage = pageNum;
    entries.push({
      titleEn,
      authorsEn,
      printedStart: pageNum,
    });
  }

  return entries;
}

/**
 * Merges parsed Chinese and English TOC entries by printedStart page number.
 */
export function mergeBilingualTocEntries(
  zhEntries: Array<{
    index: number;
    titleZh: string;
    authorsZh: string[];
    printedStart: number;
  }>,
  enEntries: Array<{
    titleEn: string;
    authorsEn: string[];
    printedStart: number;
  }>,
): Array<{
  index: number;
  titleZh: string;
  titleEn: string;
  authorsZh: string[];
  authorsEn: string[];
  printedStart: number;
}> {
  const byStart = new Map<number, (typeof enEntries)[number]>();
  for (const en of enEntries) {
    if (!byStart.has(en.printedStart)) {
      byStart.set(en.printedStart, en);
    }
  }

  return zhEntries.map((zh, idx) => {
    const matched = byStart.get(zh.printedStart) || (zhEntries.length === enEntries.length ? enEntries[idx] : undefined);
    return {
      index: zh.index,
      titleZh: zh.titleZh,
      titleEn: matched?.titleEn || '',
      authorsZh: zh.authorsZh,
      authorsEn: matched?.authorsEn || [],
      printedStart: zh.printedStart,
    };
  });
}

/**
 * Extracts journal bibliographic metadata locally from scanned page digests.
 */
export function extractJournalMetadataLocal(
  digests: PageTextDigest[],
  tocCandidatePages: number[],
  fileName: string,
): {
  titleZh: string;
  titleEn: string;
  volume: string;
  issue: string;
  publishDate: string;
  issn: string;
  cn: string;
  expectedArticleCount: number | null;
  expectedPrintedPages: number | null;
} {
  const zhTocDigest =
    digests.find((d) => d.hasChineseTocHeader) ||
    digests.find((d) => tocCandidatePages.includes(d.pdfPage));
  const enTocDigest = digests.find((d) => d.hasEnglishTocHeader);
  const frontSlice = digests.slice(0, Math.min(8, digests.length));
  const combinedFrontText = frontSlice.map((d) => normalizeFounderText(d.text)).join('\n');
  const allTextSample = digests
    .slice(0, Math.min(12, digests.length))
    .map((d) => normalizeFounderText(d.text))
    .join('\n');

  const basicParams = parseJournalBasicParams(zhTocDigest?.text || combinedFrontText);

  // Journal Chinese title (preserve edition qualifier such as （自然科学版）)
  const zhCompactFront = compactCjkSpaces(combinedFrontText)
    .replace(/\s*\(\s*([\u4e00-\u9fa5]{2,12})\s*\)/g, '（$1）')
    .replace(/\s*（\s*([\u4e00-\u9fa5]{2,12})\s*）/g, '（$1）');
  const titleZhMatch = zhCompactFront.match(
    /([\u4e00-\u9fa5]{2,20}(?:学报|期刊|杂志|研究|通讯)(?:（[\u4e00-\u9fa5]{2,12}）)?)/,
  );
  const titleZh = titleZhMatch
    ? compactCjkSpaces(titleZhMatch[1])
    : fileName.replace(/\.pdf$/i, '');

  // Journal English title
  const enSource = normalizeFounderText(enTocDigest?.text || combinedFrontText);
  const titleEnMatch = enSource.match(
    /(JOURNAL OF [A-Z0-9\s,&'-]{4,90}(?:\([A-Za-z\s]+Edition\))?)/i,
  );
  const titleEn = titleEnMatch ? titleEnMatch[1].replace(/\s+/g, ' ').trim() : '';

  // Volume & Issue
  const volMatch =
    combinedFrontText.match(/第\s*(\d{1,3})\s*卷/) ||
    allTextSample.match(/\bVol\.?\s*(\d{1,3})\b/i);
  const issueMatch =
    combinedFrontText.match(/第\s*(\d{1,3})\s*期/) ||
    allTextSample.match(/\bNo\.?\s*(\d{1,3})\b/i);

  // Publish Date (YYYY-MM)
  const dateZhMatch = allTextSample.match(/(20\d{2}|19\d{2})\s*年\s*(\d{1,2})\s*月/);
  const publishDate = dateZhMatch
    ? `${dateZhMatch[1]}-${dateZhMatch[2].padStart(2, '0')}`
    : '';

  // ISSN
  const issnMatch = allTextSample.match(/ISSN\s*[:：]?\s*(\d{4}\s*[-–—]\s*\d{3}[\dXx])/i);
  const issn = issnMatch ? issnMatch[1].replace(/\s+/g, '').replace(/[–—]/g, '-') : '';

  return {
    titleZh,
    titleEn,
    volume: volMatch ? volMatch[1] : '',
    issue: issueMatch ? issueMatch[1] : '',
    publishDate,
    issn,
    cn: basicParams.cn,
    expectedArticleCount: basicParams.expectedArticleCount,
    expectedPrintedPages: basicParams.expectedPrintedPages,
  };
}

/**
 * Generates an RFC-4180 CSV manifest of the TOC and PDF page ranges.
 */
export function buildManifestCsv(
  articles: ArticleRecord[],
  metadata: JournalMetadata,
  includeToc = true,
): string {
  const esc = (v: string | number) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    'Index',
    'Section',
    'Title (ZH)',
    'Title (EN)',
    'Authors (ZH)',
    'Authors (EN)',
    'Printed Pages',
    'Continuation Pages',
    'PDF Pages',
    'Page Count',
    'Article Code',
    'DOI',
    'Output Filename',
  ];
  const tocPages = normalizeTocPages(metadata.tocPdfPages, metadata.totalPdfPages);
  const tocRow =
    includeToc && tocPages.length > 0
      ? [
          [
            'TOC',
            'Front Matter',
            '目录',
            'Table of Contents',
            '',
            '',
            '',
            '',
            formatPageRanges(tocPages),
            tocPages.length,
            '',
            '',
            buildTocPdfFilename(),
          ]
            .map(esc)
            .join(','),
        ]
      : [];
  const rows = articles.map((a) => {
    const pdfPages = buildArticlePdfPageList(a, metadata.pageOffset, metadata.totalPdfPages, true);
    const isMatter = isFrontOrBackEntry(a);
    const printedSpan = isMatter ? '' : `${a.printedStart}-${a.printedEnd}`;
    const contSpan = isMatter ? '' : a.continuationPrintedPages.join(', ');
    return [
      buildArticleShortName(a),
      a.section,
      a.titleZh,
      a.titleEn,
      a.authorsZh.join('; '),
      a.authorsEn.join('; '),
      printedSpan,
      contSpan,
      formatPageRanges(pdfPages),
      pdfPages.length,
      a.articleCode,
      a.doi,
      buildArticleFilename(a),
    ]
      .map(esc)
      .join(',');
  });
  return '\uFEFF' + [header.map(esc).join(','), ...tocRow, ...rows].join('\r\n');
}

/**
 * Compresses an array of sorted page numbers into compact range notation:
 * e.g. [50, 51, 52, 53, 54, 55, 56, 68] -> "50–56, 68"
 */
export function formatPageRanges(pages: number[]): string {
  if (pages.length === 0) return '—';
  const sorted = Array.from(new Set(pages)).sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
      start = sorted[i];
      prev = sorted[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
  return ranges.join(', ');
}
