import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileSpreadsheet,
  FileUp,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Upload,
} from 'lucide-react';
import { PDFDocument } from 'pdf-lib';
import {
  attachCoverAndBackEntries,
  auditCoverage,
  buildArticleFilename,
  buildArticlePdfPageList,
  buildArticleShortName,
  buildManifestCsv,
  buildTocPdfFilename,
  extractContinuationLinks,
  extractJournalMetadataLocal,
  findLastContentPdfPage,
  formatPageRanges,
  inferPageOffset,
  isFrontOrBackEntry,
  mergeBilingualTocEntries,
  normalizeFounderText,
  normalizeTocPages,
  parseChineseTocText,
  parseEnglishTocText,
  reconcileArticles,
} from './lib/pdfAnalysis';
import {
  autoDetectEraseRegionsForArticles,
  closePdfDocument,
  exportArticlesZip,
  extractSingleArticlePdf,
  extractTocPdf,
  openPdfDocument,
  scanAllPageDigests,
  triggerBlobDownload,
  type LoadedPdfHandle,
} from './lib/pdfClient';
import type {
  ArticleRecord,
  ContinuationLink,
  EraseRegion,
  JournalMetadata,
  PageTextDigest,
} from './lib/types';
import { PdfCanvasViewer } from './components/PdfCanvasViewer';
import { CoverageMapView } from './components/CoverageMapView';
import { TocViewer } from './components/TocViewer';
import { ChoppedPreviewModal, type PreviewTarget } from './components/ChoppedPreviewModal';
import { SplitoraLogo } from './components/SplitoraLogo';

