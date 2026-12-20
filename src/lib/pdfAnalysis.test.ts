import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePageDigest,
  attachCoverAndBackEntries,
  auditCoverage,
  buildArticleFilename,
  buildArticlePdfPageList,
  buildArticleShortName,
  buildManifestCsv,
  buildTocPdfFilename,
  compactCjkSpaces,
  computeSharedContinuationEraseRegions,
  detectPageContinuations,
  extractContinuationLinks,
  extractJournalMetadataLocal,
  formatPageRanges,
  inferPageOffset,
  isFrontOrBackEntry,
  mergeAutoEraseRegions,
  mergeBilingualTocEntries,
  normalizeFounderText,
  normalizeTocPages,
  parseArticleCode,
  parseChineseTocText,
  parseEnglishTocText,
  parseJournalBasicParams,
  parsePageRangeExpression,
  reconcileArticles,
} from './pdfAnalysis';
import type { ArticleRecord, JournalMetadata } from './types';

test('normalizeFounderText decodes common Founder typesetting substitutions', () => {
  const garbled = '改性大豆秸秆对 Pb 渊域冤 的吸附效能研究 渊 14 冤 揖 期刊基本参数 铱';
  const decoded = normalizeFounderText(garbled);
  assert.ok(decoded.includes('(域)') === false);
  assert.ok(decoded.includes('Pb (Ⅱ)'));
  assert.ok(decoded.includes('( 14 )'));
  assert.ok(decoded.includes('【 期刊基本参数 】'));
});

test('parseArticleCode extracts start page and expected length', () => {
  const parsed = parseArticleCode('文章编号：2096-9473（2025）04-0045-07');
  assert.equal(parsed.articleCode, '2096-9473(2025)04-0045-07');
  assert.equal(parsed.startPage, 45);
  assert.equal(parsed.pageCount, 7);
});

test('detectPageContinuations catches Chinese forward and backward markers', () => {
  const fwd = detectPageContinuations('Protection,2011,30(8):1055-1062. （ 下 转第 63 页 ） 曾孙孟等');
  assert.equal(fwd.forwardTo, 63);
  assert.equal(fwd.backwardFrom, null);

  const bwd = detectPageContinuations('煤矿安全,2023,54(7):260-264. （ 上接第 51 页 ） 管杜娟等');
  assert.equal(bwd.backwardFrom, 51);
  assert.equal(bwd.forwardTo, null);
});

test('parseJournalBasicParams extracts CN, printed pages, and article count', () => {
  const stats = parseJournalBasicParams(
    '揖 期刊基本参数 铱 CN 41-1417/N 1973 b A4 100 zh P 预 25.00 500 12 2025-04 * * * *',
  );
  assert.equal(stats.cn, '41-1417/N');
  assert.equal(stats.expectedPrintedPages, 100);
  assert.equal(stats.expectedArticleCount, 12);
});

