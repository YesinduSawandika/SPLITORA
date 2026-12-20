import { useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eraser,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  buildArticleFilename,
  buildArticlePdfPageList,
  buildArticleShortName,
  buildTocPdfFilename,
  formatPageRanges,
  isFrontOrBackEntry,
  normalizeTocPages,
  parsePageRangeExpression,
} from '../lib/pdfAnalysis';
import type { LoadedPdfHandle } from '../lib/pdfClient';
import type { ArticleRecord, EraseRegion, JournalMetadata } from '../lib/types';
import { PdfCanvasViewer } from './PdfCanvasViewer';

export type PreviewTarget =
  | { kind: 'toc' }
  | { kind: 'article'; articleId: string };

interface ChoppedPreviewModalProps {
  target: PreviewTarget;
  pdfDoc: LoadedPdfHandle | null;
  metadata: JournalMetadata;
  articles: ArticleRecord[];
  filenamePrefix: string;
  includeContinuations: boolean;
  autoCleanContinuations: boolean;
  tocEraseRegions: EraseRegion[];
  tocExcludedPdfPages: number[];
  downloadingId: string | null;
  downloadingToc: boolean;
  onClose: () => void;
  onSwitchTarget: (next: PreviewTarget) => void;
  onUpdateArticle: (updated: ArticleRecord) => void;
  onDeleteArticle?: (id: string) => void;
  onUpdateTocState: (next: {
    tocPdfPages?: number[];
    tocEraseRegions?: EraseRegion[];
    tocExcludedPdfPages?: number[];
  }) => void;
  onAutoDetectArticleCleanup: (article: ArticleRecord) => Promise<void>;
  onDownloadArticle: (article: ArticleRecord) => void;
  onDownloadToc: () => void;
}

