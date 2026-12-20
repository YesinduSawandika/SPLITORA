import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Eraser, Eye, EyeOff, Maximize2, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { LoadedPdfHandle } from '../lib/pdfClient';
import { renderPdfPageToCanvas } from '../lib/pdfClient';
import type { EraseRegion } from '../lib/types';

interface PdfCanvasViewerProps {
  pdfDoc: LoadedPdfHandle | null;
  pdfPage: number;
  totalPdfPages: number;
  pageOffset: number;
  onChangePage: (page: number) => void;
  quickJumps?: Array<{ label: string; pdfPage: number }>;
  compact?: boolean;
  caption?: string;
  /** Optional erase mask rectangles belonging to the currently displayed pdfPage */
  eraseRegions?: EraseRegion[];
  /** When true, show dashed guides & delete buttons; when false, show pure whiteout final output */
  showEraseGuides?: boolean;
  /** Interactive drag-to-erase mode */
  eraseMode?: boolean;
  onToggleEraseMode?: () => void;
  onToggleShowEraseGuides?: () => void;
  onAddEraseRegion?: (region: Omit<EraseRegion, 'id'>) => void;
  onDeleteEraseRegion?: (id: string) => void;
  onOpenFullPreview?: () => void;
  /** Override page counter display for chopped PDF mode (e.g. "1 / 8") */
  choppedLabel?: { current: number; total: number; fileLabel: string };
  onPrevChopped?: () => void;
  onNextChopped?: () => void;
}

interface DraftRect {
  startX: number;
  startY: number;
  currX: number;
  currY: number;
}

