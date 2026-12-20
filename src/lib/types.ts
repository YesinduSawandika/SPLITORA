export interface ContinuationLink {
  /** Printed page where "下转第 X 页" appears */
  fromPrintedPage: number;
  /** Printed page where the continuation lands ("上接第 Y 页") */
  toPrintedPage: number;
  /** Raw matched phrase from the PDF text */
  rawText: string;
  /** Kind of marker detected */
  direction: 'forward' | 'backward';
}

export interface EraseRegion {
  id: string;
  /** 1-based PDF page number */
  pdfPage: number;
  /** Normalized top-left coordinates in [0, 1] relative to rendered page */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 'auto' for automatically detected unwanted continuation parts, 'manual' for user-drawn boxes */
  source: 'auto' | 'manual';
  /** Short readable description shown in the erase list */
  label?: string;
}

export interface ArticleRecord {
  id: string;
  index: number;
  /** Distinguishes standard journal articles from captured cover/back matter PDFs */
  entryType?: 'article' | 'cover' | 'back';
  /** Direct 1-based PDF page list for cover/back matter entries (instead of printedStart..printedEnd) */
  explicitPdfPages?: number[];
  titleZh: string;
  titleEn: string;
  authorsZh: string[];
  authorsEn: string[];
  /** Printed page number shown on the journal page (1-based; 0 for cover/back entries) */
  printedStart: number;
  /** Last printed page of the main contiguous body (1-based; 0 for cover/back entries) */
  printedEnd: number;
  /** Additional non-contiguous printed pages (e.g. from 下转第63页 / 上接第51页) */
  continuationPrintedPages: number[];
  /** True if the article shares a continuation page with another article */
  sharedContinuationPages: number[];
  /** Additional 1-based PDF pages explicitly added by the user via page range input */
  extraPdfPages?: number[];
  /** 1-based PDF pages explicitly removed/excluded by the user from this chopped PDF */
  excludedPdfPages?: number[];
  /** Permanent erase/redaction boxes (auto-detected unwanted continuation areas + manual user boxes) */
  eraseRegions?: EraseRegion[];
  /** Optional DOI string extracted from header */
  doi: string;
  /** Optional Chinese article code, e.g. 2096-9473(2025)04-0001-07 */
  articleCode: string;
  /** Expected body page count derived from articleCode when available */
  expectedPageCount: number | null;
  /** Section/column heading in the TOC if present */
  section: string;
  /** Selected for batch export */
  selected: boolean;
  /** Optional human/system note (e.g. continuation detected) */
  note: string;
}

export interface JournalMetadata {
  titleZh: string;
  titleEn: string;
  volume: string;
  issue: string;
  publishDate: string;
  issn: string;
  cn: string;
  totalPdfPages: number;
  /** Offset such that pdfPage = printedPage + pageOffset */
  pageOffset: number;
  /** 1-based PDF page numbers containing the Table of Contents */
  tocPdfPages: number[];
  /** 1-based PDF page numbers belonging to front matter (cover, title, editorial, TOC) */
  frontMatterPdfPages: number[];
  /** 1-based PDF page numbers belonging to back matter (back cover, ads) */
  backMatterPdfPages: number[];
  /** Optional expected article count from 【期刊基本参数】 */
  expectedArticleCount: number | null;
  /** Optional expected printed page count from 【期刊基本参数】 */
  expectedPrintedPages: number | null;
}

export interface PageTextDigest {
  pdfPage: number;
  text: string;
  normalizedText: string;
  detectedPrintedPage: number | null;
  isTocCandidate: boolean;
  hasArticleStartSignals: boolean;
  doi: string;
  articleCode: string;
  forwardContinuationTo: number | null;
  backwardContinuationFrom: number | null;
  hasChineseTocHeader: boolean;
  hasEnglishTocHeader: boolean;
}

export interface CoverageAudit {
  totalPdfPages: number;
  assignedPdfPages: number[];
  missingContentPdfPages: number[];
  overlappingPdfPages: Array<{ pdfPage: number; articleIndices: number[] }>;
  duplicateArticleIndices: number[];
  invalidRangeArticleIds: string[];
  codeLengthMismatches: Array<{
    articleId: string;
    index: number;
    expected: number;
    actual: number;
  }>;
  unresolvedContinuations: ContinuationLink[];
  hasZeroMissingPages: boolean;
  allChecksPassed: boolean;
}

export interface WorkspaceAnalysis {
  fileName: string;
  fileSizeBytes: number;
  source: 'local';
  analyzedAt: string;
  metadata: JournalMetadata;
  articles: ArticleRecord[];
  continuations: ContinuationLink[];
  rawTocText: string;
}