test('reconcileArticles attaches 下转第63页 continuation and audits 100% coverage with zero gaps', () => {
  const digests = [
    analyzePageDigest(6, '文章编号：2096-9473(2025)04-0001-07 doi:10.3969/j.issn.2096-9473.2025.04.001 摘要： 1', 106),
    analyzePageDigest(50, '文章编号：2096-9473(2025)04-0045-07 doi:10.3969/j.issn.2096-9473.2025.04.007 摘要： 45', 106),
    analyzePageDigest(56, '文献 （ 下 转第 63 页 ） 第 4 期 51', 106),
    analyzePageDigest(57, '文章编号：2096-9473(2025)04-0052-12 摘要： 52', 106),
    analyzePageDigest(68, '参考文献 （ 上接第 51 页 ） 第 4 期 63', 106),
    analyzePageDigest(105, '参考文献 第 4 期 100', 106),
    analyzePageDigest(106, 'ISSN 2096-9473 主管单位 印刷单位 定价:25.00元', 106),
  ];

  const offset = inferPageOffset(digests);
  assert.equal(offset, 5);

  const continuations = extractContinuationLinks(digests, offset);
  assert.equal(continuations.length, 1);
  assert.equal(continuations[0].fromPrintedPage, 51);
  assert.equal(continuations[0].toPrintedPage, 63);

  const raw = [
    { index: 1, titleZh: '磷钾试剂调控不同小麦品种耐旱性的研究', printedStart: 1 },
    { index: 2, titleZh: '甘薯曲叶病毒高效快速检测体系的建立与应用', printedStart: 45, printedEnd: 51 },
    { index: 3, titleZh: '绿色建筑项目增量成本风险的层级影响机理', printedStart: 52, printedEnd: 62 },
    { index: 4, titleZh: '基于学习者画像的个性化学习资源推荐算法研究', printedStart: 64, printedEnd: 100 },
  ];

  const articles = reconcileArticles(raw, digests, offset, 106, continuations);
  assert.equal(articles[0].printedStart, 1);
  assert.equal(articles[0].printedEnd, 44);
  assert.equal(articles[1].printedStart, 45);
  assert.equal(articles[1].printedEnd, 51);
  assert.deepEqual(articles[1].continuationPrintedPages, [63]);
  assert.deepEqual(articles[1].sharedContinuationPages, [63]);
  // Shared page 63 must remain inside Article #3 (52–63) so top-half references are not dropped
  assert.equal(articles[2].printedStart, 52);
  assert.equal(articles[2].printedEnd, 63);
  assert.equal(articles[3].printedStart, 64);
  assert.equal(articles[3].printedEnd, 100);

  const art2PdfPages = buildArticlePdfPageList(articles[1], offset, 106, true);
  assert.deepEqual(art2PdfPages, [50, 51, 52, 53, 54, 55, 56, 68]);
  assert.equal(formatPageRanges(art2PdfPages), '50–56, 68');

  const meta: JournalMetadata = {
    titleZh: '河南科技学院学报',
    titleEn: 'Journal of Henan Institute of Science and Technology',
    volume: '53',
    issue: '4',
    publishDate: '2025-08',
    issn: '2096-9473',
    cn: '41-1417/N',
    totalPdfPages: 106,
    pageOffset: 5,
    tocPdfPages: [4, 5],
    frontMatterPdfPages: [1, 2, 3, 4, 5],
    backMatterPdfPages: [106],
    expectedArticleCount: 4,
    expectedPrintedPages: 100,
  };

  const audit = auditCoverage(articles, meta, continuations);
  assert.equal(audit.hasZeroMissingPages, true);
  assert.equal(audit.overlappingPdfPages.length, 0);
  assert.equal(audit.unresolvedContinuations.length, 0);
  assert.equal(audit.allChecksPassed, true);
});

test('buildArticleFilename uses A1, A2, A3 naming and optional prefix', () => {
  assert.equal(buildArticleShortName({ index: 1 }), 'A1');
  assert.equal(buildArticleShortName({ index: 16 }), 'A16');
  assert.equal(buildArticleFilename({ index: 1 }), 'A1.pdf');
  assert.equal(buildArticleFilename({ index: 7 }), 'A7.pdf');
  assert.equal(buildArticleFilename({ index: 7 }, 'Issue 4'), 'Issue_4_A7.pdf');
  assert.equal(buildTocPdfFilename(), 'TOC.pdf');
});

test('parsePageRangeExpression parses single pages, ranges, and clamps bounds', () => {
  assert.deepEqual(parsePageRangeExpression('63, 65-67, 10–12, 65, 999', 106), [10, 11, 12, 63, 65, 66, 67]);
  assert.deepEqual(parsePageRangeExpression('8-5', 20), [5, 6, 7, 8]);
  assert.deepEqual(parsePageRangeExpression('4，5，abc', 10), [4, 5]);
});

test('buildArticlePdfPageList includes extraPdfPages and omits excludedPdfPages', () => {
  const pages = buildArticlePdfPageList(
    {
      printedStart: 1,
      printedEnd: 3,
      continuationPrintedPages: [10],
      extraPdfPages: [20, 21],
      excludedPdfPages: [7],
    },
    5,
    106,
    true,
  );
  assert.deepEqual(pages, [6, 8, 15, 20, 21]);
});

test('computeSharedContinuationEraseRegions splits continuation and host pages cleanly', () => {
  const contMasks = computeSharedContinuationEraseRegions({
    pdfPage: 68,
    markerYTop: 442.4,
    markerX: 72.7,
    pageWidth: 595,
    pageHeight: 842,
    role: 'continuation',
  });
  assert.equal(contMasks.length, 1);
  assert.equal(contMasks[0].source, 'auto');
  assert.equal(contMasks[0].y, 0);
  assert.ok(contMasks[0].height > 0.48 && contMasks[0].height < 0.53);

  const hostMasks = computeSharedContinuationEraseRegions({
    pdfPage: 68,
    markerYTop: 442.4,
    markerX: 72.7,
    pageWidth: 595,
    pageHeight: 842,
    role: 'host',
  });
  assert.equal(hostMasks.length, 1);
  assert.equal(hostMasks[0].source, 'auto');
  assert.ok(hostMasks[0].y > 0.48 && hostMasks[0].y < 0.53);
  assert.ok(hostMasks[0].y + hostMasks[0].height < 0.93);

  // Manual boxes must survive auto refresh
  const merged = mergeAutoEraseRegions(
    [{ id: 'm1', pdfPage: 68, x: 0.1, y: 0.2, width: 0.2, height: 0.1, source: 'manual' }],
    contMasks,
  );
  assert.equal(merged.length, 2);
  assert.ok(merged.some((r) => r.id === 'm1'));
  assert.ok(merged.some((r) => r.source === 'auto'));
});