export function PdfCanvasViewer({
  pdfDoc,
  pdfPage,
  totalPdfPages,
  pageOffset,
  onChangePage,
  quickJumps = [],
  compact = false,
  caption,
  eraseRegions = [],
  showEraseGuides = true,
  eraseMode = false,
  onToggleEraseMode,
  onToggleShowEraseGuides,
  onAddEraseRegion,
  onDeleteEraseRegion,
  onOpenFullPreview,
  choppedLabel,
  onPrevChopped,
  onNextChopped,
}: PdfCanvasViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [pageInput, setPageInput] = useState(String(pdfPage));
  const [containerWidth, setContainerWidth] = useState(compact ? 420 : 640);
  const [draftRect, setDraftRect] = useState<DraftRect | null>(null);

  useEffect(() => {
    setPageInput(String(pdfPage));
  }, [pdfPage]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const next = Math.max(240, Math.floor(el.clientWidth - 28));
      setContainerWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!pdfDoc || !canvasRef.current) return;

    if (renderTaskRef.current) {
      renderTaskRef.current.cancel();
      renderTaskRef.current = null;
    }

    const targetW = Math.min(1200, Math.round(containerWidth * zoom));
    setRendering(true);
    setRenderError('');

    renderPdfPageToCanvas(pdfDoc, pdfPage, canvasRef.current, targetW, (task) => {
      renderTaskRef.current = task;
    })
      .catch((err) => {
        const name = err instanceof Error ? err.name : '';
        const msg = err instanceof Error ? err.message : 'Unable to render page.';
        if (cancelled || name === 'RenderingCancelledException' || /cancel/i.test(msg)) {
          return;
        }
        setRenderError(msg);
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
        renderTaskRef.current = null;
      }
    };
  }, [pdfDoc, pdfPage, containerWidth, zoom]);

  const printedPage = pdfPage - pageOffset;
  const pageMasks = eraseRegions.filter((r) => r.pdfPage === pdfPage);

  const commitPageInput = () => {
    const num = Number.parseInt(pageInput, 10);
    if (Number.isFinite(num) && num >= 1 && num <= totalPdfPages) {
      onChangePage(num);
    } else {
      setPageInput(String(pdfPage));
    }
  };

  const getRelativePoint = (clientX: number, clientY: number) => {
    const el = overlayRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!eraseMode || !onAddEraseRegion) return;
    if (e.button !== 0) return;
    const pt = getRelativePoint(e.clientX, e.clientY);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraftRect({ startX: pt.x, startY: pt.y, currX: pt.x, currY: pt.y });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draftRect) return;
    const pt = getRelativePoint(e.clientX, e.clientY);
    if (!pt) return;
    setDraftRect((prev) => (prev ? { ...prev, currX: pt.x, currY: pt.y } : null));
  };

  const handlePointerUp = () => {
    if (!draftRect || !onAddEraseRegion) {
      setDraftRect(null);
      return;
    }
    const x = Math.min(draftRect.startX, draftRect.currX);
    const y = Math.min(draftRect.startY, draftRect.currY);
    const width = Math.abs(draftRect.currX - draftRect.startX);
    const height = Math.abs(draftRect.currY - draftRect.startY);
    setDraftRect(null);

    if (width >= 0.015 && height >= 0.012) {
      onAddEraseRegion({
        pdfPage,
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        width: Number(width.toFixed(4)),
        height: Number(height.toFixed(4)),
        source: 'manual',
        label: `Manual erase (PDF p. ${pdfPage})`,
      });
    }
  };

  const previewDraftStyle = draftRect
    ? {
        left: `${Math.min(draftRect.startX, draftRect.currX) * 100}%`,
        top: `${Math.min(draftRect.startY, draftRect.currY) * 100}%`,
        width: `${Math.abs(draftRect.currX - draftRect.startX) * 100}%`,
        height: `${Math.abs(draftRect.currY - draftRect.startY) * 100}%`,
      }
    : null;

  return (
    <div className="flex flex-col h-full min-h-0 bg-surface">
      {/* Viewer control strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-rule bg-surface shrink-0">
        <div className="flex items-center gap-1.5">
          {choppedLabel && onPrevChopped && onNextChopped ? (
            <>
              <button
                type="button"
                onClick={onPrevChopped}
                disabled={choppedLabel.current <= 1}
                aria-label="Previous chopped page"
                className="inline-flex items-center justify-center w-8 h-8 rounded-md border border-rule text-ink-secondary hover:bg-surface-subtle hover:text-accent disabled:opacity-40 disabled:pointer-events-none transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="px-2 text-xs font-mono tabular-nums text-ink font-medium whitespace-nowrap">
                {choppedLabel.current} / {choppedLabel.total}
              </span>
              <button
                type="button"
                onClick={onNextChopped}
                disabled={choppedLabel.current >= choppedLabel.total}
                aria-label="Next chopped page"
                className="inline-flex items-center justify-center w-8 h-8 rounded-md border border-rule text-ink-secondary hover:bg-surface-subtle hover:text-accent disabled:opacity-40 disabled:pointer-events-none transition-colors"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
              <span className="text-[11px] font-mono tabular-nums text-ink-muted pl-1 whitespace-nowrap">
                (PDF p. {pdfPage})
              </span>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => onChangePage(Math.max(1, pdfPage - 1))}
                disabled={pdfPage <= 1}
                aria-label="Previous PDF page"
                className="inline-flex items-center justify-center w-8 h-8 rounded-md border border-rule text-ink-secondary hover:bg-surface-subtle hover:text-accent disabled:opacity-40 disabled:pointer-events-none transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  commitPageInput();
                }}
                className="flex items-center gap-1.5 text-xs font-mono tabular-nums text-ink-secondary"
              >
                <label htmlFor="pdf-page-jump" className="sr-only">
                  PDF page number
                </label>
                <input
                  id="pdf-page-jump"
                  type="text"
                  inputMode="numeric"
                  value={pageInput}
                  onChange={(e) => setPageInput(e.target.value)}
                  onBlur={commitPageInput}
                  className="w-12 h-8 px-1.5 text-center rounded-md border border-rule bg-white text-ink text-xs font-mono tabular-nums"
                />
                <span className="text-ink-muted whitespace-nowrap">/ {totalPdfPages}</span>
              </form>

              <button
                type="button"
                onClick={() => onChangePage(Math.min(totalPdfPages, pdfPage + 1))}
                disabled={pdfPage >= totalPdfPages}
                aria-label="Next PDF page"
                className="inline-flex items-center justify-center w-8 h-8 rounded-md border border-rule text-ink-secondary hover:bg-surface-subtle hover:text-accent disabled:opacity-40 disabled:pointer-events-none transition-colors"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {!choppedLabel && (
            <span className="text-[11px] font-mono tabular-nums text-ink-muted whitespace-nowrap hidden sm:inline mr-1">
              {printedPage >= 1 ? `Journal p. ${printedPage}` : 'Front matter'}
            </span>
          )}

          {onToggleEraseMode && (
            <button
              type="button"
              onClick={onToggleEraseMode}
              title={eraseMode ? 'Stop drawing erase boxes' : 'Draw a box to erase unwanted text/parts'}
              className={`inline-flex items-center gap-1 h-7 px-2.5 text-[11px] font-semibold rounded-md border transition-colors whitespace-nowrap ${
                eraseMode
                  ? 'bg-accent text-white border-accent'
                  : 'bg-white border-rule text-ink-secondary hover:text-accent hover:border-accent/50 hover:bg-surface-subtle'
              }`}
            >
              <Eraser className="w-3.5 h-3.5" />
              {eraseMode ? 'Drawing Erase' : 'Erase Area'}
            </button>
          )}

          {onToggleShowEraseGuides && pageMasks.length > 0 && (
            <button
              type="button"
              onClick={onToggleShowEraseGuides}
              title={showEraseGuides ? 'Preview clean final whiteout output' : 'Show dashed erase guides'}
              className="inline-flex items-center gap-1 h-7 px-2 text-[11px] font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-accent hover:bg-surface-subtle transition-colors whitespace-nowrap"
            >
              {showEraseGuides ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              {showEraseGuides ? 'Guides' : 'Final'}
            </button>
          )}

          {onOpenFullPreview && (
            <button
              type="button"
              onClick={onOpenFullPreview}
              aria-label="Open full chopped PDF preview"
              title="Open full chopped PDF preview & erase tool"
              className="inline-flex items-center gap-1 h-7 px-2 text-[11px] font-medium rounded-md border border-rule bg-white text-accent hover:bg-accent-soft transition-colors whitespace-nowrap"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Expand</span>
            </button>
          )}

          <div className="flex items-center gap-0.5 pl-0.5">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.75, Number((z - 0.15).toFixed(2))))}
              aria-label="Zoom out page preview"
              className="inline-flex items-center justify-center w-7 h-7 rounded-md text-ink-secondary hover:bg-surface-subtle hover:text-accent transition-colors"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.0, Number((z + 0.15).toFixed(2))))}
              aria-label="Zoom in page preview"
              className="inline-flex items-center justify-center w-7 h-7 rounded-md text-ink-secondary hover:bg-surface-subtle hover:text-accent transition-colors"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Erase mode helper hint */}
      {eraseMode && (
        <div className="px-3.5 py-1.5 bg-accent-soft border-b border-accent/25 text-[11px] font-medium text-accent flex items-center justify-between gap-2 shrink-0">
          <span>Drag a box over any unwanted content — it will be permanently removed from the exported PDF.</span>
          {onToggleEraseMode && (
            <button
              type="button"
              onClick={onToggleEraseMode}
              className="font-semibold underline underline-offset-2 whitespace-nowrap"
            >
              Done
            </button>
          )}
        </div>
      )}

      {/* Quick jump row */}
      {quickJumps.length > 0 && (
        <div className="flex items-center gap-1.5 px-3.5 py-2 border-b border-rule bg-surface-subtle/60 overflow-x-auto shrink-0">
          {quickJumps.map((jump) => {
            const active = jump.pdfPage === pdfPage;
            return (
              <button
                key={`${jump.label}-${jump.pdfPage}`}
                type="button"
                onClick={() => onChangePage(jump.pdfPage)}
                className={`px-2.5 py-1 text-xs rounded-md whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-accent text-white font-medium'
                    : 'bg-white border border-rule text-ink-secondary hover:text-accent hover:border-accent/40'
                }`}
              >
                {jump.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Rendered PDF page surface with live erase mask overlay */}
      <div
        ref={containerRef}
        className={`flex-1 overflow-auto workspace-scroll bg-[#E3ECF7] p-3.5 flex flex-col items-center ${
          compact ? 'min-h-[180px]' : 'min-h-[300px]'
        }`}
      >
        {caption && (
          <div className="w-full max-w-full mb-2 text-[11px] font-medium text-ink-secondary text-center">
            {caption}
          </div>
        )}
        {renderError ? (
          <div className="my-auto p-4 text-center text-sm text-red-700 bg-red-50 border border-red-200 rounded-md max-w-xs">
            {renderError}
          </div>
        ) : (
          <div className="relative bg-white border border-rule-strong rounded-xs overflow-hidden shadow-sm shrink-0">
            <canvas ref={canvasRef} className="block max-w-none" aria-label={`PDF page ${pdfPage}`} />

            {/* Interactive overlay for displaying and drawing erase masks */}
            <div
              ref={overlayRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={() => setDraftRect(null)}
              className={`absolute inset-0 ${eraseMode ? 'cursor-crosshair touch-none' : 'pointer-events-none'}`}
            >
              {pageMasks.map((mask) => (
                <div
                  key={mask.id}
                  style={{
                    left: `${mask.x * 100}%`,
                    top: `${mask.y * 100}%`,
                    width: `${mask.width * 100}%`,
                    height: `${mask.height * 100}%`,
                  }}
                  className={
                    showEraseGuides
                      ? mask.source === 'auto'
                        ? 'absolute bg-white/88 border border-dashed border-[#0284C7] pointer-events-auto group'
                        : 'absolute bg-white/88 border border-dashed border-[#DC2626] pointer-events-auto group'
                      : 'absolute bg-white pointer-events-none'
                  }
                >
                  {showEraseGuides && (
                    <div className="flex items-start justify-between p-1.5 gap-1">
                      <span
                        className={`text-[10px] font-medium px-1.5 py-0.5 rounded shadow-2xs truncate ${
                          mask.source === 'auto'
                            ? 'bg-sky-50 text-sky-800 border border-sky-200'
                            : 'bg-red-50 text-red-700 border border-red-200'
                        }`}
                      >
                        {mask.source === 'auto' ? 'Auto-cleaned' : 'Erased'}
                      </span>
                      {onDeleteEraseRegion && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteEraseRegion(mask.id);
                          }}
                          aria-label="Restore erased area"
                          title="Restore this erased area"
                          className="inline-flex items-center justify-center w-5 h-5 rounded bg-white border border-rule-strong text-ink-secondary hover:text-red-700 hover:border-red-300 shadow-2xs shrink-0"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {previewDraftStyle && (
                <div
                  style={previewDraftStyle}
                  className="absolute bg-blue-500/15 border-2 border-dashed border-accent pointer-events-none"
                />
              )}
            </div>

            {rendering && (
              <div className="absolute inset-0 bg-white/60 flex items-center justify-center pointer-events-none">
                <span className="text-xs font-medium text-accent bg-white px-2.5 py-1 rounded border border-rule shadow-xs">
                  Rendering p. {pdfPage}…
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
