import { extractImages, getDocumentProxy, getResolvedPDFJS } from 'unpdf';
import type { ImportNormalizedBbox, MaterialMediaItem } from '../../../shared/contracts/index.ts';
import { cleanText } from '../../services/parser.ts';
import { saveMaterialMediaBuffer } from '../../services/questionMedia.service.ts';
import { encodeRawPixelsToPngBuffer } from './importImageUtil.ts';

export interface PdfPositionedLine {
  pageNo: number;
  columnIndex: number;
  text: string;
  /** Normalized 0..1000 top-down bounding box [x, y, width, height] */
  bbox: ImportNormalizedBbox;
}

export interface PdfEmbeddedImagePlacement {
  pageNo: number;
  columnIndex: number;
  bbox: ImportNormalizedBbox;
  width: number;
  height: number;
  media: MaterialMediaItem;
}

export interface PdfPageLayoutInfo {
  pageNo: number;
  widthPt: number;
  heightPt: number;
  orientation: 'landscape' | 'portrait';
  columnCount: number;
  columnSplitX: number | null;
  hasSealingLine: boolean;
  hasScoreTable: boolean;
  ignoredChrome: string[];
}

export interface PdfGeometryPageResult {
  pageNo: number;
  text: string;
  lines: PdfPositionedLine[];
  layout: PdfPageLayoutInfo;
  embeddedImages: PdfEmbeddedImagePlacement[];
}

interface RawSpan {
  str: string;
  x: number; // normalized 0..1000
  y: number; // normalized 0..1000 top-down (top edge)
  w: number; // normalized 0..1000
  h: number; // normalized 0..1000
  rotated: boolean;
}