test('buildTocPdfFilename returns TOC.pdf and normalizeTocPages clamps and deduplicates', () => {
  assert.equal(buildTocPdfFilename(), 'TOC.pdf');
  assert.deepEqual(normalizeTocPages([5, 4, 4, 0, 120], 106), [4, 5]);
});

test('buildManifestCsv includes TOC.pdf row when enabled', () => {
  const meta: JournalMetadata = {
    titleZh: '河南科技学院学报',
    titleEn: 'Journal of Henan Institute of Science and Technology',
    volume: '53',
    issue: '4',
    publishDate: '2025-08',
    issn: '2096-9473',
    cn: '41-1417/N',
    totalPdfPages: 106,
    pageOffset: 5,
    tocPdfPages: [4, 5],
    frontMatterPdfPages: [1, 2, 3, 4, 5],
    backMatterPdfPages: [106],
    expectedArticleCount: 12,
    expectedPrintedPages: 100,
  };
  const csvWithToc = buildManifestCsv([], meta, true);
  assert.ok(csvWithToc.includes('TOC,Front Matter,目录,Table of Contents,,,,,4–5,2,,,TOC.pdf'));
  const csvWithoutToc = buildManifestCsv([], meta, false);
  assert.ok(!csvWithoutToc.includes('TOC.pdf'));
});

test('attachCoverAndBackEntries captures cover and back pages as A1..An while preserving edits and TOC separation', () => {
  const meta: JournalMetadata = {
    titleZh: '河南科技学院学报',
    titleEn: 'Journal of Henan Institute of Science and Technology',
    volume: '53',
    issue: '4',
    publishDate: '2025-08',
    issn: '2096-9473',
    cn: '41-1417/N',
    totalPdfPages: 106,
    pageOffset: 5,
    tocPdfPages: [4, 5],
    frontMatterPdfPages: [1, 2, 3, 4, 5],
    backMatterPdfPages: [106],
    expectedArticleCount: 2,
    expectedPrintedPages: 100,
  };

  const baseArticles: ArticleRecord[] = [
    {
      id: 'art-1',
      index: 1,
      entryType: 'article',
      titleZh: '第一篇',
      titleEn: 'First Article',
      authorsZh: ['张三'],
      authorsEn: [],
      printedStart: 1,
      printedEnd: 50,
      continuationPrintedPages: [],
      sharedContinuationPages: [],
      doi: '',
      articleCode: '',
      expectedPageCount: 50,
      section: '',
      selected: true,
      note: '',
    },
    {
      id: 'art-2',
      index: 2,
      entryType: 'article',
      titleZh: '第二篇',
      titleEn: 'Second Article',
      authorsZh: ['李四'],
      authorsEn: [],
      printedStart: 51,
      printedEnd: 100,
      continuationPrintedPages: [],
      sharedContinuationPages: [],
      doi: '',
      articleCode: '',
      expectedPageCount: 50,
      section: '',
      selected: true,
      note: '',
    },
  ];

  const withMatter = attachCoverAndBackEntries(baseArticles, meta);
  assert.equal(withMatter.length, 4);
  assert.equal(withMatter[0].entryType, 'cover');
  assert.equal(isFrontOrBackEntry(withMatter[0]), true);
  assert.equal(buildArticleFilename(withMatter[0]), 'A1.pdf');
  assert.deepEqual(withMatter[0].explicitPdfPages, [1, 2, 3]);

  assert.equal(withMatter[1].id, 'art-1');
  assert.equal(isFrontOrBackEntry(withMatter[1]), false);
  assert.equal(buildArticleFilename(withMatter[1]), 'A2.pdf');

  assert.equal(withMatter[2].id, 'art-2');
  assert.equal(buildArticleFilename(withMatter[2]), 'A3.pdf');

  assert.equal(withMatter[3].entryType, 'back');
  assert.equal(isFrontOrBackEntry(withMatter[3]), true);
  assert.equal(buildArticleFilename(withMatter[3]), 'A4.pdf');
  assert.deepEqual(withMatter[3].explicitPdfPages, [106]);

  // Preserve user edits on re-run
  const edited = withMatter.map((item) =>
    item.entryType === 'cover'
      ? {
          ...item,
          selected: false,
          extraPdfPages: [10],
          excludedPdfPages: [2],
          eraseRegions: [{ id: 'e1', pdfPage: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.2, source: 'manual' as const }],
        }
      : item,
  );
  const reattached = attachCoverAndBackEntries(edited, meta);
  assert.equal(reattached[0].selected, false);
  assert.deepEqual(reattached[0].eraseRegions?.length, 1);
  assert.deepEqual(
    buildArticlePdfPageList(reattached[0], meta.pageOffset, meta.totalPdfPages, true),
    [1, 3, 10],
  );

  // Audit ignores cover/back entries so printed-page ownership stays clean
  const audit = auditCoverage(withMatter, meta, []);
  assert.equal(audit.hasZeroMissingPages, true);
  assert.equal(audit.overlappingPdfPages.length, 0);
  assert.equal(audit.allChecksPassed, true);

  // Manifest CSV includes A1 Cover and A4 Back with blank printed ranges, plus TOC.pdf
  const csv = buildManifestCsv(withMatter, meta, true);
  assert.ok(csv.includes('A1,Front Matter,封面 / 扉页 / 版权页,Cover Pages,,,,,1–3,3,,,A1.pdf'));
  assert.ok(csv.includes('TOC,Front Matter,目录,Table of Contents,,,,,4–5,2,,,TOC.pdf'));
  assert.ok(csv.includes('A4,Back Matter,封底,Back Pages,,,,,106,1,,,A4.pdf'));
});

