import { AlertTriangle, CheckCircle2, ArrowRight } from 'lucide-react';
import { buildArticlePdfPageList, isFrontOrBackEntry } from '../lib/pdfAnalysis';
import type { ArticleRecord, ContinuationLink, CoverageAudit, JournalMetadata } from '../lib/types';

interface CoverageMapViewProps {
  articles: ArticleRecord[];
  metadata: JournalMetadata;
  audit: CoverageAudit;
  continuations: ContinuationLink[];
  selectedPdfPage: number;
  onJumpToPdfPage: (pdfPage: number, ownerArticleId?: string) => void;
}

export function CoverageMapView({
  articles,
  metadata,
  audit,
  continuations,
  selectedPdfPage,
  onJumpToPdfPage,
}: CoverageMapViewProps) {
  const frontSet = new Set(metadata.frontMatterPdfPages);
  const backSet = new Set(metadata.backMatterPdfPages);
  const sharedSet = new Set<number>();
  for (const art of articles) {
    for (const cp of art.sharedContinuationPages) {
      sharedSet.add(cp + metadata.pageOffset);
    }
  }

  const contentArticles = articles.filter((a) => !isFrontOrBackEntry(a));
  const matterEntries = articles.filter((a) => isFrontOrBackEntry(a));

  const cells = Array.from({ length: metadata.totalPdfPages }, (_, idx) => {
    const pdfPage = idx + 1;
    const printedPage = pdfPage - metadata.pageOffset;
    const owners = contentArticles.filter(
      (a) => printedPage >= a.printedStart && printedPage <= a.printedEnd,
    );
    const matterOwner = matterEntries.find((m) =>
      buildArticlePdfPageList(m, metadata.pageOffset, metadata.totalPdfPages, false).includes(pdfPage),
    );
    const contOwners = contentArticles.filter((a) =>
      a.continuationPrintedPages.includes(printedPage),
    );
    const isFront = frontSet.has(pdfPage);
    const isBack = backSet.has(pdfPage);
    const isShared = sharedSet.has(pdfPage);
    const isOverlap = owners.length > 1;
    const isGap = owners.length === 0 && !isFront && !isBack;

    let style = 'bg-accent-soft text-accent border-accent/25 hover:border-accent';
    let label = `PDF ${pdfPage} · Printed ${printedPage} · A${owners[0]?.index ?? '?'}`;

    if (isOverlap) {
      style = 'bg-red-100 text-red-900 border-red-400 hover:border-red-600';
      label = `PDF ${pdfPage} · Overlap: ${owners.map((o) => `A${o.index}`).join(', ')}`;
    } else if (isGap) {
      style = 'bg-red-50 text-red-800 border-red-300 border-dashed hover:border-red-500';
      label = `PDF ${pdfPage} · Unassigned page gap`;
    } else if (isShared || contOwners.length > 0) {
      style = 'bg-sky-100 text-sky-900 border-sky-400 hover:border-sky-600';
      label = `PDF ${pdfPage} · Printed ${printedPage} · Main: A${owners[0]?.index ?? '—'} · Continuation of ${contOwners.map((c) => `A${c.index}`).join(', ')}`;
    } else if (matterOwner) {
      style = 'bg-indigo-50 text-indigo-800 border-indigo-200 hover:border-indigo-400';
      label = `PDF ${pdfPage} · ${matterOwner.entryType === 'cover' ? 'Cover Pages' : 'Back Pages'} · A${matterOwner.index}`;
    } else if (isFront) {
      style = 'bg-surface-subtle text-ink-secondary border-rule hover:border-rule-strong';
      label = `PDF ${pdfPage} · TOC.pdf`;
    } else if (isBack) {
      style = 'bg-surface-subtle text-ink-muted border-rule hover:border-rule-strong';
      label = `PDF ${pdfPage} · Back matter`;
    }

    return {
      pdfPage,
      printedPage,
      primaryOwner: owners[0] || matterOwner || contOwners[0] || null,
      isSelected: pdfPage === selectedPdfPage,
      style,
      label,
      ownerBadge:
        owners[0] !== undefined
          ? `A${owners[0].index}`
          : matterOwner
            ? `A${matterOwner.index}`
            : metadata.tocPdfPages.includes(pdfPage)
              ? 'TOC'
              : pdfPage <= metadata.pageOffset
                ? 'FM'
                : 'BM',
    };
  });

  return (
    <div className="p-5 space-y-6 overflow-y-auto workspace-scroll h-full">
      {/* Audit summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 pb-5 border-b border-rule">
        <div>
          <div className="text-xs text-ink-muted">Total PDF pages</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-ink mt-1">
            {metadata.totalPdfPages}
          </div>
          <div className="text-xs text-ink-secondary mt-0.5 tabular-nums">
            Offset +{metadata.pageOffset}
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-muted">Articles extracted</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-ink mt-1">
            {contentArticles.length}
          </div>
          <div className="text-xs text-ink-secondary mt-0.5 tabular-nums">
            {metadata.expectedArticleCount
              ? `Journal parameter: ${metadata.expectedArticleCount}`
              : 'Matches TOC count'}
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-muted">Missing content pages</div>
          <div
            className={`text-2xl font-semibold font-mono tabular-nums mt-1 ${
              audit.missingContentPdfPages.length === 0 ? 'text-accent' : 'text-red-700'
            }`}
          >
            {audit.missingContentPdfPages.length}
          </div>
          <div className="text-xs text-ink-secondary mt-0.5">
            {audit.missingContentPdfPages.length === 0 ? 'Complete coverage' : 'Inspect dashed cells'}
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-muted">Continuation links</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-ink mt-1">
            {continuations.length}
          </div>
          <div className="text-xs text-ink-secondary mt-0.5">
            {audit.unresolvedContinuations.length === 0 ? 'All linked' : `${audit.unresolvedContinuations.length} unresolved`}
          </div>
        </div>
      </div>

      {/* Interactive page map */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-ink">Page-by-Page Allocation Map</h2>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-ink-secondary">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-surface-subtle border border-rule-strong" />
              Front / Back
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-accent-soft border border-accent/50" />
              Article Body
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-sky-100 border border-sky-500" />
              Shared Continuation
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-red-50 border border-red-400 border-dashed" />
              Gap / Overlap
            </span>
          </div>
        </div>

        <div className="grid grid-cols-[repeat(auto-fill,minmax(44px,1fr))] gap-1.5">
          {cells.map((cell) => (
            <button
              key={cell.pdfPage}
              type="button"
              title={cell.label}
              aria-label={cell.label}
              onClick={() => onJumpToPdfPage(cell.pdfPage, cell.primaryOwner?.id)}
              className={`h-11 rounded-sm border text-center flex flex-col items-center justify-center transition-colors ${cell.style} ${
                cell.isSelected ? 'ring-2 ring-ink ring-offset-1' : ''
              }`}
            >
              <span className="text-[11px] font-mono font-semibold tabular-nums leading-none">
                {cell.pdfPage}
              </span>
              <span className="text-[9px] font-mono tabular-nums opacity-75 leading-none mt-1">
                {cell.ownerBadge}
              </span>
            </button>
          ))}
        </div>
      </section>

      {/* Continuation markers section */}
      <section className="pt-4 border-t border-rule space-y-2.5">
        <h2 className="text-sm font-semibold text-ink">Split Continuation Markers (下转 / 上接)</h2>
        {continuations.length === 0 ? (
          <p className="text-xs text-ink-muted">
            No split continuation markers were detected in this PDF. Every article occupies a single contiguous page span.
          </p>
        ) : (
          <div className="divide-y divide-rule border border-rule rounded-md bg-white">
            {continuations.map((link) => {
              const owner = contentArticles.find(
                (a) => link.fromPrintedPage >= a.printedStart && link.fromPrintedPage <= a.printedEnd,
              );
              const host = contentArticles.find(
                (a) =>
                  a.id !== owner?.id &&
                  link.toPrintedPage >= a.printedStart &&
                  link.toPrintedPage <= a.printedEnd,
              );
              return (
                <div
                  key={`${link.fromPrintedPage}-${link.toPrintedPage}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 font-mono tabular-nums text-ink font-medium">
                      <span>Printed p. {link.fromPrintedPage}</span>
                      <ArrowRight className="w-3.5 h-3.5 text-ink-muted" />
                      <span>Printed p. {link.toPrintedPage}</span>
                      <span className="text-sky-700 font-sans font-normal">{link.rawText}</span>
                    </div>
                    <div className="text-ink-secondary mt-0.5 truncate">
                      {owner ? (
                        <>
                          Appended to <span className="font-semibold text-accent">A{owner.index}</span>{' '}
                          <span className="font-cjk-serif">{owner.titleZh}</span>
                          {host && (
                            <span className="text-ink-muted"> (shared page inside A{host.index})</span>
                          )}
                        </>
                      ) : (
                        <span className="text-red-700">No owning article matched printed page {link.fromPrintedPage}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onJumpToPdfPage(link.fromPrintedPage + metadata.pageOffset, owner?.id)}
                      className="px-2.5 py-1 rounded border border-rule text-ink-secondary hover:text-ink hover:bg-surface-subtle transition-colors whitespace-nowrap"
                    >
                      View p. {link.fromPrintedPage}
                    </button>
                    <button
                      type="button"
                      onClick={() => onJumpToPdfPage(link.toPrintedPage + metadata.pageOffset, owner?.id)}
                      className="px-2.5 py-1 rounded border border-sky-300 bg-sky-50 text-sky-900 hover:bg-sky-100 transition-colors whitespace-nowrap"
                    >
                      View p. {link.toPrintedPage}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Integrity checks list */}
      <section className="pt-4 border-t border-rule space-y-2">
        <h2 className="text-sm font-semibold text-ink">Coverage Checks</h2>
        <div className="space-y-1.5 text-xs">
          <div className="flex items-center gap-2 text-ink-secondary">
            {audit.hasZeroMissingPages ? (
              <CheckCircle2 className="w-4 h-4 text-accent shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-700 shrink-0" />
            )}
            <span>
              {audit.hasZeroMissingPages
                ? 'Every content page between front matter and back cover is assigned to an article.'
                : `Missing content PDF pages: ${audit.missingContentPdfPages.join(', ')}.`}
            </span>
          </div>
          <div className="flex items-center gap-2 text-ink-secondary">
            {audit.overlappingPdfPages.length === 0 ? (
              <CheckCircle2 className="w-4 h-4 text-accent shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-700 shrink-0" />
            )}
            <span>
              {audit.overlappingPdfPages.length === 0
                ? 'No overlapping main article page ranges detected.'
                : `Overlapping PDF pages: ${audit.overlappingPdfPages.map((o) => `${o.pdfPage} (#${o.articleIndices.join(', #')})`).join('; ')}.`}
            </span>
          </div>
          <div className="flex items-center gap-2 text-ink-secondary">
            {audit.codeLengthMismatches.length === 0 ? (
              <CheckCircle2 className="w-4 h-4 text-accent shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            )}
            <span>
              {audit.codeLengthMismatches.length === 0
                ? 'All extracted body page counts match their printed Article ID (文章编号).'
                : `Article ID length discrepancy on #${audit.codeLengthMismatches.map((m) => `${m.index} (expected ${m.expected}, got ${m.actual})`).join(', #')}.`}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}