function mulMatrix(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

const SEALING_LINE_RE =
  /^(?:[…\.·\-—_~]{3,}|.*密.*[…\.·\-—_\s]{2,}封.*[…\.·\-—_\s]{2,}线.*|科目\s*专业\s*班级\s*姓名\s*学号|装\s*订\s*线|密\s*封\s*线(?:\s*内\s*不\s*要\s*答\s*题)?)$/;
const PAGE_FOOTER_RE =
  /^(?:第\s*\d+\s*页\s*[,，/]?\s*共\s*\d+\s*页|第\s*\d+\s*页|[-—–]\s*\d+\s*[-—–]|page\s*\d+(?:\s*(?:of|\/)\s*\d+)?|\d+\s*\/\s*\d+)$/i;
const SCORE_TABLE_HEADER_RE =
  /^(?:题\s*号\s*(?:一\s*二|1\s*2).*总\s*分|得\s*分(?:\s*阅卷)?|评卷人|复核人|阅卷教师)$/;

function isExamChromeLine(text: string, bbox: ImportNormalizedBbox): { ignored: boolean; kind?: 'sealing' | 'footer' | 'score_table' } {
  const t = text.trim();
  if (!t) return { ignored: true };
  if (SEALING_LINE_RE.test(t) || (/密/.test(t) && /封/.test(t) && /线/.test(t) && /[…\.·\-]{4,}/.test(t))) {
    return { ignored: true, kind: 'sealing' };
  }
  if (PAGE_FOOTER_RE.test(t) && (bbox[1] < 65 || bbox[1] > 880)) {
    return { ignored: true, kind: 'footer' };
  }
  if (SCORE_TABLE_HEADER_RE.test(t.replace(/\s+/g, ''))) {
    return { ignored: true, kind: 'score_table' };
  }
  // Score grid rows like "题号 一 二 三 四 五 六 七 八 九 十 总分 阅卷教师"
  if (/题号/.test(t) && /总分/.test(t) && /一/.test(t) && /二/.test(t)) {
    return { ignored: true, kind: 'score_table' };
  }
  return { ignored: false };
}

/**
 * Strip inline sealing-line prefix glued onto the start of a real content line
 * (e.g. "…………密…………封…………线………… N8 4 F" -> "N8 4 F").
 */
function stripInlineSealingPrefix(text: string): { cleaned: string; hadSealing: boolean } {
  const m = text.match(/^[…\.·\-—_\s]*密[…\.·\-—_\s]+封[…\.·\-—_\s]+线[…\.·\-—_\s]*(.*)$/);
  if (m) {
    return { cleaned: m[1].trim(), hadSealing: true };
  }
  return { cleaned: text, hadSealing: false };
}

/**
 * Detect whether a page has a clean 2-column gutter using 200-bin horizontal occupancy projection.
 * Excludes top/bottom header-footer bands (e.g. centered "第 1 页，共 2 页") and full-width banners
 * so page footers NEVER obscure the vertical gutter between left & right columns!
 */
function detectTwoColumnSplit(spans: RawSpan[], isLandscape: boolean): number | null {
  if (spans.length < 16) return null;
  // Exclude wide full-page banners, left sealing margin, and top/bottom header-footer strips!
  const bodySpans = spans.filter((s) => !s.rotated && s.x >= 60 && s.w <= 460 && s.y >= 45 && s.y <= 905);
  if (bodySpans.length < 16) return null;

  const bins = new Uint16Array(200); // each bin = 5/1000 width for crisp narrow-gutter detection
  for (const s of bodySpans) {
    const startBin = Math.max(0, Math.min(199, Math.floor(s.x / 5)));
    const endBin = Math.max(startBin, Math.min(199, Math.floor((s.x + Math.max(1, s.w)) / 5)));
    for (let b = startBin; b <= endBin; b++) bins[b] += 1;
  }

  // Search for a clean empty (or ultra-sparse on landscape) vertical gutter in central region [72..132] (x = 360..660)
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  const maxAllowedNoise = 0;

  for (let b = 72; b <= 132; b++) {
    if (bins[b] <= maxAllowedNoise) {
      if (curStart < 0) curStart = b;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  const minGutterBins = isLandscape ? 3 : 5; // 15/1000 on landscape, 25/1000 on portrait
  if (bestStart < 0 || bestLen < minGutterBins) return null;

  const splitX = Math.round((bestStart + bestLen / 2) * 5);
  const leftCount = bodySpans.filter((s) => s.x + s.w * 0.5 < splitX).length;
  const rightCount = bodySpans.filter((s) => s.x + s.w * 0.5 >= splitX).length;

  if (leftCount >= 6 && rightCount >= 6) {
    return splitX;
  }
  return null;
}

/**
 * Group positioned spans inside a single column into clean lines sorted top-to-bottom, left-to-right,
 * inserting spaces faithfully based on horizontal gaps (important for inline choices like "A. 8  B. 4").
 */
function assembleColumnLines(spans: RawSpan[], pageNo: number, columnIndex: number): PdfPositionedLine[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => (Math.abs(a.y - b.y) <= 4 ? a.x - b.x : a.y - b.y));

  const rows: RawSpan[][] = [];
  for (const sp of sorted) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow) {
      rows.push([sp]);
      continue;
    }
    const refY = lastRow[0].y;
    const tol = Math.max(6, Math.min(18, Math.max(lastRow[0].h, sp.h) * 0.65));
    if (Math.abs(sp.y - refY) <= tol) {
      lastRow.push(sp);
    } else {
      rows.push([sp]);
    }
  }

  const out: PdfPositionedLine[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    let lineText = '';
    let minX = 1000;
    let minY = 1000;
    let maxX = 0;
    let maxY = 0;
    let prevEndX = -1;

    for (const sp of row) {
      const piece = sp.str;
      if (!piece) continue;
      if (prevEndX >= 0) {
        const gap = sp.x - prevEndX;
        const spaceThreshold = Math.max(2.5, sp.h * 0.22);
        const wideGapThreshold = Math.max(14, sp.h * 1.1);
        if (gap >= wideGapThreshold && !lineText.endsWith('  ')) {
          lineText += '  ';
        } else if (gap >= spaceThreshold && !lineText.endsWith(' ') && !piece.startsWith(' ')) {
          lineText += ' ';
        }
      }
      lineText += piece;
      prevEndX = sp.x + sp.w;
      minX = Math.min(minX, sp.x);
      minY = Math.min(minY, sp.y);
      maxX = Math.max(maxX, sp.x + sp.w);
      maxY = Math.max(maxY, sp.y + sp.h);
    }

    const trimmed = lineText
      .replace(/\u00a0/g, ' ')
      .replace(/[\uF0E0\uF0AE]/g, '→')
      .replace(/\uF0AC/g, '←')
      .replace(/\uF0DB/g, '⇔')
      .replace(/\uF0DE/g, '⇒')
      .replace(/[ \t]{3,}/g, '  ')
      .trim();
    if (!trimmed) continue;
    const bx = Math.max(0, Math.min(990, Math.round(minX)));
    const by = Math.max(0, Math.min(990, Math.round(minY)));
    const bw = Math.max(10, Math.min(1000 - bx, Math.round(maxX - minX)));
    const bh = Math.max(8, Math.min(1000 - by, Math.round(maxY - minY)));
    out.push({
      pageNo,
      columnIndex,
      text: trimmed,
      bbox: [bx, by, bw, bh],
    });
  }

  return out;
}

/**
 * Stage-1 PDF Geometry & Layout Preprocessor:
 * Extracts native text with exact 0..1000 coordinates, detects landscape/portrait & multi-column reading order,
 * filters vertical sealing lines / score tables / page footers, and extracts embedded raster diagrams with
 * exact page-normalized bounding boxes — 100% pure Node.js with zero Python/binary dependencies!
 */