type ActiveTab = 'articles' | 'toc' | 'coverage';
type FilterMode = 'all' | 'selected' | 'continuations' | 'issues';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function App() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [pdfDoc, setPdfDoc] = useState<LoadedPdfHandle | null>(null);
  const [digests, setDigests] = useState<PageTextDigest[]>([]);
  const [fileName, setFileName] = useState('');
  const [fileSize, setFileSize] = useState(0);

  const [metadata, setMetadata] = useState<JournalMetadata | null>(null);
  const [articles, setArticles] = useState<ArticleRecord[]>([]);
  const [continuations, setContinuations] = useState<ContinuationLink[]>([]);
  const [rawTocText, setRawTocText] = useState('');
  const [analysisSource, setAnalysisSource] = useState<'local' | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('articles');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [includeContinuations, setIncludeContinuations] = useState(true);
  const [autoCleanContinuations, setAutoCleanContinuations] = useState(true);
  const [includeToc, setIncludeToc] = useState(true);
  const [tocEraseRegions, setTocEraseRegions] = useState<EraseRegion[]>([]);
  const [tocExcludedPdfPages, setTocExcludedPdfPages] = useState<number[]>([]);
  const [filenamePrefix, setFilenamePrefix] = useState('');

  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [previewPdfPage, setPreviewPdfPage] = useState(1);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [sideEraseMode, setSideEraseMode] = useState(false);
  const [sideShowGuides, setSideShowGuides] = useState(true);

  const [loadingStage, setLoadingStage] = useState<string | null>(null);
  const [progressText, setProgressText] = useState('');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [exportState, setExportState] = useState<{ busy: boolean; message: string }>({
    busy: false,
    message: '',
  });
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadingToc, setDownloadingToc] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  // Recompute coverage audit whenever articles or metadata change
  const audit = useMemo(() => {
    if (!metadata) return null;
    return auditCoverage(articles, metadata, continuations);
  }, [articles, metadata, continuations]);

  const selectedArticle = useMemo(
    () => articles.find((a) => a.id === selectedArticleId) || null,
    [articles, selectedArticleId],
  );

  // Clean up previous pdfjs document instance on unmount / reload
  useEffect(() => {
    return () => {
      void closePdfDocument(pdfDoc);
    };
  }, [pdfDoc]);

  const buildFrontBackMatter = useCallback(
    (pageOffset: number, allDigests: PageTextDigest[], totalPages: number) => {
      const frontMatterPdfPages: number[] = [];
      for (let p = 1; p <= Math.min(pageOffset, totalPages); p++) {
        frontMatterPdfPages.push(p);
      }
      const lastContent = findLastContentPdfPage(allDigests, pageOffset, totalPages);
      const backMatterPdfPages: number[] = [];
      for (let p = lastContent + 1; p <= totalPages; p++) {
        backMatterPdfPages.push(p);
      }
      return { frontMatterPdfPages, backMatterPdfPages };
    },
    [],
  );

  const applyLocalTextScan = useCallback(
    async (
      loadedDoc: LoadedPdfHandle | null,
      allDigests: PageTextDigest[],
      totalPages: number,
      tocCandidatePages: number[],
      name: string,
      currentOffset?: number,
    ) => {
      const offset = currentOffset ?? inferPageOffset(allDigests);
      const links = extractContinuationLinks(allDigests, offset);
      const zhTocDigest =
        allDigests.find((d) => d.hasChineseTocHeader) ||
        allDigests.find((d) => tocCandidatePages.includes(d.pdfPage));
      const enTocDigest = allDigests.find((d) => d.hasEnglishTocHeader);

      const tocTextDisplay = tocCandidatePages
        .map((p) => {
          const txt = allDigests.find((d) => d.pdfPage === p)?.text || '';
          return `--- PDF Page ${p} ---\n${normalizeFounderText(txt)}`;
        })
        .join('\n\n');

      const zhEntries = parseChineseTocText(
        zhTocDigest?.text || tocCandidatePages.map((p) => allDigests.find((d) => d.pdfPage === p)?.text || '').join('\n'),
      );
      const enEntries = enTocDigest ? parseEnglishTocText(enTocDigest.text) : [];
      const mergedEntries = mergeBilingualTocEntries(zhEntries, enEntries);

      // If TOC text parsing yields fewer than 2 entries (e.g. image-only TOC), fall back to article-start signals
      const seedEntries =
        mergedEntries.length >= 2
          ? mergedEntries
          : allDigests
              .filter((d) => d.pdfPage > offset && d.hasArticleStartSignals)
              .map((d, idx) => ({
                index: idx + 1,
                titleZh: `Article ${idx + 1} (review title from PDF p. ${d.pdfPage})`,
                titleEn: '',
                authorsZh: [] as string[],
                authorsEn: [] as string[],
                printedStart: d.pdfPage - offset,
              }));

      const reconciled = reconcileArticles(seedEntries, allDigests, offset, totalPages, links);
      const { frontMatterPdfPages, backMatterPdfPages } = buildFrontBackMatter(
        offset,
        allDigests,
        totalPages,
      );
      const localMeta = extractJournalMetadataLocal(allDigests, tocCandidatePages, name);

      setContinuations(links);
      setRawTocText(tocTextDisplay);
      setMetadata({
        titleZh: localMeta.titleZh,
        titleEn: localMeta.titleEn,
        volume: localMeta.volume,
        issue: localMeta.issue,
        publishDate: localMeta.publishDate,
        issn: localMeta.issn,
        cn: localMeta.cn,
        totalPdfPages: totalPages,
        pageOffset: offset,
        tocPdfPages: tocCandidatePages,
        frontMatterPdfPages,
        backMatterPdfPages,
        expectedArticleCount: localMeta.expectedArticleCount,
        expectedPrintedPages: localMeta.expectedPrintedPages,
      });

      const withMatter = attachCoverAndBackEntries(reconciled, {
        frontMatterPdfPages,
        backMatterPdfPages,
        tocPdfPages: tocCandidatePages,
        pageOffset: offset,
        totalPdfPages: totalPages,
      });

      const finalArticles = loadedDoc
        ? await autoDetectEraseRegionsForArticles(loadedDoc, withMatter, offset)
        : withMatter;

      setArticles(finalArticles);
      setAnalysisSource('local');

      if (finalArticles.length > 0) {
        setSelectedArticleId(finalArticles[0].id);
        setPreviewPdfPage(
          tocCandidatePages[0] ||
            finalArticles[0].explicitPdfPages?.[0] ||
            Math.min(totalPages, finalArticles[0].printedStart + offset),
        );
      } else {
        setPreviewPdfPage(tocCandidatePages[0] || 1);
      }

      const autoCleanCount = finalArticles.reduce(
        (sum, a) => sum + (a.eraseRegions?.filter((r) => r.source === 'auto').length || 0),
        0,
      );
      return {
        totalFiles: finalArticles.length,
        articleCount: reconciled.length,
        autoCleanCount,
        hasCover: finalArticles.some((a) => a.entryType === 'cover'),
        hasBack: finalArticles.some((a) => a.entryType === 'back'),
      };
    },
    [buildFrontBackMatter],
  );

  const loadPdfBytes = useCallback(
    async (bytes: Uint8Array, name: string) => {
      setErrorBanner(null);
      setLoadingStage('Opening PDF document…');
      setProgressText(formatBytes(bytes.byteLength));
      setActiveTab('articles');
      setFilterMode('all');
      setSearchQuery('');
      setTocEraseRegions([]);
      setTocExcludedPdfPages([]);
      setPreviewTarget(null);

      try {
        const doc = await openPdfDocument(bytes);
        setPdfDoc((prev) => {
          void closePdfDocument(prev);
          return doc;
        });
        setPdfBytes(bytes);
        setFileName(name);
        setFileSize(bytes.byteLength);

        setLoadingStage('Scanning pages locally for TOC, offsets, and continuations…');
        const scanned = await scanAllPageDigests(doc, (curr, total) => {
          setProgressText(`Page ${curr} of ${total}`);
        });
        setDigests(scanned);

        const explicitTocPages = scanned
          .filter((d) => d.hasChineseTocHeader || d.hasEnglishTocHeader)
          .map((d) => d.pdfPage);
        let tocCandidates =
          explicitTocPages.length > 0
            ? explicitTocPages
            : scanned.filter((d) => d.isTocCandidate).map((d) => d.pdfPage);
        if (tocCandidates.length === 0) {
          tocCandidates = Array.from(
            { length: Math.min(5, doc.numPages) },
            (_, i) => i + 1,
          );
        }

        setLoadingStage('Extracting articles, cover/back pages, and cleanup regions…');
        setProgressText(`${doc.numPages} pages`);
        const summary = await applyLocalTextScan(doc, scanned, doc.numPages, tocCandidates, name);

        const extrasLabel = [summary.hasCover ? 'cover' : '', summary.hasBack ? 'back' : '']
          .filter(Boolean)
          .join(' & ');
        showToast(
          `Extracted ${summary.totalFiles} files (A1–A${summary.totalFiles})${extrasLabel ? ` incl. ${extrasLabel}` : ''} + TOC.pdf${summary.autoCleanCount > 0 ? ` · Auto-cleaned ${summary.autoCleanCount} part${summary.autoCleanCount > 1 ? 's' : ''}` : ''}.`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to read PDF file.';
        setErrorBanner(`Could not open PDF: ${msg}`);
      } finally {
        setLoadingStage(null);
        setProgressText('');
      }
    },
    [applyLocalTextScan, showToast],
  );

  const handleFileSelected = useCallback(
    async (file: File | null) => {
      if (!file) return;
      if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
        setErrorBanner('Please upload a valid .pdf file.');
        return;
      }
      const buffer = await file.arrayBuffer();
      await loadPdfBytes(new Uint8Array(buffer), file.name);
    },
    [loadPdfBytes],
  );

  const handleRunLocalScan = useCallback(async () => {
    if (!pdfDoc || !metadata) return;
    setErrorBanner(null);
    setLoadingStage('Re-scanning PDF pages locally…');
    try {
      const tocPages =
        metadata.tocPdfPages.length > 0
          ? metadata.tocPdfPages
          : digests.filter((d) => d.isTocCandidate).map((d) => d.pdfPage);
      const summary = await applyLocalTextScan(
        pdfDoc,
        digests,
        pdfDoc.numPages,
        tocPages.length > 0 ? tocPages : [1, 2, 3, 4],
        fileName,
        metadata.pageOffset,
      );
      showToast(`Local scan extracted ${summary.totalFiles} files (${summary.articleCount} articles).`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Local PDF scan failed.');
    } finally {
      setLoadingStage(null);
      setProgressText('');
    }
  }, [pdfDoc, metadata, digests, fileName, applyLocalTextScan, showToast]);

  const handleOffsetChange = useCallback(
    (nextOffset: number) => {
      if (!metadata) return;
      const safe = Math.max(0, Math.min(60, nextOffset));
      const newLinks = extractContinuationLinks(digests, safe);
      const { frontMatterPdfPages, backMatterPdfPages } = buildFrontBackMatter(
        safe,
        digests,
        metadata.totalPdfPages,
      );
      const nextMeta = {
        ...metadata,
        pageOffset: safe,
        frontMatterPdfPages,
        backMatterPdfPages,
      };
      setContinuations(newLinks);
      setMetadata(nextMeta);
      setArticles((prev) => attachCoverAndBackEntries(prev, nextMeta));
    },
    [metadata, digests, buildFrontBackMatter],
  );

  const handleUpdateArticle = useCallback((updated: ArticleRecord) => {
    setArticles((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item)),
    );
  }, []);

  const handleDeleteArticle = useCallback((id: string) => {
    setArticles((prev) => {
      const remaining = prev
        .filter((a) => a.id !== id)
        .map((a, idx) => ({ ...a, index: idx + 1 }));
      return remaining;
    });
    setSelectedArticleId((prev) => (prev === id ? null : prev));
  }, []);

  const handleAddArticle = useCallback(() => {
    if (!metadata) return;
    const realArticles = articles.filter((a) => !isFrontOrBackEntry(a));
    const last = realArticles[realArticles.length - 1];
    const nextStart = last ? Math.min(metadata.totalPdfPages - metadata.pageOffset, last.printedEnd + 1) : 1;
    const newId = `art-manual-${Date.now()}`;
    const newArt: ArticleRecord = {
      id: newId,
      index: articles.length + 1,
      entryType: 'article',
      titleZh: '新文章标题（请编辑）',
      titleEn: '',
      authorsZh: [],
      authorsEn: [],
      printedStart: nextStart,
      printedEnd: nextStart,
      continuationPrintedPages: [],
      sharedContinuationPages: [],
      doi: '',
      articleCode: '',
      expectedPageCount: null,
      section: '',
      selected: true,
      note: 'Added manually',
    };
    setArticles((prev) => attachCoverAndBackEntries([...prev, newArt], metadata));
    setSelectedArticleId(newId);
    setPreviewPdfPage(Math.min(metadata.totalPdfPages, nextStart + metadata.pageOffset));
    showToast('Added blank article entry. Click its eye icon to adjust range and title.');
  }, [articles, metadata, showToast]);

  const handleAutoDetectArticleCleanup = useCallback(async () => {
    if (!pdfDoc || !metadata) return;
    const cleaned = await autoDetectEraseRegionsForArticles(pdfDoc, articles, metadata.pageOffset);
    setArticles(cleaned);
    showToast('Updated automatic cleanup masks on shared continuation pages.');
  }, [pdfDoc, metadata, articles, showToast]);

  const handleDownloadSingle = useCallback(
    async (article: ArticleRecord) => {
      if (!pdfBytes || !metadata) return;
      setDownloadingId(article.id);
      try {
        const sourceDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
        const outBytes = await extractSingleArticlePdf(
          sourceDoc,
          article,
          metadata,
          includeContinuations,
          autoCleanContinuations,
        );
        const outName = buildArticleFilename(article, filenamePrefix);
        triggerBlobDownload(
          new Blob([outBytes.slice()], { type: 'application/pdf' }),
          outName,
        );
        showToast(`Downloaded ${outName}`);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : 'Failed to extract article PDF.');
      } finally {
        setDownloadingId(null);
      }
    },
    [pdfBytes, metadata, includeContinuations, autoCleanContinuations, filenamePrefix, showToast],
  );

  const handleDownloadToc = useCallback(async () => {
    if (!pdfBytes || !metadata) return;
    const tocPages = normalizeTocPages(metadata.tocPdfPages, metadata.totalPdfPages);
    if (tocPages.length === 0) {
      showToast('No Table of Contents pages configured.');
      return;
    }
    setDownloadingToc(true);
    try {
      const sourceDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
      const outBytes = await extractTocPdf(sourceDoc, metadata, tocPages, {
        eraseRegions: tocEraseRegions,
        excludedPdfPages: tocExcludedPdfPages,
      });
      const outName = buildTocPdfFilename();
      triggerBlobDownload(
        new Blob([outBytes.slice()], { type: 'application/pdf' }),
        outName,
      );
      showToast(`Downloaded ${outName}`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to extract TOC.pdf.');
    } finally {
      setDownloadingToc(false);
    }
  }, [pdfBytes, metadata, tocEraseRegions, tocExcludedPdfPages, showToast]);

  const handleChangeTocPages = useCallback(
    (pages: number[]) => {
      if (!metadata) return;
      const normalized = normalizeTocPages(pages, metadata.totalPdfPages);
      if (normalized.length === 0) return;
      const nextMeta = {
        ...metadata,
        tocPdfPages: normalized,
      };
      setMetadata(nextMeta);
      setArticles((prev) => attachCoverAndBackEntries(prev, nextMeta));
      if (activeTab === 'toc' && !normalized.includes(previewPdfPage)) {
        setPreviewPdfPage(normalized[0]);
      }
      showToast(`Updated TOC pages to PDF ${formatPageRanges(normalized)}.`);
    },
    [metadata, activeTab, previewPdfPage, showToast],
  );

  const handleExportZip = useCallback(async () => {
    if (!pdfBytes || !metadata) return;
    const selectedCount = articles.filter((a) => a.selected).length;
    const tocPages = normalizeTocPages(metadata.tocPdfPages, metadata.totalPdfPages);
    const shouldIncludeToc = includeToc && tocPages.length > 0;
    const totalFiles = selectedCount + (shouldIncludeToc ? 1 : 0);
    if (totalFiles === 0) {
      showToast('Select at least one article or TOC.pdf to export.');
      return;
    }

    setExportState({ busy: true, message: `Preparing 0/${totalFiles} PDFs…` });
    try {
      const { blob, fileCount, includedToc } = await exportArticlesZip(
        pdfBytes,
        articles,
        metadata,
        {
          includeContinuations,
          autoCleanContinuations,
          includeToc: shouldIncludeToc,
          tocPdfPages: tocPages,
          tocEraseRegions,
          tocExcludedPdfPages,
          filenamePrefix,
          onProgress: (curr, total) => {
            setExportState({ busy: true, message: `Extracting ${curr}/${total}…` });
          },
        },
      );
      const baseName = (metadata.titleZh || fileName.replace(/\.pdf$/i, '') || 'journal')
        .replace(/[\\/:*?"<>|\s]+/g, '_')
        .slice(0, 40);
      const zipName =
        fileCount > 0
          ? `${baseName}_A1-A${fileCount}${includedToc ? '_with_TOC' : ''}.zip`
          : `${baseName}_TOC.zip`;
      triggerBlobDownload(blob, zipName);
      showToast(
        includedToc && fileCount > 0
          ? `Exported TOC.pdf + ${fileCount} articles (A1–A${fileCount}) to ${zipName}`
          : includedToc
            ? `Exported TOC.pdf to ${zipName}`
            : `Exported ${fileCount} PDFs to ${zipName}`,
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'ZIP export failed.');
    } finally {
      setExportState({ busy: false, message: '' });
    }
  }, [
    pdfBytes,
    metadata,
    articles,
    includeContinuations,
    autoCleanContinuations,
    includeToc,
    tocEraseRegions,
    tocExcludedPdfPages,
    filenamePrefix,
    fileName,
    showToast,
  ]);

  const handleExportCsv = useCallback(() => {
    if (!metadata) return;
    const csv = buildManifestCsv(articles, metadata, includeToc);
    const outName = `${fileName.replace(/\.pdf$/i, '')}_toc_manifest.csv`;
    triggerBlobDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }), outName);
    showToast(`Downloaded ${outName}`);
  }, [articles, metadata, includeToc, fileName, showToast]);

  const filteredArticles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return articles.filter((art) => {
      if (filterMode === 'selected' && !art.selected) return false;
      if (filterMode === 'continuations' && art.continuationPrintedPages.length === 0) return false;
      if (filterMode === 'issues') {
        if (isFrontOrBackEntry(art)) return false;
        const mainCount = art.printedEnd - art.printedStart + 1;
        const mismatch = art.expectedPageCount !== null && mainCount !== art.expectedPageCount;
        const invalid = art.printedEnd < art.printedStart;
        if (!mismatch && !invalid && art.sharedContinuationPages.length === 0) return false;
      }
      if (!q) return true;
      const hay = [
        art.index,
        art.titleZh,
        art.titleEn,
        art.authorsZh.join(' '),
        art.authorsEn.join(' '),
        art.section,
        art.doi,
        art.articleCode,
        `${art.printedStart}-${art.printedEnd}`,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [articles, filterMode, searchQuery]);

  const selectedCount = articles.filter((a) => a.selected).length;
  const canExportToc = Boolean(includeToc && metadata && metadata.tocPdfPages.length > 0);
  const allFilteredSelected =
    filteredArticles.length > 0 && filteredArticles.every((a) => a.selected);

  const toggleSelectAllFiltered = () => {
    const ids = new Set(filteredArticles.map((a) => a.id));
    setArticles((prev) =>
      prev.map((a) => (ids.has(a.id) ? { ...a, selected: !allFilteredSelected } : a)),
    );
  };

  const quickJumps = useMemo(() => {
    if (!metadata) return [];
    const list: Array<{ label: string; pdfPage: number }> = [{ label: 'Cover', pdfPage: 1 }];
    if (metadata.tocPdfPages[0]) {
      list.push({ label: 'TOC', pdfPage: metadata.tocPdfPages[0] });
    }
    if (selectedArticle) {
      if (isFrontOrBackEntry(selectedArticle)) {
        const pages = buildArticlePdfPageList(
          selectedArticle,
          metadata.pageOffset,
          metadata.totalPdfPages,
          false,
        );
        if (pages.length > 0) {
          list.push({
            label: `${buildArticleShortName(selectedArticle)} start (PDF ${pages[0]})`,
            pdfPage: pages[0],
          });
          if (pages.length > 1) {
            list.push({
              label: `${buildArticleShortName(selectedArticle)} end (PDF ${pages[pages.length - 1]})`,
              pdfPage: pages[pages.length - 1],
            });
          }
        }
      } else {
        list.push({
          label: `Start (p.${selectedArticle.printedStart})`,
          pdfPage: Math.min(metadata.totalPdfPages, selectedArticle.printedStart + metadata.pageOffset),
        });
        list.push({
          label: `End (p.${selectedArticle.printedEnd})`,
          pdfPage: Math.min(metadata.totalPdfPages, selectedArticle.printedEnd + metadata.pageOffset),
        });
        for (const cp of selectedArticle.continuationPrintedPages) {
          list.push({
            label: `Cont. (p.${cp})`,
            pdfPage: Math.min(metadata.totalPdfPages, cp + metadata.pageOffset),
          });
        }
      }
    }
    return list;
  }, [metadata, selectedArticle]);

  const hasLoadedPdf = Boolean(pdfDoc && metadata);

  return (
    <div className="min-h-screen flex flex-col bg-canvas text-ink">
      {/* Hidden shared file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        className="sr-only"
        aria-label="Upload Chinese journal PDF"
        onChange={(e) => {
          const file = e.target.files?.[0] || null;
          e.target.value = '';
          handleFileSelected(file);
        }}
      />

      {/* Strict 3-zone top bar */}
      <header className="h-14 px-5 lg:px-6 bg-white/95 backdrop-blur-xs border-b border-rule flex items-center justify-between gap-8 shrink-0">
        {/* Zone 1: Brand wordmark */}
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            if (hasLoadedPdf) setActiveTab('articles');
          }}
          className="inline-flex items-center gap-2.5 text-base font-bold tracking-tight text-ink whitespace-nowrap shrink-0"
        >
          <SplitoraLogo className="w-8 h-8 shrink-0" />
          <span className="tracking-wide">Splitora</span>
        </a>

        {/* Zone 2: Clean single-line text navigation */}
        <nav aria-label="Workspace views" className="hidden md:flex items-center gap-6">
          {hasLoadedPdf && (
            <>
              <button
                type="button"
                onClick={() => setActiveTab('articles')}
                className={`text-sm font-medium py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'articles'
                    ? 'border-accent text-ink'
                    : 'border-transparent text-ink-secondary hover:text-ink'
                }`}
              >
                Files ({articles.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('toc');
                  if (metadata?.tocPdfPages[0]) setPreviewPdfPage(metadata.tocPdfPages[0]);
                }}
                className={`text-sm font-medium py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'toc'
                    ? 'border-accent text-ink'
                    : 'border-transparent text-ink-secondary hover:text-ink'
                }`}
              >
                TOC Viewer
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('coverage')}
                className={`text-sm font-medium py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'coverage'
                    ? 'border-accent text-ink'
                    : 'border-transparent text-ink-secondary hover:text-ink'
                }`}
              >
                Page Coverage
              </button>
            </>
          )}
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="shrink-0">
          {hasLoadedPdf && (articles.length > 0 || canExportToc) ? (
            <button
              type="button"
              onClick={handleExportZip}
              disabled={exportState.busy || (selectedCount === 0 && !canExportToc)}
              className="inline-flex items-center gap-2 h-9 px-4 text-xs font-semibold rounded-md btn-blue-gradient disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              {exportState.busy
                ? exportState.message
                : canExportToc && selectedCount > 0
                  ? `Export ZIP (${selectedCount} + TOC)`
                  : canExportToc
                    ? 'Export ZIP (TOC)'
                    : `Export ZIP (${selectedCount})`}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 h-9 px-4 text-xs font-semibold rounded-md btn-blue-gradient transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              Upload PDF
            </button>
          )}
        </div>
      </header>

      {/* Main Content */}
      {!hasLoadedPdf ? (
        <main className="flex-1 flex flex-col items-center justify-center px-6 py-12 lg:py-16 hero-blue-backdrop">
          <div className="w-full max-w-2xl space-y-8">
            <div className="text-center space-y-3 splitora-fade-up">
              <h1 className="inline-block text-4xl sm:text-5xl font-bold tracking-[0.16em] splitora-title leading-none">
                SPLITORA
              </h1>
              <p className="text-sm sm:text-base text-ink-secondary max-w-xl mx-auto leading-relaxed">
                Split full journal PDFs into individual articles, TOC, and cover pages.
              </p>
            </div>

            {errorBanner && (
              <div
                role="alert"
                className="flex items-start gap-2.5 p-3.5 rounded-md border border-red-200 bg-red-50 text-sm text-red-800"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="flex-1">{errorBanner}</div>
              </div>
            )}

            {/* Single clean dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const dropped = e.dataTransfer.files?.[0] || null;
                handleFileSelected(dropped);
              }}
              className={`bg-surface border-2 border-dashed rounded-xl px-8 py-14 text-center splitora-dropzone splitora-fade-up splitora-delay-1 ${
                isDragging ? 'border-accent bg-accent-soft/40 scale-[1.01]' : 'border-rule-strong hover:border-accent/60'
              }`}
            >
              {loadingStage ? (
                <div className="space-y-3 py-4">
                  <div className="w-9 h-9 mx-auto rounded-full border-2 border-rule border-t-accent animate-spin" />
                  <div className="text-sm font-semibold text-ink">{loadingStage}</div>
                  {progressText && (
                    <div className="text-xs font-mono tabular-nums text-ink-muted">
                      {progressText}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-5">
                  <div className="w-12 h-12 rounded-lg bg-accent-soft text-accent flex items-center justify-center splitora-float shadow-xs">
                    <FileUp className="w-6 h-6" />
                  </div>
                  <p className="text-base font-semibold text-ink">
                    Drop a full Chinese journal PDF here
                  </p>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-2 h-10 px-6 text-sm font-semibold rounded-md btn-blue-gradient transition-transform active:scale-[0.98] whitespace-nowrap cursor-pointer"
                  >
                    Choose PDF File
                  </button>
                </div>
              )}
            </div>
          </div>
        </main>
      ) : (
        <main className="flex-1 flex flex-col min-h-0 lg:h-[calc(100vh-56px)] lg:overflow-hidden">
          {/* Compact Journal Masthead & Controls */}
          <section className="surface-blue-wash border-b border-rule px-5 lg:px-6 py-2.5 shrink-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2.5 flex-wrap">
                  <h1 className="font-cjk-serif text-base font-bold text-ink truncate">
                    {metadata!.titleZh}
                  </h1>
                  {(metadata!.volume || metadata!.issue || metadata!.publishDate) && (
                    <span className="text-xs text-ink-secondary whitespace-nowrap">
                      {[
                        metadata!.volume ? `Vol. ${metadata!.volume}` : '',
                        metadata!.issue ? `No. ${metadata!.issue}` : '',
                        metadata!.publishDate,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-muted mt-0.5 font-mono tabular-nums">
                  <span className="font-sans truncate max-w-[190px]" title={fileName}>
                    {fileName}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="whitespace-nowrap">{metadata!.totalPdfPages} PDF pp</span>
                  {audit && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span
                        className={`inline-flex items-center gap-1 font-sans font-medium whitespace-nowrap ${
                          audit.allChecksPassed ? 'text-accent' : 'text-amber-700'
                        }`}
                      >
                        {audit.allChecksPassed ? (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5" />
                        )}
                        {audit.missingContentPdfPages.length === 0
                          ? 'Zero missing pages'
                          : `${audit.missingContentPdfPages.length} unassigned`}
                      </span>
                    </>
                  )}
                  {continuations.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-sans text-sky-700 font-medium whitespace-nowrap">
                        {continuations.length} cont. linked
                      </span>
                    </>
                  )}
                </div>
              </div>

              {/* Workspace actions */}
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary bg-white/80 border border-rule px-2 h-8 rounded-md">
                  <span className="whitespace-nowrap">Offset</span>
                  <input
                    type="number"
                    min={0}
                    max={60}
                    aria-label="PDF page offset"
                    value={metadata!.pageOffset}
                    onChange={(e) => {
                      const v = Number.parseInt(e.target.value, 10);
                      if (Number.isFinite(v)) handleOffsetChange(v);
                    }}
                    className="w-11 h-6 px-1 text-center font-mono tabular-nums text-xs bg-white border border-rule rounded"
                  />
                </label>

                <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary px-1.5 h-8 cursor-pointer whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={includeContinuations}
                    onChange={(e) => setIncludeContinuations(e.target.checked)}
                    className="rounded border-rule-strong accent-accent"
                  />
                  <span>Continuations</span>
                </label>

                <label
                  className="inline-flex items-center gap-1.5 text-xs text-ink-secondary px-1.5 h-8 cursor-pointer whitespace-nowrap"
                  title="Automatically remove unwanted text from the other article on shared continuation pages"
                >
                  <input
                    type="checkbox"
                    checked={autoCleanContinuations}
                    onChange={(e) => setAutoCleanContinuations(e.target.checked)}
                    className="rounded border-rule-strong accent-accent"
                  />
                  <span>Auto-clean</span>
                </label>

                <button
                  type="button"
                  onClick={handleExportCsv}
                  disabled={articles.length === 0 && !canExportToc}
                  className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-ink hover:bg-surface-subtle disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  CSV
                </button>

                <button
                  type="button"
                  onClick={handleRunLocalScan}
                  disabled={Boolean(loadingStage)}
                  className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-ink hover:bg-surface-subtle disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingStage ? 'animate-spin' : ''}`} />
                  Re-scan
                </button>

                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-ink hover:bg-surface-subtle transition-colors whitespace-nowrap"
                >
                  <Upload className="w-3.5 h-3.5" />
                  New PDF
                </button>
              </div>
            </div>

            {/* Mobile view tabs */}
            <div className="flex md:hidden items-center gap-4 mt-3 pt-2.5 border-t border-rule overflow-x-auto">
              <button
                type="button"
                onClick={() => setActiveTab('articles')}
                className={`text-xs font-medium pb-1 border-b-2 whitespace-nowrap ${
                  activeTab === 'articles' ? 'border-accent text-ink' : 'border-transparent text-ink-secondary'
                }`}
              >
                Files ({articles.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('toc')}
                className={`text-xs font-medium pb-1 border-b-2 whitespace-nowrap ${
                  activeTab === 'toc' ? 'border-accent text-ink' : 'border-transparent text-ink-secondary'
                }`}
              >
                TOC Viewer
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('coverage')}
                className={`text-xs font-medium pb-1 border-b-2 whitespace-nowrap ${
                  activeTab === 'coverage' ? 'border-accent text-ink' : 'border-transparent text-ink-secondary'
                }`}
              >
                Page Coverage
              </button>
            </div>
          </section>

          {/* Error or loading strip */}
          {loadingStage && (
            <div className="px-5 lg:px-6 py-2.5 bg-accent-soft border-b border-accent/20 flex items-center gap-3 text-xs text-accent">
              <div className="w-3.5 h-3.5 rounded-full border-2 border-accent/30 border-t-accent animate-spin shrink-0" />
              <span className="font-medium">{loadingStage}</span>
              {progressText && <span className="font-mono tabular-nums opacity-80">{progressText}</span>}
            </div>
          )}

          {errorBanner && (
            <div
              role="alert"
              className="px-5 lg:px-6 py-3 bg-red-50 border-b border-red-200 flex flex-wrap items-center justify-between gap-3 text-xs text-red-900"
            >
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-700" />
                <span>{errorBanner}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleRunLocalScan}
                  className="px-3 py-1.5 rounded-md border border-red-300 bg-white text-red-900 font-medium hover:bg-red-100/50 whitespace-nowrap"
                >
                  Re-scan PDF Locally
                </button>
              </div>
            </div>
          )}

          {/* Split Desktop Workspace */}
          <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_440px] xl:grid-cols-[minmax(0,1fr)_500px] lg:grid-rows-[minmax(0,1fr)]">
            {/* Left Primary Workspace */}
            <div className="min-w-0 min-h-0 flex flex-col border-b lg:border-b-0 lg:border-r border-rule bg-surface">
              {activeTab === 'articles' && (
                <>
                  {/* Table toolbar */}
                  <div className="px-4 py-2.5 border-b border-rule flex flex-wrap items-center justify-between gap-2.5 bg-surface shrink-0">
                    <div className="flex items-center gap-2 flex-1 min-w-[200px] max-w-md">
                      <div className="relative flex-1">
                        <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <label htmlFor="article-search" className="sr-only">
                          Filter articles by title, author, or DOI
                        </label>
                        <input
                          id="article-search"
                          type="text"
                          placeholder="Search title, author, DOI…"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          className="w-full h-8 pl-8 pr-2.5 text-xs rounded-md border border-rule bg-white text-ink placeholder:text-ink-muted"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {/* Segmented interactive filter tabs */}
                      <div className="flex items-center gap-0.5 p-0.5 bg-surface-subtle rounded-md" role="group" aria-label="Filter articles">
                        {(
                          [
                            ['all', 'All'],
                            ['selected', 'Selected'],
                            ['continuations', 'Continuations'],
                            ['issues', 'Alerts'],
                          ] as Array<[FilterMode, string]>
                        ).map(([key, label]) => (
                          <button
                            key={key}
                            type="button"
                            onClick={() => setFilterMode(key)}
                            className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap ${
                              filterMode === key
                                ? 'bg-white text-ink shadow-2xs'
                                : 'text-ink-secondary hover:text-ink'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>

                      <input
                        type="text"
                        placeholder="File prefix"
                        aria-label="Optional filename prefix"
                        value={filenamePrefix}
                        onChange={(e) => setFilenamePrefix(e.target.value)}
                        className="w-24 h-8 px-2 text-xs rounded-md border border-rule bg-white text-ink placeholder:text-ink-muted hidden sm:block"
                      />

                      <button
                        type="button"
                        onClick={handleAddArticle}
                        className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-md border border-rule bg-white text-ink-secondary hover:text-ink hover:bg-surface-subtle whitespace-nowrap"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add
                      </button>
                    </div>
                  </div>

                  {/* High-density Articles Table */}
                  <div className="flex-1 min-h-[300px] overflow-auto workspace-scroll">
                    {articles.length === 0 ? (
                      <div className="p-10 text-center space-y-3">
                        <Sparkles className="w-6 h-6 text-ink-muted mx-auto" />
                        <p className="text-sm font-medium text-ink">No articles extracted yet</p>
                        <p className="text-xs text-ink-secondary max-w-sm mx-auto">
                          Re-scan the PDF locally or add articles manually while inspecting pages on the right.
                        </p>
                        <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                          {metadata!.tocPdfPages.length > 0 && (
                            <button
                              type="button"
                              onClick={handleDownloadToc}
                              disabled={downloadingToc}
                              className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-md border border-rule-strong bg-white text-ink hover:bg-surface-subtle disabled:opacity-50"
                            >
                              <Download className="w-3.5 h-3.5" />
                              {downloadingToc ? 'Extracting…' : `Download ${buildTocPdfFilename()}`}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={handleRunLocalScan}
                            className="h-8 px-3 text-xs font-medium rounded-md border border-rule-strong bg-white text-ink hover:bg-surface-subtle"
                          >
                            Local Text Scan
                          </button>
                          <button
                            type="button"
                            onClick={handleAddArticle}
                            className="h-8 px-3 text-xs font-medium rounded-md bg-accent text-white hover:bg-accent-hover"
                          >
                            Add First Article
                          </button>
                        </div>
                      </div>
                    ) : (
                      <table className="w-full text-left border-collapse">
                        <thead className="sticky top-0 z-10 bg-surface-subtle border-b border-rule text-[11px] font-medium text-ink-secondary">
                          <tr>
                            <th className="py-2 pl-4 pr-2 w-9">
                              <input
                                type="checkbox"
                                checked={allFilteredSelected}
                                onChange={toggleSelectAllFiltered}
                                aria-label="Select all visible articles"
                                className="rounded border-rule-strong accent-accent"
                              />
                            </th>
                            <th className="py-2 px-2 w-12">File</th>
                            <th className="py-2 px-2">Article Title & Authors</th>
                            <th className="py-2 px-2 text-right whitespace-nowrap">Printed</th>
                            <th className="py-2 px-2 text-right whitespace-nowrap hidden sm:table-cell">
                              PDF Pages
                            </th>
                            <th className="py-2 px-2 text-right w-12">Len</th>
                            <th className="py-2 pl-2 pr-4 text-right w-20">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-rule text-xs">
                          {metadata!.tocPdfPages.length > 0 && (
                            <tr
                              onClick={() => {
                                setPreviewPdfPage(metadata!.tocPdfPages[0]);
                                setPreviewTarget({ kind: 'toc' });
                              }}
                              className={`cursor-pointer transition-colors ${
                                metadata!.tocPdfPages.includes(previewPdfPage)
                                  ? 'bg-accent-soft/70'
                                  : 'bg-surface-subtle/55 hover:bg-accent-soft/45'
                              }`}
                            >
                              <td
                                className="py-2.5 pl-4 pr-2 align-top"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <input
                                  type="checkbox"
                                  checked={includeToc}
                                  onChange={(e) => setIncludeToc(e.target.checked)}
                                  aria-label={`Include ${buildTocPdfFilename()} in ZIP export`}
                                  className="mt-0.5 rounded border-rule-strong accent-accent"
                                />
                              </td>
                              <td className="py-2.5 px-2 font-mono font-bold text-accent align-top whitespace-nowrap">
                                TOC
                              </td>
                              <td className="py-2.5 px-2 align-top min-w-[200px]">
                                <div className="font-cjk-serif text-[13px] font-semibold text-ink leading-snug">
                                  Table of Contents
                                </div>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-muted mt-0.5">
                                  <span>目 次 / CONTENTS</span>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono text-accent font-medium">
                                    {buildTocPdfFilename()}
                                  </span>
                                  {tocEraseRegions.length > 0 && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="text-sky-700 font-medium">
                                        {tocEraseRegions.length} erased
                                      </span>
                                    </>
                                  )}
                                </div>
                              </td>
                              <td className="py-2.5 px-2 text-right font-mono tabular-nums text-ink-muted whitespace-nowrap align-top">
                                —
                              </td>
                              <td className="py-2.5 px-2 text-right font-mono tabular-nums text-ink-secondary whitespace-nowrap align-top hidden sm:table-cell">
                                {formatPageRanges(
                                  metadata!.tocPdfPages.filter(
                                    (p) => !tocExcludedPdfPages.includes(p),
                                  ),
                                )}
                              </td>
                              <td className="py-2.5 px-2 text-right font-mono tabular-nums text-ink-secondary whitespace-nowrap align-top">
                                {
                                  metadata!.tocPdfPages.filter(
                                    (p) => !tocExcludedPdfPages.includes(p),
                                  ).length
                                }
                              </td>
                              <td
                                className="py-2.5 pl-2 pr-4 text-right align-top"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="inline-flex items-center gap-0.5">
                                  <button
                                    type="button"
                                    onClick={() => setPreviewTarget({ kind: 'toc' })}
                                    aria-label={`Preview ${buildTocPdfFilename()}`}
                                    title={`Preview & erase ${buildTocPdfFilename()}`}
                                    className="inline-flex items-center justify-center w-7 h-7 rounded-md text-ink-secondary hover:text-accent hover:bg-accent-soft transition-colors"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={handleDownloadToc}
                                    disabled={downloadingToc}
                                    aria-label={`Download ${buildTocPdfFilename()}`}
                                    title={`Download ${buildTocPdfFilename()}`}
                                    className="inline-flex items-center justify-center w-7 h-7 rounded-md text-ink-secondary hover:text-accent hover:bg-accent-soft disabled:opacity-40 transition-colors"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )}
                          {filteredArticles.map((art) => {
                            const isSelected = art.id === selectedArticleId;
                            const pdfPages = buildArticlePdfPageList(
                              art,
                              metadata!.pageOffset,
                              metadata!.totalPdfPages,
                              includeContinuations,
                            );
                            const isMatter = isFrontOrBackEntry(art);
                            const mainCount = isMatter
                              ? 0
                              : Math.max(0, art.printedEnd - art.printedStart + 1);
                            const mismatch =
                              !isMatter &&
                              art.expectedPageCount !== null &&
                              mainCount !== art.expectedPageCount;
                            const shortName = buildArticleShortName(art);
                            const outFilename = buildArticleFilename(art, filenamePrefix);
                            const eraseCount = (art.eraseRegions || []).filter(
                              (r) => autoCleanContinuations || r.source === 'manual',
                            ).length;

                            return (
                              <tr
                                key={art.id}
                                onClick={() => {
                                  setSelectedArticleId(art.id);
                                  setPreviewPdfPage(
                                    pdfPages[0] ??
                                      Math.min(
                                        metadata!.totalPdfPages,
                                        art.printedStart + metadata!.pageOffset,
                                      ),
                                  );
                                }}
                                className={`cursor-pointer transition-colors ${
                                  isSelected
                                    ? 'bg-accent-soft/75'
                                    : isMatter
                                      ? 'bg-indigo-50/35 hover:bg-indigo-50/70'
                                      : 'hover:bg-surface-subtle/60'
                                }`}
                              >
                                <td
                                  className="py-2.5 pl-4 pr-2 align-top"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    checked={art.selected}
                                    onChange={(e) =>
                                      handleUpdateArticle({ ...art, selected: e.target.checked })
                                    }
                                    aria-label={`Select ${shortName}`}
                                    className="mt-0.5 rounded border-rule-strong accent-accent"
                                  />
                                </td>
                                <td
                                  className={`py-2.5 px-2 font-mono font-bold tabular-nums align-top whitespace-nowrap ${
                                    isMatter ? 'text-indigo-700' : 'text-accent'
                                  }`}
                                >
                                  {shortName}
                                </td>
                                <td className="py-2.5 px-2 align-top min-w-[200px]">
                                  <div className="font-cjk-serif text-[13px] font-semibold text-ink leading-snug">
                                    {art.titleZh}
                                  </div>
                                  {art.titleEn && (
                                    <div className="text-[11px] text-ink-secondary mt-0.5 leading-snug line-clamp-1">
                                      {art.titleEn}
                                    </div>
                                  )}
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-muted mt-1">
                                    {isMatter ? (
                                      <span className="text-indigo-700 font-medium">
                                        {art.entryType === 'cover' ? 'Front Matter' : 'Back Matter'}
                                      </span>
                                    ) : (
                                      art.authorsZh.length > 0 && (
                                        <span className="truncate max-w-[300px]">
                                          {art.authorsZh.join(', ')}
                                        </span>
                                      )
                                    )}
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono text-ink-secondary">{outFilename}</span>
                                    {art.continuationPrintedPages.length > 0 && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-sky-700 font-medium">
                                          +p.{art.continuationPrintedPages.join(', ')} cont.
                                        </span>
                                      </>
                                    )}
                                    {eraseCount > 0 && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-blue-700 font-medium">
                                          {eraseCount} cleaned
                                        </span>
                                      </>
                                    )}
                                    {art.extraPdfPages && art.extraPdfPages.length > 0 && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-indigo-700 font-medium">
                                          +{art.extraPdfPages.length} added
                                        </span>
                                      </>
                                    )}
                                    {mismatch && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-amber-800 font-medium">
                                          ID expects {art.expectedPageCount} pp
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </td>
                                <td className="py-2.5 px-2 text-right font-mono tabular-nums text-ink whitespace-nowrap align-top">
                                  {isMatter ? (
                                    <span className="text-ink-muted">—</span>
                                  ) : (
                                    <>
                                      <div>
                                        {art.printedStart}–{art.printedEnd}
                                      </div>
                                      {art.continuationPrintedPages.length > 0 && (
                                        <div className="text-[10px] text-sky-700">
                                          +{art.continuationPrintedPages.join(', ')}
                                        </div>
                                      )}
                                    </>
                                  )}
                                </td>
                                <td className="py-2.5 px-2 text-right font-mono tabular-nums text-ink-secondary whitespace-nowrap align-top hidden sm:table-cell">
                                  {formatPageRanges(pdfPages)}
                                </td>
                                <td className="py-2.5 px-2 text-right font-mono tabular-nums text-ink-secondary whitespace-nowrap align-top">
                                  {pdfPages.length}
                                </td>
                                <td
                                  className="py-2.5 pl-2 pr-4 text-right align-top"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="inline-flex items-center gap-0.5">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setSelectedArticleId(art.id);
                                        setPreviewTarget({ kind: 'article', articleId: art.id });
                                      }}
                                      aria-label={`Preview ${outFilename}`}
                                      title={`Preview & erase ${outFilename}`}
                                      className="inline-flex items-center justify-center w-7 h-7 rounded-md text-ink-secondary hover:text-accent hover:bg-accent-soft transition-colors"
                                    >
                                      <Eye className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDownloadSingle(art)}
                                      disabled={downloadingId === art.id}
                                      aria-label={`Download ${outFilename}`}
                                      title={`Download ${outFilename}`}
                                      className="inline-flex items-center justify-center w-7 h-7 rounded-md text-ink-secondary hover:text-accent hover:bg-accent-soft disabled:opacity-40 transition-colors"
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                          {filteredArticles.length === 0 && articles.length > 0 && (
                            <tr>
                              <td colSpan={7} className="py-10 text-center text-xs text-ink-muted">
                                No articles match the current search or filter.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    )}
                  </div>

                  {/* Subtle table footer summary */}
                  <div className="px-4 py-2 border-t border-rule bg-surface-subtle/50 flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-secondary shrink-0">
                    <span className="tabular-nums">
                      Showing {filteredArticles.length} of {articles.length} files · {selectedCount} selected
                      {canExportToc ? ` + ${buildTocPdfFilename()}` : ''} for ZIP
                    </span>
                    <span className="text-ink-muted">
                      {analysisSource === 'local'
                        ? 'Extracted locally in browser'
                        : 'Manual mode'}
                    </span>
                  </div>
                </>
              )}

              {activeTab === 'toc' && (
                <TocViewer
                  articles={articles}
                  metadata={metadata!}
                  rawTocText={rawTocText}
                  selectedPdfPage={previewPdfPage}
                  selectedArticleId={selectedArticleId}
                  includeContinuations={includeContinuations}
                  includeToc={includeToc}
                  downloadingToc={downloadingToc}
                  onToggleIncludeToc={setIncludeToc}
                  onChangeTocPages={handleChangeTocPages}
                  onDownloadToc={handleDownloadToc}
                  onPreviewToc={() => setPreviewTarget({ kind: 'toc' })}
                  onPreviewArticle={(art) => {
                    setSelectedArticleId(art.id);
                    setPreviewTarget({ kind: 'article', articleId: art.id });
                  }}
                  onSelectTocPage={(page) => setPreviewPdfPage(page)}
                  onSelectArticle={(art) => {
                    setSelectedArticleId(art.id);
                    const pages = buildArticlePdfPageList(
                      art,
                      metadata!.pageOffset,
                      metadata!.totalPdfPages,
                      includeContinuations,
                    );
                    setPreviewPdfPage(
                      pages[0] ??
                        Math.min(
                          metadata!.totalPdfPages,
                          art.printedStart + metadata!.pageOffset,
                        ),
                    );
                  }}
                />
              )}

              {activeTab === 'coverage' && audit && (
                <CoverageMapView
                  articles={articles}
                  metadata={metadata!}
                  audit={audit}
                  continuations={continuations}
                  selectedPdfPage={previewPdfPage}
                  onJumpToPdfPage={(pdfPage, ownerArticleId) => {
                    setPreviewPdfPage(pdfPage);
                    if (ownerArticleId) setSelectedArticleId(ownerArticleId);
                  }}
                />
              )}
            </div>

            {/* Right Sticky Full-Height Preview Pane */}
            <aside className="flex flex-col min-h-0 bg-surface lg:h-full lg:overflow-hidden">
              <div className="flex-1 min-h-0 flex flex-col">
                <PdfCanvasViewer
                  pdfDoc={pdfDoc}
                  pdfPage={previewPdfPage}
                  totalPdfPages={metadata!.totalPdfPages}
                  pageOffset={metadata!.pageOffset}
                  onChangePage={setPreviewPdfPage}
                  quickJumps={quickJumps}
                  compact
                  eraseRegions={
                    metadata!.tocPdfPages.includes(previewPdfPage)
                      ? tocEraseRegions
                      : selectedArticle
                        ? (selectedArticle.eraseRegions || []).filter(
                            (r) => autoCleanContinuations || r.source === 'manual',
                          )
                        : []
                  }
                  showEraseGuides={sideShowGuides}
                  eraseMode={sideEraseMode}
                  onToggleEraseMode={() => setSideEraseMode((v) => !v)}
                  onToggleShowEraseGuides={() => setSideShowGuides((v) => !v)}
                  onAddEraseRegion={(region) => {
                    const created: EraseRegion = {
                      ...region,
                      id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    };
                    if (metadata!.tocPdfPages.includes(previewPdfPage)) {
                      setTocEraseRegions((prev) => [...prev, created]);
                    } else if (selectedArticle) {
                      handleUpdateArticle({
                        ...selectedArticle,
                        eraseRegions: [...(selectedArticle.eraseRegions || []), created],
                      });
                    }
                  }}
                  onDeleteEraseRegion={(id) => {
                    if (metadata!.tocPdfPages.includes(previewPdfPage)) {
                      setTocEraseRegions((prev) => prev.filter((r) => r.id !== id));
                    } else if (selectedArticle) {
                      handleUpdateArticle({
                        ...selectedArticle,
                        eraseRegions: (selectedArticle.eraseRegions || []).filter(
                          (r) => r.id !== id,
                        ),
                      });
                    }
                  }}
                  onOpenFullPreview={() => {
                    if (metadata!.tocPdfPages.includes(previewPdfPage)) {
                      setPreviewTarget({ kind: 'toc' });
                    } else if (selectedArticle) {
                      setPreviewTarget({ kind: 'article', articleId: selectedArticle.id });
                    }
                  }}
                  caption={
                    metadata!.tocPdfPages.includes(previewPdfPage)
                      ? `TOC.pdf · PDF p. ${previewPdfPage}`
                      : selectedArticle &&
                          isFrontOrBackEntry(selectedArticle) &&
                          selectedArticle.explicitPdfPages?.includes(previewPdfPage)
                        ? `${buildArticleShortName(selectedArticle)}.pdf · ${selectedArticle.entryType === 'cover' ? 'Cover Pages' : 'Back Pages'} · PDF p. ${previewPdfPage}`
                        : previewPdfPage <= metadata!.pageOffset
                          ? `Front Matter · PDF p. ${previewPdfPage}`
                          : selectedArticle &&
                              !isFrontOrBackEntry(selectedArticle) &&
                              previewPdfPage - metadata!.pageOffset >= selectedArticle.printedStart &&
                              previewPdfPage - metadata!.pageOffset <= selectedArticle.printedEnd
                            ? `${buildArticleShortName(selectedArticle)}.pdf · ${selectedArticle.titleZh.slice(0, 26)}`
                            : selectedArticle &&
                                selectedArticle.continuationPrintedPages.includes(
                                  previewPdfPage - metadata!.pageOffset,
                                )
                              ? `${buildArticleShortName(selectedArticle)}.pdf continuation · Printed p. ${previewPdfPage - metadata!.pageOffset}`
                              : undefined
                  }
                />
              </div>
            </aside>
          </div>
        </main>
      )}

      {/* Full-screen Chopped PDF Preview & Erase Modal */}
      {hasLoadedPdf && previewTarget && (
        <ChoppedPreviewModal
          target={previewTarget}
          pdfDoc={pdfDoc}
          metadata={metadata!}
          articles={articles}
          filenamePrefix={filenamePrefix}
          includeContinuations={includeContinuations}
          autoCleanContinuations={autoCleanContinuations}
          tocEraseRegions={tocEraseRegions}
          tocExcludedPdfPages={tocExcludedPdfPages}
          downloadingId={downloadingId}
          downloadingToc={downloadingToc}
          onClose={() => setPreviewTarget(null)}
          onSwitchTarget={(next) => {
            setPreviewTarget(next);
            if (next.kind === 'article') {
              setSelectedArticleId(next.articleId);
            }
          }}
          onUpdateArticle={handleUpdateArticle}
          onDeleteArticle={(id) => {
            handleDeleteArticle(id);
            setPreviewTarget(null);
          }}
          onUpdateTocState={(next) => {
            if (next.tocPdfPages && metadata) {
              setMetadata({ ...metadata, tocPdfPages: next.tocPdfPages });
            }
            if (next.tocEraseRegions) setTocEraseRegions(next.tocEraseRegions);
            if (next.tocExcludedPdfPages) setTocExcludedPdfPages(next.tocExcludedPdfPages);
          }}
          onAutoDetectArticleCleanup={handleAutoDetectArticleCleanup}
          onDownloadArticle={handleDownloadSingle}
          onDownloadToc={handleDownloadToc}
        />
      )}

      {/* Brief feedback toast */}
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-[60] px-4 py-2.5 rounded-md bg-[#0F172A] text-white text-xs font-medium shadow-lg max-w-sm"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
