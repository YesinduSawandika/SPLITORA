import { useEffect, useState } from 'react';
import { CheckCircle2, Download, Eye, FileText } from 'lucide-react';
import {
  buildArticleFilename,
  buildArticlePdfPageList,
  buildArticleShortName,
  buildTocPdfFilename,
  formatPageRanges,
  isFrontOrBackEntry,
  normalizeTocPages,
} from '../lib/pdfAnalysis';
import type { ArticleRecord, JournalMetadata } from '../lib/types';

interface TocViewerProps {
  articles: ArticleRecord[];
  metadata: JournalMetadata;
  rawTocText: string;
  selectedPdfPage: number;
  selectedArticleId: string | null;
  includeContinuations: boolean;
  includeToc: boolean;
  downloadingToc: boolean;
  onToggleIncludeToc: (next: boolean) => void;
  onChangeTocPages: (pages: number[]) => void;
  onDownloadToc: () => void;
  onPreviewToc: () => void;
  onPreviewArticle: (article: ArticleRecord) => void;
  onSelectTocPage: (pdfPage: number) => void;
  onSelectArticle: (article: ArticleRecord) => void;
}

export function TocViewer({
  articles,
  metadata,
  rawTocText,
  selectedPdfPage,
  selectedArticleId,
  includeContinuations,
  includeToc,
  downloadingToc,
  onToggleIncludeToc,
  onChangeTocPages,
  onDownloadToc,
  onPreviewToc,
  onPreviewArticle,
  onSelectTocPage,
  onSelectArticle,
}: TocViewerProps) {
  const tocPages = metadata.tocPdfPages.length > 0 ? metadata.tocPdfPages : [1];
  const [tocPagesInput, setTocPagesInput] = useState(tocPages.join(', '));

  useEffect(() => {
    setTocPagesInput(metadata.tocPdfPages.join(', '));
  }, [metadata.tocPdfPages]);

  const contentArticles = articles.filter((a) => !isFrontOrBackEntry(a));
  const countMatchesParam =
    metadata.expectedArticleCount === null ||
    contentArticles.length === metadata.expectedArticleCount;

  const commitTocPages = () => {
    const parsed = tocPagesInput
      .split(/[,，\s]+/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n));
    const normalized = normalizeTocPages(parsed, metadata.totalPdfPages);
    if (normalized.length > 0) {
      onChangeTocPages(normalized);
    } else {
      setTocPagesInput(metadata.tocPdfPages.join(', '));
    }
  };

  return (
    <div className="p-5 space-y-5 overflow-y-auto workspace-scroll h-full">
      {/* TOC page selector & export strip */}
      <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-rule">
        <div>
          <h2 className="text-sm font-semibold text-ink">Table of Contents Cross-Check</h2>
          <p className="text-xs text-ink-secondary mt-0.5">
            Compare detected articles against the rendered journal TOC page and export it separately as{' '}
            <span className="font-mono text-ink">{buildTocPdfFilename()}</span>.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {tocPages.map((pageNum, idx) => {
            const active = selectedPdfPage === pageNum;
            const label =
              tocPages.length === 2
                ? idx === 0
                  ? `Chinese TOC (p. ${pageNum})`
                  : `English TOC (p. ${pageNum})`
                : `TOC p. ${pageNum}`;
            return (
              <button
                key={pageNum}
                type="button"
                onClick={() => onSelectTocPage(pageNum)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-ink text-white'
                    : 'bg-white border border-rule text-ink-secondary hover:text-ink hover:border-rule-strong'
                }`}
              >
                {label}
              </button>
            );
          })}

          <button
            type="button"
            onClick={onPreviewToc}
            disabled={metadata.tocPdfPages.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-accent/35 bg-white text-accent hover:bg-accent-soft disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <Eye className="w-3.5 h-3.5" />
            Preview {buildTocPdfFilename()}
          </button>

          <button
            type="button"
            onClick={onDownloadToc}
            disabled={downloadingToc || metadata.tocPdfPages.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md btn-blue-gradient disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            {downloadingToc ? 'Extracting…' : `Download ${buildTocPdfFilename()}`}
          </button>
        </div>
      </div>

      {/* Standalone TOC.pdf export settings row */}
      <div className="flex flex-wrap items-center justify-between gap-3 py-2.5 px-3.5 rounded-md bg-surface-subtle/70 border border-rule text-xs">
        <div className="flex flex-wrap items-center gap-4">
          <label className="inline-flex items-center gap-2 font-medium text-ink cursor-pointer">
            <input
              type="checkbox"
              checked={includeToc}
              onChange={(e) => onToggleIncludeToc(e.target.checked)}
              className="rounded border-rule-strong accent-accent"
            />
            <span>Include {buildTocPdfFilename()} in ZIP export</span>
          </label>
          <div className="flex items-center gap-2 text-ink-secondary">
            <label htmlFor="toc-pdf-pages-input" className="whitespace-nowrap">
              TOC PDF pages:
            </label>
            <input
              id="toc-pdf-pages-input"
              type="text"
              value={tocPagesInput}
              onChange={(e) => setTocPagesInput(e.target.value)}
              onBlur={commitTocPages}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitTocPages();
                }
              }}
              placeholder="e.g. 4, 5"
              className="w-32 h-7 px-2 text-xs font-mono tabular-nums rounded border border-rule bg-white text-ink"
            />
          </div>
        </div>
        <div className="font-mono tabular-nums text-[11px] text-ink-muted">
          Output: <span className="text-ink font-medium">{buildTocPdfFilename()}</span> ·{' '}
          {formatPageRanges(metadata.tocPdfPages)} ({metadata.tocPdfPages.length} pp)
        </div>
      </div>

      {/* Count verification readout */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-secondary">
        <span className="inline-flex items-center gap-1.5 text-ink font-medium">
          <CheckCircle2
            className={`w-4 h-4 ${countMatchesParam ? 'text-accent' : 'text-amber-600'}`}
          />
          {contentArticles.length} articles indexed
        </span>
        {metadata.expectedArticleCount !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              Journal parameter count:{' '}
              <span className="font-mono tabular-nums">{metadata.expectedArticleCount}</span>
            </span>
          </>
        )}
        {metadata.expectedPrintedPages !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              Printed issue pages:{' '}
              <span className="font-mono tabular-nums">{metadata.expectedPrintedPages}</span>
            </span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <span>
          Page offset: <span className="font-mono tabular-nums">+{metadata.pageOffset}</span>
        </span>
      </div>

      {/* Structured dot-leader TOC matching Chinese journal format */}
      <div className="border border-rule rounded-md bg-white divide-y divide-rule">
        {articles.map((art) => {
          const isSelected = art.id === selectedArticleId;
          const pdfPages = buildArticlePdfPageList(
            art,
            metadata.pageOffset,
            metadata.totalPdfPages,
            includeContinuations,
          );
          return (
            <div
              key={art.id}
              onClick={() => onSelectArticle(art)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') onSelectArticle(art);
              }}
              className={`w-full text-left px-4 py-3 flex items-baseline justify-between gap-4 cursor-pointer transition-colors ${
                isSelected ? 'bg-accent-soft/65' : 'hover:bg-surface-subtle/60'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2.5">
                  <span className="text-xs font-mono font-bold tabular-nums text-accent shrink-0">
                    {buildArticleShortName(art)}
                  </span>
                  <span className="font-cjk-serif text-sm font-semibold text-ink leading-snug">
                    {art.titleZh}
                  </span>
                </div>
                {art.titleEn && (
                  <div className="text-xs text-ink-secondary pl-7 mt-0.5 leading-snug">
                    {art.titleEn}
                  </div>
                )}
                {(art.authorsZh.length > 0 || art.section) && (
                  <div className="text-[11px] text-ink-muted pl-7 mt-1">
                    {art.section && (
                      <>
                        <span>{art.section}</span>
                        <span aria-hidden="true"> · </span>
                      </>
                    )}
                    <span>{art.authorsZh.join(', ')}</span>
                    <span aria-hidden="true"> · </span>
                    <span className="font-mono text-ink-secondary">{buildArticleFilename(art)}</span>
                    {art.continuationPrintedPages.length > 0 && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span className="text-sky-700 font-medium">
                          Continues p. {art.continuationPrintedPages.join(', ')}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-3 shrink-0">
                <div className="text-right font-mono tabular-nums">
                  <div className="text-xs font-semibold text-ink">
                    {isFrontOrBackEntry(art)
                      ? '—'
                      : `p. ${art.printedStart}–${art.printedEnd}`}
                  </div>
                  <div className="text-[11px] text-ink-muted">
                    PDF {formatPageRanges(pdfPages)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onPreviewArticle(art);
                  }}
                  aria-label={`Preview ${buildArticleFilename(art)}`}
                  title={`Preview & edit ${buildArticleFilename(art)}`}
                  className="inline-flex items-center justify-center w-7 h-7 rounded-md border border-rule bg-white text-accent hover:bg-accent-soft transition-colors"
                >
                  <Eye className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Collapsible raw extracted text layer preview */}
      <details className="border border-rule rounded-md bg-white group">
        <summary className="px-4 py-2.5 text-xs font-medium text-ink-secondary hover:text-ink cursor-pointer flex items-center gap-2 list-none">
          <FileText className="w-3.5 h-3.5" />
          <span>Inspect raw text layer extracted from TOC pages</span>
        </summary>
        <div className="px-4 py-3 border-t border-rule text-[11px] font-mono text-ink-secondary whitespace-pre-wrap leading-relaxed max-h-60 overflow-auto workspace-scroll">
          {rawTocText ||
            'No selectable text layer detected on the TOC pages (likely a scanned image PDF — use the Files view or Add button to adjust article ranges manually).'}
        </div>
      </details>
    </div>
  );
}