export async function extractPdfGeometryPages(params: {
  pdfBuffer: Buffer;
  selectedPages: number[];
  courseId: string;
  materialId: string;
  ownerUserId: string;
  maxImages?: number;
}): Promise<{
  totalPages: number;
  pages: PdfGeometryPageResult[];
  extractedMedia: MaterialMediaItem[];
}> {
  const { pdfBuffer, selectedPages, courseId, materialId, ownerUserId, maxImages = 60 } = params;
  const pdf = await getDocumentProxy(new Uint8Array(pdfBuffer));
  const pdfjs = await getResolvedPDFJS();
  const OPS = pdfjs.OPS;
  const totalPages = pdf.numPages || 1;
  const pagesToInspect =
    selectedPages.length > 0
      ? selectedPages.filter((p) => p >= 1 && p <= totalPages)
      : Array.from({ length: totalPages }, (_, i) => i + 1);

  const pageResults: PdfGeometryPageResult[] = [];
  const extractedMedia: MaterialMediaItem[] = [];
  let mediaSortIdx = 0;

  for (const pageNo of pagesToInspect) {
    const page = await pdf.getPage(pageNo);
    const vp = page.getViewport({ scale: 1 });
    const vpW = Math.max(1, vp.width);
    const vpH = Math.max(1, vp.height);
    const isLandscape = vpW > vpH * 1.15;

    // 1. Extract text runs with normalized 0..1000 top-down coordinates
    const tc = await page.getTextContent();
    const rawSpans: RawSpan[] = [];
    let hasSealingLine = false;
    const ignoredChrome: string[] = [];

    for (const item of tc.items) {
      if (!('str' in item)) continue;
      const str = String(item.str || '');
      if (!str.trim()) continue;
      const tr = item.transform as number[];
      const rotated = Math.abs(tr[1]) > 0.5 || Math.abs(tr[2]) > 0.5;
      const fontH = Math.max(6, Math.hypot(tr[2], tr[3]) || Math.abs(item.height || 10));
      const xPt = tr[4];
      const yBottomPt = tr[5];
      const wPt = Math.max(1, Number(item.width || str.length * fontH * 0.5));

      const nx = (xPt / vpW) * 1000;
      const ny = ((vpH - (yBottomPt + fontH)) / vpH) * 1000;
      const nw = (wPt / vpW) * 1000;
      const nh = (fontH / vpH) * 1000;

      if (rotated) {
        // Vertical rotated margin text (e.g. "科目 专业 班级 姓名 学号" on left sealing strip)
        if (nx < 130 || nx > 880) {
          hasSealingLine = true;
          ignoredChrome.push(str.trim());
          continue;
        }
      }

      rawSpans.push({
        str,
        x: Math.max(0, Math.min(1000, nx)),
        y: Math.max(0, Math.min(1000, ny)),
        w: Math.max(1, Math.min(1000, nw)),
        h: Math.max(4, Math.min(200, nh)),
        rotated,
      });
    }

    // 2. Detect 2-column vs 1-column layout & reconstruct column-ordered lines
    const splitX = detectTwoColumnSplit(rawSpans, isLandscape);
    let orderedLines: PdfPositionedLine[] = [];
    if (splitX !== null) {
      const topCrossBanners: RawSpan[] = [];
      const bottomFooters: RawSpan[] = [];
      const col0: RawSpan[] = [];
      const col1: RawSpan[] = [];

      for (const s of rawSpans) {
        if (s.y > 905) {
          bottomFooters.push(s);
        } else if (s.x < splitX - 30 && s.x + s.w > splitX + 30 && s.y < 140) {
          topCrossBanners.push(s);
        } else if (s.x + s.w * 0.35 < splitX) {
          col0.push(s);
        } else {
          col1.push(s);
        }
      }
      orderedLines = [
        ...assembleColumnLines(topCrossBanners, pageNo, 0),
        ...assembleColumnLines(col0, pageNo, 0),
        ...assembleColumnLines(col1, pageNo, 1),
        ...assembleColumnLines(bottomFooters, pageNo, 0),
      ];
    } else {
      orderedLines = assembleColumnLines(rawSpans, pageNo, 0);
    }

    // 3. Filter exam chrome (sealing lines, score summary grids, page footers) cleanly
    let hasScoreTable = false;
    const cleanLines: PdfPositionedLine[] = [];
    for (const ln of orderedLines) {
      const stripped = stripInlineSealingPrefix(ln.text);
      if (stripped.hadSealing) {
        hasSealingLine = true;
        if (!stripped.cleaned) {
          ignoredChrome.push(ln.text.slice(0, 40));
          continue;
        }
        ln.text = stripped.cleaned;
      }
      const chrome = isExamChromeLine(ln.text, ln.bbox);
      if (chrome.ignored) {
        if (chrome.kind === 'sealing') hasSealingLine = true;
        if (chrome.kind === 'score_table') hasScoreTable = true;
        ignoredChrome.push(ln.text.slice(0, 40));
        continue;
      }
      cleanLines.push(ln);
    }

    // 4. Extract embedded raster images + exact operator-list CTM normalized bounding boxes!
    const embeddedImages: PdfEmbeddedImagePlacement[] = [];
    if (extractedMedia.length < maxImages) {
      try {
        const opList = await page.getOperatorList();
        let ctm = [1, 0, 0, 1, 0, 0];
        const stack: number[][] = [];
        const placements: Array<{ bbox: ImportNormalizedBbox; columnIndex: number }> = [];

        for (let i = 0; i < opList.fnArray.length; i++) {
          const fn = opList.fnArray[i];
          const args = opList.argsArray[i];
          if (fn === OPS.save) {
            stack.push([...ctm]);
          } else if (fn === OPS.restore) {
            ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
          } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
            ctm = mulMatrix(ctm, args as number[]);
          } else if (
            fn === OPS.paintImageXObject ||
            fn === OPS.paintInlineImageXObject ||
            fn === OPS.paintImageXObjectRepeat
          ) {
            const x1 = ctm[4];
            const y1 = ctm[5];
            const wPt = Math.hypot(ctm[0], ctm[1]);
            const hPt = Math.hypot(ctm[2], ctm[3]);
            if (wPt < 18 || hPt < 18) continue;
            const nx = Math.max(0, Math.min(990, Math.round((x1 / vpW) * 1000)));
            const ny = Math.max(0, Math.min(990, Math.round(((vpH - (y1 + hPt)) / vpH) * 1000)));
            const nw = Math.max(20, Math.min(1000 - nx, Math.round((wPt / vpW) * 1000)));
            const nh = Math.max(20, Math.min(1000 - ny, Math.round((hPt / vpH) * 1000)));
            const colIdx = splitX !== null && nx + nw * 0.35 >= splitX ? 1 : 0;
            placements.push({ bbox: [nx, ny, nw, nh], columnIndex: colIdx });
          }
        }

        const rawImgs = await extractImages(pdf, pageNo);
        for (let idx = 0; idx < rawImgs.length; idx++) {
          if (extractedMedia.length >= maxImages) break;
          const img = rawImgs[idx];
          if (!img || img.width < 40 || img.height < 40) continue;
          const ch = img.channels === 1 || img.channels === 3 || img.channels === 4 ? img.channels : 3;
          let pngBuf: Buffer;
          try {
            pngBuf = encodeRawPixelsToPngBuffer(img.data, img.width, img.height, ch);
          } catch {
            continue;
          }
          if (pngBuf.length < 300) continue;
          const placement = placements[idx] || {
            bbox: [100, Math.min(850, 120 + idx * 200), 800, 160] as ImportNormalizedBbox,
            columnIndex: 0,
          };
          // Build context text from the nearest preceding lines in the same column
          const nearbyText = cleanLines
            .filter((l) => l.columnIndex === placement.columnIndex && l.bbox[1] <= placement.bbox[1] + 40)
            .slice(-4)
            .map((l) => l.text)
            .join('\n')
            .slice(0, 400);

          const media = saveMaterialMediaBuffer({
            materialId,
            courseId,
            buffer: pngBuf,
            pageNumber: pageNo,
            sortOrder: mediaSortIdx++,
            originalRef: `pdf:unpdf:p${pageNo}:img${idx + 1}`,
            caption: `第 ${pageNo} 页原卷图示 ${idx + 1}`,
            contextText: nearbyText || `第 ${pageNo} 页嵌入式原卷图示`,
            extractionMethod: 'pdf_extract',
            bbox: placement.bbox,
            visibility: 'private',
            ownerUserId,
          });
          extractedMedia.push(media);
          embeddedImages.push({
            pageNo,
            columnIndex: placement.columnIndex,
            bbox: placement.bbox,
            width: img.width,
            height: img.height,
            media,
          });
        }
      } catch {
        // Non-fatal: embedded image extraction can fall back to pdfimages / page render crop
      }
    }

    const pageText = cleanText(cleanLines.map((l) => l.text).join('\n'));
    pageResults.push({
      pageNo,
      text: pageText,
      lines: cleanLines,
      layout: {
        pageNo,
        widthPt: Math.round(vpW),
        heightPt: Math.round(vpH),
        orientation: isLandscape ? 'landscape' : 'portrait',
        columnCount: splitX !== null ? 2 : 1,
        columnSplitX: splitX,
        hasSealingLine,
        hasScoreTable,
        ignoredChrome: Array.from(new Set(ignoredChrome)).slice(0, 20),
      },
      embeddedImages,
    });
  }

  return {
    totalPages,
    pages: pageResults,
    extractedMedia,
  };
}