test('local bilingual TOC & metadata parsers extract all entries cleanly without AI', () => {
  const sampleZhToc = [
    '河 南 科 技 学 院 学 报 渊 自然科学版 冤 第 53 卷 第 4 期 2025 年 8 月',
    '目 次',
    '磷钾试剂调控不同小麦品种耐旱性的研究 李炎艳 , 贺维昭 , 王蒙 渊 1 冤',
    '改性大豆秸秆对 Pb 渊域冤 的吸附效能研究 燕翔 , 刘昕洋 渊 14 冤',
    '基于 改 进 YOLOv5l 的 交通标志检测算法 薛然 , 谢爱真 渊 91 冤',
    '揖 期刊基本参数 铱 CN 41-1417/N 1973 b A4 100 zh P 预 25.00 500 3 2025-04',
  ].join('\n');

  const sampleEnToc = [
    'JOURNAL OF HENAN INSTITUTE OF SCIENCE AND TECHNOLOGY',
    'CONTENTS',
    'Effects of phosphorus and potassium reagents on drought tolerance of different wheat varieties LI Yanyan,HE Weizhao,WANG Meng 渊 1 冤',
    'Modification of soybean straw and its adsorption properties of Pb 渊域冤 YAN Xiang,LIU Xinyang 渊 14 冤',
    'Traffic sign detection algorithm based on improved YOLOv5l XUE Ran,XIE Aizhen 渊 91 冤',
  ].join('\n');

  assert.equal(
    compactCjkSpaces('河 南 科 技 学 院 学 报（ 自然科学版 ）'),
    '河南科技学院学报（自然科学版）',
  );

  const zh = parseChineseTocText(sampleZhToc);
  assert.equal(zh.length, 3);
  assert.equal(zh[0].titleZh, '磷钾试剂调控不同小麦品种耐旱性的研究');
  assert.deepEqual(zh[0].authorsZh, ['李炎艳', '贺维昭', '王蒙']);
  assert.equal(zh[1].titleZh, '改性大豆秸秆对 Pb (Ⅱ) 的吸附效能研究');
  assert.equal(zh[2].titleZh, '基于改进 YOLOv5l 的交通标志检测算法');

  const en = parseEnglishTocText(sampleEnToc);
  assert.equal(en.length, 3);
  assert.equal(en[0].titleEn, 'Effects of phosphorus and potassium reagents on drought tolerance of different wheat varieties');
  assert.deepEqual(en[0].authorsEn, ['LI Yanyan', 'HE Weizhao', 'WANG Meng']);

  const merged = mergeBilingualTocEntries(zh, en);
  assert.equal(merged[1].titleEn, 'Modification of soybean straw and its adsorption properties of Pb (Ⅱ)');

  const d4 = analyzePageDigest(4, sampleZhToc, 106);
  const d5 = analyzePageDigest(5, sampleEnToc, 106);
  const meta = extractJournalMetadataLocal([d4, d5], [4, 5], 'test.pdf');
  assert.equal(meta.titleZh, '河南科技学院学报（自然科学版）');
  assert.equal(meta.volume, '53');
  assert.equal(meta.issue, '4');
  assert.equal(meta.publishDate, '2025-08');
  assert.equal(meta.cn, '41-1417/N');
  assert.equal(meta.expectedArticleCount, 3);
});