export function ChoppedPreviewModal({
  target,
  pdfDoc,
  metadata,
  articles,
  filenamePrefix,
  includeContinuations,
  autoCleanContinuations,
  tocEraseRegions,
  tocExcludedPdfPages,
  downloadingId,
  downloadingToc,
  onClose,
  onSwitchTarget,
  onUpdateArticle,
  onDeleteArticle,
  onUpdateTocState,
  onAutoDetectArticleCleanup,
  onDownloadArticle,
  onDownloadToc,
}: ChoppedPreviewModalProps) {
  const isToc = target.kind === 'toc';
  const articleIndex = isToc
    ? -1
    : articles.findIndex((a) => a.id === target.articleId);
  const article = articleIndex >= 0 ? articles[articleIndex] : null;
  const isMatter = Boolean(article && isFrontOrBackEntry(article));

  const activePages = useMemo(() => {
    if (isToc) {
      const excluded = new Set(tocExcludedPdfPages);
      return normalizeTocPages(metadata.tocPdfPages, metadata.totalPdfPages).filter(
        (p) => !excluded.has(p),
      );
    }
    if (!article) return [];
    return buildArticlePdfPageList(
      article,
      metadata.pageOffset,
      metadata.totalPdfPages,
      includeContinuations,
    );
  }, [isToc, article, metadata, includeContinuations, tocExcludedPdfPages]);

  const excludedPages = useMemo(() => {
    if (isToc) return [...tocExcludedPdfPages].sort((a, b) => a - b);
    return [...(article?.excludedPdfPages || [])].sort((a, b) => a - b);
  }, [isToc, article, tocExcludedPdfPages]);

  const eraseRegions = useMemo(() => {
    const raw = isToc ? tocEraseRegions : article?.eraseRegions || [];
    return autoCleanContinuations ? raw : raw.filter((r) => r.source === 'manual');
  }, [isToc, article, tocEraseRegions, autoCleanContinuations]);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [eraseMode, setEraseMode] = useState(false);
  const [showEraseGuides, setShowEraseGuides] = useState(true);
  const [rangeInput, setRangeInput] = useState('');
  const [rangeMode, setRangeMode] = useState<'printed' | 'pdf'>('printed');
  const [rangeFeedback, setRangeFeedback] = useState('');
  const [detectingCleanup, setDetectingCleanup] = useState(false);
  const [authorsText, setAuthorsText] = useState(article?.authorsZh.join(', ') || '');

  // Reset selected page & feedback when switching chopped PDF target
  useEffect(() => {
    setCurrentIndex(0);
    setEraseMode(false);
    setRangeInput('');
    setRangeFeedback('');
    setRangeMode(isToc || isMatter ? 'pdf' : 'printed');
  }, [target.kind, target.kind === 'article' ? target.articleId : 'toc', isToc, isMatter]);

  useEffect(() => {
    setAuthorsText(article?.authorsZh.join(', ') || '');
  }, [article?.id, article?.authorsZh]);

  // Clamp currentIndex if pages were removed
  useEffect(() => {
    if (activePages.length > 0 && currentIndex >= activePages.length) {
      setCurrentIndex(activePages.length - 1);
    }
  }, [activePages.length, currentIndex]);

  // Allow Escape key to close modal
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const currentPdfPage = activePages[currentIndex] || activePages[0] || 1;
  const pageMasks = eraseRegions.filter((r) => r.pdfPage === currentPdfPage);

  const fileLabel = isToc
    ? buildTocPdfFilename()
    : article
      ? buildArticleFilename(article, filenamePrefix)
      : '';
  const shortLabel = isToc ? 'TOC' : article ? buildArticleShortName(article) : '';
  const displayTitle = isToc
    ? 'Table of Contents (目 次 / CONTENTS)'
    : article?.titleZh || article?.titleEn || '';

  const prevTarget: PreviewTarget | null = isToc
    ? null
    : articleIndex === 0
      ? metadata.tocPdfPages.length > 0
        ? { kind: 'toc' }
        : null
      : articleIndex > 0
        ? { kind: 'article', articleId: articles[articleIndex - 1].id }
        : null;

  const nextTarget: PreviewTarget | null = isToc
    ? articles.length > 0
      ? { kind: 'article', articleId: articles[0].id }
      : null
    : articleIndex >= 0 && articleIndex < articles.length - 1
      ? { kind: 'article', articleId: articles[articleIndex + 1].id }
      : null;

  const handleAddEraseRegion = (region: Omit<EraseRegion, 'id'>) => {
    const created: EraseRegion = {
      ...region,
      id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    };
    if (isToc) {
      onUpdateTocState({ tocEraseRegions: [...tocEraseRegions, created] });
    } else if (article) {
      onUpdateArticle({
        ...article,
        eraseRegions: [...(article.eraseRegions || []), created],
      });
    }
  };

  const handleDeleteEraseRegion = (id: string) => {
    if (isToc) {
      onUpdateTocState({
        tocEraseRegions: tocEraseRegions.filter((r) => r.id !== id),
      });
    } else if (article) {
      onUpdateArticle({
        ...article,
        eraseRegions: (article.eraseRegions || []).filter((r) => r.id !== id),
      });
    }
  };

  const handleClearCurrentPageErases = () => {
    if (isToc) {
      onUpdateTocState({
        tocEraseRegions: tocEraseRegions.filter((r) => r.pdfPage !== currentPdfPage),
      });
    } else if (article) {
      onUpdateArticle({
        ...article,
        eraseRegions: (article.eraseRegions || []).filter((r) => r.pdfPage !== currentPdfPage),
      });
    }
  };

  const handleExcludePage = (pdfPage: number) => {
    if (activePages.length <= 1) return;
    if (isToc) {
      onUpdateTocState({
        tocExcludedPdfPages: Array.from(new Set([...tocExcludedPdfPages, pdfPage])).sort(
          (a, b) => a - b,
        ),
      });
    } else if (article) {
      onUpdateArticle({
        ...article,
        excludedPdfPages: Array.from(new Set([...(article.excludedPdfPages || []), pdfPage])).sort(
          (a, b) => a - b,
        ),
      });
    }
  };

  const handleRestorePage = (pdfPage: number) => {
    if (isToc) {
      onUpdateTocState({
        tocExcludedPdfPages: tocExcludedPdfPages.filter((p) => p !== pdfPage),
      });
    } else if (article) {
      onUpdateArticle({
        ...article,
        excludedPdfPages: (article.excludedPdfPages || []).filter((p) => p !== pdfPage),
      });
    }
  };

  const handleAddPageRange = (e: React.FormEvent) => {
    e.preventDefault();
    const maxInput =
      rangeMode === 'printed'
        ? Math.max(1, metadata.totalPdfPages - metadata.pageOffset)
        : metadata.totalPdfPages;
    const parsed = parsePageRangeExpression(rangeInput, maxInput);
    if (parsed.length === 0) {
      setRangeFeedback('Enter a page or range like 63 or 65-67.');
      return;
    }

    const pdfPagesToAdd =
      rangeMode === 'printed'
        ? parsed
            .map((p) => p + metadata.pageOffset)
            .filter((p) => p >= 1 && p <= metadata.totalPdfPages)
        : parsed;

    if (isToc) {
      const nextToc = normalizeTocPages([...metadata.tocPdfPages, ...pdfPagesToAdd], metadata.totalPdfPages);
      const nextExcluded = tocExcludedPdfPages.filter((p) => !pdfPagesToAdd.includes(p));
      onUpdateTocState({ tocPdfPages: nextToc, tocExcludedPdfPages: nextExcluded });
      setRangeFeedback(`Added PDF ${formatPageRanges(pdfPagesToAdd)} to TOC.pdf.`);
    } else if (article) {
      if (isFrontOrBackEntry(article) && article.explicitPdfPages) {
        const nextExplicit = Array.from(
          new Set([...article.explicitPdfPages, ...pdfPagesToAdd]),
        ).sort((a, b) => a - b);
        const nextExcluded = (article.excludedPdfPages || []).filter(
          (p) => !pdfPagesToAdd.includes(p),
        );
        onUpdateArticle({
          ...article,
          explicitPdfPages: nextExplicit,
          excludedPdfPages: nextExcluded,
        });
      } else {
        const nextExtra = Array.from(
          new Set([...(article.extraPdfPages || []), ...pdfPagesToAdd]),
        ).sort((a, b) => a - b);
        const nextExcluded = (article.excludedPdfPages || []).filter(
          (p) => !pdfPagesToAdd.includes(p),
        );
        onUpdateArticle({
          ...article,
          extraPdfPages: nextExtra,
          excludedPdfPages: nextExcluded,
        });
      }
      setRangeFeedback(`Added PDF ${formatPageRanges(pdfPagesToAdd)} to ${fileLabel}.`);
    }
    setRangeInput('');
  };

  const handleRemoveExtraPage = (pdfPage: number) => {
    if (!article) return;
    onUpdateArticle({
      ...article,
      extraPdfPages: (article.extraPdfPages || []).filter((p) => p !== pdfPage),
    });
  };

  const handleRunCleanup = async () => {
    if (!article) return;
    setDetectingCleanup(true);
    try {
      await onAutoDetectArticleCleanup(article);
    } finally {
      setDetectingCleanup(false);
    }
  };

  if (!isToc && !article) return null;

  const isBusyDownload = isToc ? downloadingToc : downloadingId === article?.id;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${fileLabel}`}
      className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-[2px] flex items-center justify-center p-2 sm:p-4 lg:p-6"
      onClick={onClose}
    >
      <div
        className="w-full h-full max-w-[1460px] bg-surface rounded-xl border border-rule-strong shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Modal Header */}
        <header className="px-4 lg:px-5 py-3 border-b border-rule surface-blue-wash flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <span className="inline-flex items-center justify-center px-2.5 h-7 rounded-md bg-accent text-white font-mono text-xs font-bold shrink-0">
              {shortLabel}
            </span>
            <div className="min-w-0">
              <div className="flex items-baseline gap-2 flex-wrap">
                <h2 className="font-cjk-serif text-sm font-bold text-ink truncate max-w-[480px]">
                  {displayTitle}
                </h2>
                <span className="text-[11px] font-mono text-accent font-semibold whitespace-nowrap">
                  {fileLabel}
                </span>
              </div>
              <div className="text-[11px] font-mono tabular-nums text-ink-secondary">
                {activePages.length} page{activePages.length !== 1 ? 's' : ''}
                <span aria-hidden="true"> · </span>
                PDF {formatPageRanges(activePages)}
                {eraseRegions.length > 0 && (
                  <>
                    <span aria-hidden="true"> · </span>
                    <span className="text-sky-700 font-sans font-medium">
                      {eraseRegions.length} erased area{eraseRegions.length !== 1 ? 's' : ''}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {/* Quick Prev / Next chopped PDF switcher */}
            <div className="flex items-center gap-1 mr-1">
              <button
                type="button"
                disabled={!prevTarget}
                onClick={() => prevTarget && onSwitchTarget(prevTarget)}
                className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-accent hover:bg-surface-subtle disabled:opacity-40 whitespace-nowrap"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                {prevTarget?.kind === 'toc'
                  ? 'TOC'
                  : prevTarget?.kind === 'article'
                    ? `A${articles.find((a) => a.id === prevTarget.articleId)?.index}`
                    : 'Prev'}
              </button>
              <button
                type="button"
                disabled={!nextTarget}
                onClick={() => nextTarget && onSwitchTarget(nextTarget)}
                className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-accent hover:bg-surface-subtle disabled:opacity-40 whitespace-nowrap"
              >
                {nextTarget?.kind === 'article'
                  ? `A${articles.find((a) => a.id === nextTarget.articleId)?.index}`
                  : 'Next'}
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => (isToc ? onDownloadToc() : article && onDownloadArticle(article))}
              disabled={isBusyDownload || activePages.length === 0}
              className="inline-flex items-center gap-1.5 h-8 px-3.5 text-xs font-semibold rounded-md btn-blue-gradient disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              {isBusyDownload ? 'Exporting…' : `Download ${fileLabel}`}
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close chopped PDF preview"
              className="inline-flex items-center justify-center w-8 h-8 rounded-md border border-rule bg-white text-ink-secondary hover:text-ink hover:bg-surface-subtle"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Body: 3-column layout (Page Strip | Interactive Canvas | Controls) */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[190px_minmax(0,1fr)_300px] overflow-hidden">
          {/* Left Page List Strip */}
          <aside className="hidden lg:flex flex-col min-h-0 border-r border-rule bg-canvas/80 overflow-hidden">
            <div className="px-3 py-2.5 border-b border-rule text-[11px] font-semibold text-ink-secondary">
              Pages in {fileLabel}
            </div>
            <div className="flex-1 overflow-y-auto workspace-scroll p-2 space-y-1">
              {activePages.map((pdfPage, idx) => {
                const isSelected = idx === currentIndex;
                const printed = pdfPage - metadata.pageOffset;
                const isCont =
                  !isToc &&
                  Boolean(article?.continuationPrintedPages.includes(printed));
                const isExtra =
                  !isToc && Boolean(article?.extraPdfPages?.includes(pdfPage));
                const maskCount = eraseRegions.filter((r) => r.pdfPage === pdfPage).length;

                return (
                  <div
                    key={pdfPage}
                    onClick={() => setCurrentIndex(idx)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') setCurrentIndex(idx);
                    }}
                    className={`group px-2.5 py-2 rounded-md border text-xs cursor-pointer transition-colors flex items-center justify-between gap-1 ${
                      isSelected
                        ? 'bg-accent-soft border-accent/40 text-accent font-semibold'
                        : 'bg-white border-rule text-ink-secondary hover:border-rule-strong hover:text-ink'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="font-mono tabular-nums text-[11px]">
                        p.{idx + 1} · PDF {pdfPage}
                      </div>
                      <div className="text-[10px] text-ink-muted flex items-center gap-1.5 flex-wrap">
                        {printed >= 1 && <span>Journal p.{printed}</span>}
                        {isCont && <span className="text-sky-700 font-medium">Cont.</span>}
                        {isExtra && <span className="text-indigo-700 font-medium">Added</span>}
                        {maskCount > 0 && (
                          <span className="text-blue-700 font-medium">
                            {maskCount} erased
                          </span>
                        )}
                      </div>
                    </div>
                    {activePages.length > 1 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleExcludePage(pdfPage);
                        }}
                        aria-label={`Remove PDF page ${pdfPage} from ${fileLabel}`}
                        title="Remove this page from this chopped PDF"
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 inline-flex items-center justify-center w-6 h-6 rounded text-ink-muted hover:text-red-700 hover:bg-red-50 transition-all shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}

              {excludedPages.length > 0 && (
                <div className="pt-3 mt-2 border-t border-rule space-y-1">
                  <div className="px-1 text-[10px] font-semibold text-ink-muted uppercase tracking-wide">
                    Removed Pages
                  </div>
                  {excludedPages.map((p) => (
                    <div
                      key={p}
                      className="px-2 py-1.5 rounded border border-dashed border-rule-strong bg-white/70 flex items-center justify-between text-[11px] text-ink-muted"
                    >
                      <span className="font-mono">PDF p. {p}</span>
                      <button
                        type="button"
                        onClick={() => handleRestorePage(p)}
                        className="inline-flex items-center gap-1 text-accent hover:underline font-medium"
                      >
                        <RotateCcw className="w-3 h-3" />
                        Restore
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>

          {/* Center Interactive Chopped PDF Canvas */}
          <div className="min-w-0 min-h-0 flex flex-col">
            <PdfCanvasViewer
              pdfDoc={pdfDoc}
              pdfPage={currentPdfPage}
              totalPdfPages={metadata.totalPdfPages}
              pageOffset={metadata.pageOffset}
              onChangePage={(p) => {
                const idx = activePages.indexOf(p);
                if (idx >= 0) setCurrentIndex(idx);
              }}
              choppedLabel={{
                current: activePages.length > 0 ? currentIndex + 1 : 0,
                total: activePages.length,
                fileLabel,
              }}
              onPrevChopped={() => setCurrentIndex((i) => Math.max(0, i - 1))}
              onNextChopped={() => setCurrentIndex((i) => Math.min(activePages.length - 1, i + 1))}
              eraseRegions={eraseRegions}
              showEraseGuides={showEraseGuides}
              eraseMode={eraseMode}
              onToggleEraseMode={() => setEraseMode((v) => !v)}
              onToggleShowEraseGuides={() => setShowEraseGuides((v) => !v)}
              onAddEraseRegion={handleAddEraseRegion}
              onDeleteEraseRegion={handleDeleteEraseRegion}
              caption={`${fileLabel} · Page ${currentIndex + 1} of ${activePages.length} · Source PDF p. ${currentPdfPage}`}
            />
          </div>

          {/* Right Simple Controls Panel */}
          <aside className="border-t lg:border-t-0 lg:border-l border-rule bg-surface overflow-y-auto workspace-scroll p-4 space-y-5">
            {/* Erase Tool Card */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-ink flex items-center gap-1.5">
                  <Eraser className="w-3.5 h-3.5 text-accent" />
                  Erase Unwanted Parts
                </h3>
                {pageMasks.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearCurrentPageErases}
                    className="text-[11px] font-medium text-red-700 hover:underline"
                  >
                    Clear page
                  </button>
                )}
              </div>
              <p className="text-[11px] text-ink-secondary leading-relaxed">
                Click <strong>Erase Area</strong> and drag over any unwanted content. Erased parts are <strong>permanently removed</strong> from the exported PDF (not just hidden).
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEraseMode((v) => !v)}
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 h-8 px-3 text-xs font-semibold rounded-md border transition-colors ${
                    eraseMode
                      ? 'bg-accent text-white border-accent'
                      : 'bg-surface-subtle text-accent border-accent/30 hover:bg-accent-soft'
                  }`}
                >
                  <Eraser className="w-3.5 h-3.5" />
                  {eraseMode ? 'Stop Erasing' : 'Erase Area'}
                </button>
                {activePages.length > 1 && (
                  <button
                    type="button"
                    onClick={() => handleExcludePage(currentPdfPage)}
                    className="inline-flex items-center justify-center gap-1 h-8 px-2.5 text-xs font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-red-700 hover:border-red-300"
                    title="Drop this entire page from this chopped PDF"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Drop p.
                  </button>
                )}
              </div>

              {!isToc && article && article.continuationPrintedPages.length > 0 && (
                <button
                  type="button"
                  onClick={handleRunCleanup}
                  disabled={detectingCleanup}
                  className="w-full inline-flex items-center justify-center gap-1.5 h-8 px-3 text-xs font-medium rounded-md border border-sky-200 bg-sky-50 text-sky-800 hover:bg-sky-100 disabled:opacity-50"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {detectingCleanup ? 'Scanning…' : 'Auto-clean continuation page'}
                </button>
              )}

              {/* Active masks list on current page */}
              {pageMasks.length > 0 ? (
                <div className="space-y-1.5 pt-1">
                  {pageMasks.map((mask) => (
                    <div
                      key={mask.id}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border border-rule bg-canvas text-[11px]"
                    >
                      <span className="truncate text-ink-secondary">
                        <span
                          className={`font-semibold mr-1 ${
                            mask.source === 'auto' ? 'text-sky-700' : 'text-red-700'
                          }`}
                        >
                          {mask.source === 'auto' ? 'Auto' : 'Manual'}
                        </span>
                        {mask.label || `PDF p. ${mask.pdfPage}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleDeleteEraseRegion(mask.id)}
                        aria-label="Remove erase mask"
                        className="text-ink-muted hover:text-red-700 shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-[11px] text-ink-muted italic">
                  No erased areas on PDF p. {currentPdfPage}.
                </div>
              )}
            </section>

            {/* Add Extra Page / Range Card */}
            <section className="pt-4 border-t border-rule space-y-2.5">
              <h3 className="text-xs font-bold text-ink flex items-center gap-1.5">
                <Plus className="w-3.5 h-3.5 text-accent" />
                Add Extra Pages / Range
              </h3>
              <p className="text-[11px] text-ink-secondary leading-relaxed">
                Need an extra page or range in <strong>{fileLabel}</strong>? Enter pages like <span className="font-mono">63</span> or <span className="font-mono">65-67</span>.
              </p>

              <div className="flex items-center gap-1 p-0.5 rounded-md bg-surface-subtle">
                <button
                  type="button"
                  onClick={() => setRangeMode('printed')}
                  className={`flex-1 py-1 text-[11px] font-medium rounded-sm transition-colors ${
                    rangeMode === 'printed'
                      ? 'bg-white text-accent shadow-2xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  Printed pp
                </button>
                <button
                  type="button"
                  onClick={() => setRangeMode('pdf')}
                  className={`flex-1 py-1 text-[11px] font-medium rounded-sm transition-colors ${
                    rangeMode === 'pdf'
                      ? 'bg-white text-accent shadow-2xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  PDF pp
                </button>
              </div>

              <form onSubmit={handleAddPageRange} className="flex gap-1.5">
                <input
                  type="text"
                  value={rangeInput}
                  onChange={(e) => setRangeInput(e.target.value)}
                  placeholder={rangeMode === 'printed' ? 'e.g. 63 or 65-67' : 'e.g. 68 or 70-72'}
                  aria-label="Add extra page or page range"
                  className="flex-1 min-w-0 h-8 px-2.5 text-xs font-mono rounded-md border border-rule bg-white text-ink"
                />
                <button
                  type="submit"
                  className="h-8 px-3 text-xs font-semibold rounded-md bg-accent text-white hover:bg-accent-hover whitespace-nowrap"
                >
                  Add
                </button>
              </form>
              {rangeFeedback && (
                <div className="text-[11px] text-accent font-medium">{rangeFeedback}</div>
              )}

              {!isToc && article?.extraPdfPages && article.extraPdfPages.length > 0 && (
                <div className="space-y-1 pt-1">
                  <div className="text-[10px] font-semibold text-ink-muted uppercase tracking-wide">
                    Added Extra Pages
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {article.extraPdfPages.map((ep) => (
                      <span
                        key={ep}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-accent-soft text-accent text-[11px] font-mono"
                      >
                        PDF {ep}
                        <button
                          type="button"
                          onClick={() => handleRemoveExtraPage(ep)}
                          aria-label={`Remove added PDF page ${ep}`}
                          className="hover:text-red-700"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </section>

            {/* Main Printed Range Quick Adjust (Articles only) */}
            {!isToc && !isMatter && article && (
              <section className="pt-4 border-t border-rule space-y-2.5">
                <h3 className="text-xs font-bold text-ink">Main Body Range</h3>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label
                      htmlFor="modal-start"
                      className="block text-[10px] font-medium text-ink-secondary mb-0.5"
                    >
                      Printed start
                    </label>
                    <input
                      id="modal-start"
                      type="number"
                      min={1}
                      max={metadata.totalPdfPages}
                      value={article.printedStart}
                      onChange={(e) => {
                        const v = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(v) && v >= 1) {
                          onUpdateArticle({
                            ...article,
                            printedStart: v,
                            printedEnd: Math.max(v, article.printedEnd),
                          });
                        }
                      }}
                      className="w-full h-8 px-2 text-xs font-mono tabular-nums rounded-md border border-rule bg-white text-ink"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="modal-end"
                      className="block text-[10px] font-medium text-ink-secondary mb-0.5"
                    >
                      Printed end
                    </label>
                    <input
                      id="modal-end"
                      type="number"
                      min={article.printedStart}
                      max={metadata.totalPdfPages}
                      value={article.printedEnd}
                      onChange={(e) => {
                        const v = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(v) && v >= article.printedStart) {
                          onUpdateArticle({ ...article, printedEnd: v });
                        }
                      }}
                      className="w-full h-8 px-2 text-xs font-mono tabular-nums rounded-md border border-rule bg-white text-ink"
                    />
                  </div>
                </div>
                <div className="text-[11px] text-ink-muted">
                  Offset +{metadata.pageOffset} → PDF {article.printedStart + metadata.pageOffset}–
                  {article.printedEnd + metadata.pageOffset}
                </div>
              </section>
            )}
            {/* Article Details & Metadata */}
            {!isToc && article && (
              <section className="pt-4 border-t border-rule space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-bold text-ink">
                    {article.entryType === 'cover'
                      ? 'Cover Pages Details'
                      : article.entryType === 'back'
                        ? 'Back Pages Details'
                        : 'Article Details'}
                  </h3>
                  {onDeleteArticle && (
                    <button
                      type="button"
                      onClick={() => onDeleteArticle(article.id)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-muted hover:text-red-700"
                    >
                      <Trash2 className="w-3 h-3" />
                      Remove
                    </button>
                  )}
                </div>
                <div className="space-y-2">
                  <div>
                    <label
                      htmlFor="modal-title-zh"
                      className="block text-[10px] font-medium text-ink-secondary mb-0.5"
                    >
                      Chinese title
                    </label>
                    <input
                      id="modal-title-zh"
                      type="text"
                      value={article.titleZh}
                      onChange={(e) => onUpdateArticle({ ...article, titleZh: e.target.value })}
                      className="w-full h-8 px-2 text-xs font-cjk-serif rounded-md border border-rule bg-white text-ink"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="modal-authors"
                      className="block text-[10px] font-medium text-ink-secondary mb-0.5"
                    >
                      Authors
                    </label>
                    <input
                      id="modal-authors"
                      type="text"
                      value={authorsText}
                      onChange={(e) => setAuthorsText(e.target.value)}
                      onBlur={() => {
                        const list = authorsText
                          .split(/[,，;；]+/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        onUpdateArticle({ ...article, authorsZh: list });
                      }}
                      className="w-full h-8 px-2 text-xs rounded-md border border-rule bg-white text-ink"
                    />
                  </div>
                </div>
              </section>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
