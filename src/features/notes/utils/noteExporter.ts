import type {
  HandwritingDocument,
  HandwritingPage,
  HandwritingShapeElement,
  HandwritingStroke,
  HandwritingTextElement,
  PersonalNoteDetail,
} from '../../../../shared/contracts/index.ts';
import { drawShape, drawStroke, drawTextElement, renderPageToContext } from '../../handwriting/engine/canvasRenderer';
import { isPageNonBlank } from '../../handwriting/engine/geometry';
import { computePageContentBounds } from './noteContentUtils';

const SMART_PREVIEW_CACHE_MAX = 48;
const smartPreviewCache = new Map<string, { dataUrl: string; width: number; height: number; cropped: boolean }>();

export function clearSmartPreviewCache(): void {
  smartPreviewCache.clear();
}

/**
 * Renders a crisp, Retina-ready preview image for a single handwriting page.
 * When `smartCrop` is true, computes tight bounds of real strokes/shapes/texts and crops with
 * comfortable margins so top-half formulas fill the sidebar without wasting vertical space —
 * NEVER modifying original stroke coordinates or page dimensions.
 */
export function renderSmartHandwritingPreview(
  page: HandwritingPage | null | undefined,
  options?: {
    maxWidthPx?: number;
    dpr?: number;
    smartCrop?: boolean;
    darkPaper?: boolean;
    cacheBust?: string;
  }
): { dataUrl: string; width: number; height: number; cropped: boolean } | null {
  if (!page || typeof document === 'undefined' || !isPageNonBlank(page)) return null;
  const maxWidthPx = Math.max(240, Math.min(960, options?.maxWidthPx ?? 560));
  const dpr = Math.max(1, Math.min(2, options?.dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)));
  const smartCrop = options?.smartCrop ?? true;
  const darkPaper = options?.darkPaper ?? false;

  const contentSig = `${page.strokes.length}:${page.shapes.length}:${page.texts.length}:${page.template}:${page.orientation}`;
  const cacheKey = `${page.id}:${page.updatedAt || ''}:${contentSig}:${maxWidthPx}:${dpr}:${smartCrop ? 'c' : 'f'}:${darkPaper ? 'd' : 'l'}:${options?.cacheBust || ''}`;
  const cached = smartPreviewCache.get(cacheKey);
  if (cached) {
    smartPreviewCache.delete(cacheKey);
    smartPreviewCache.set(cacheKey, cached);
    return cached;
  }

  const targetPixelW = Math.round(maxWidthPx * dpr);
  const fullScale = targetPixelW / Math.max(1, page.width);
  const fullW = targetPixelW;
  const fullH = Math.max(120, Math.round(page.height * fullScale));

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = fullW;
  srcCanvas.height = fullH;
  const sCtx = srcCanvas.getContext('2d');
  if (!sCtx) return null;
  renderPageToContext(sCtx, page, fullW, fullH, { darkPaper, exportMode: false });

  let outResult: { dataUrl: string; width: number; height: number; cropped: boolean };
  const bounds = smartCrop ? computePageContentBounds(page) : null;

  if (smartCrop && bounds) {
    const padX = 0.06;
    const padY = 0.05;
    let y0 = Math.max(0, bounds.minY - padY);
    let y1 = Math.min(1, bounds.maxY + padY);
    // Keep at least 36% of page height visible so a single thin line stays legible & well-proportioned
    const minSpanY = 0.36;
    if (y1 - y0 < minSpanY) {
      const center = (y0 + y1) / 2;
      y0 = Math.max(0, center - minSpanY / 2);
      y1 = Math.min(1, y0 + minSpanY);
      if (y1 - y0 < minSpanY) y0 = Math.max(0, y1 - minSpanY);
    }
    // Preserve full page width when strokes span horizontally; crop gently horizontally only if ink is very narrow
    let x0 = 0;
    let x1 = 1;
    if (bounds.maxX - bounds.minX < 0.72) {
      x0 = Math.max(0, bounds.minX - padX);
      x1 = Math.min(1, bounds.maxX + padX);
      if (x1 - x0 < 0.68) {
        const cx = (x0 + x1) / 2;
        x0 = Math.max(0, cx - 0.34);
        x1 = Math.min(1, x0 + 0.68);
        if (x1 - x0 < 0.68) x0 = Math.max(0, x1 - 0.68);
      }
    }

    const actuallyCropped = y1 - y0 < 0.9 || x1 - x0 < 0.94;
    if (actuallyCropped) {
      const sx = Math.floor(x0 * fullW);
      const sy = Math.floor(y0 * fullH);
      const sw = Math.max(120, Math.ceil((x1 - x0) * fullW));
      const sh = Math.max(100, Math.ceil((y1 - y0) * fullH));
      const outCanvas = document.createElement('canvas');
      outCanvas.width = sw;
      outCanvas.height = sh;
      const oCtx = outCanvas.getContext('2d');
      if (oCtx) {
        oCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
        outResult = {
          dataUrl: outCanvas.toDataURL('image/png'),
          width: Math.round(sw / dpr),
          height: Math.round(sh / dpr),
          cropped: true,
        };
      } else {
        outResult = {
          dataUrl: srcCanvas.toDataURL('image/png'),
          width: Math.round(fullW / dpr),
          height: Math.round(fullH / dpr),
          cropped: false,
        };
      }
    } else {
      outResult = {
        dataUrl: srcCanvas.toDataURL('image/png'),
        width: Math.round(fullW / dpr),
        height: Math.round(fullH / dpr),
        cropped: false,
      };
    }
  } else {
    outResult = {
      dataUrl: srcCanvas.toDataURL('image/png'),
      width: Math.round(fullW / dpr),
      height: Math.round(fullH / dpr),
      cropped: false,
    };
  }

  smartPreviewCache.set(cacheKey, outResult);
  if (smartPreviewCache.size > SMART_PREVIEW_CACHE_MAX) {
    const oldest = smartPreviewCache.keys().next().value;
    if (oldest) smartPreviewCache.delete(oldest);
  }
  return outResult;
}

/**
 * Generates a lightweight JPEG preview thumbnail for the first non-blank handwriting page
 * (used for instant grid-view thumbnails without mounting live canvases in the list).
 */
export function renderHandwritingPageThumbnail(
  page: HandwritingPage | null | undefined,
  maxEdgePx = 360
): string | null {
  if (!page || typeof document === 'undefined' || !isPageNonBlank(page)) return null;
  const scale = maxEdgePx / Math.max(page.width, page.height);
  const w = Math.max(160, Math.round(page.width * scale));
  const h = Math.max(160, Math.round(page.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  renderPageToContext(ctx, page, w, h, { darkPaper: false, exportMode: false });
  return canvas.toDataURL('image/jpeg', 0.78);
}

export function renderFirstNonBlankNoteThumbnail(doc: HandwritingDocument | null | undefined): string | null {
  if (!doc || !Array.isArray(doc.pages) || doc.pages.length === 0) return null;
  const target = doc.pages.find((p) => isPageNonBlank(p)) || null;
  return renderHandwritingPageThumbnail(target, 360);
}

/**
 * Renders a full handwriting page to a high-DPI PNG data URL (optionally omitting grid/ruled guide lines).
 */
export function renderPageToHdPngDataUrl(
  page: HandwritingPage,
  options?: { includePaperBackground?: boolean; maxEdgePx?: number }
): string {
  const maxEdge = options?.maxEdgePx ?? 1650;
  const scale = maxEdge / Math.max(page.width, page.height);
  const w = Math.max(600, Math.round(page.width * scale));
  const h = Math.max(600, Math.round(page.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const pageToRender: HandwritingPage =
    options?.includePaperBackground === false ? { ...page, template: 'blank' } : page;
  renderPageToContext(ctx, pageToRender, w, h, { darkPaper: false, exportMode: true });
  return canvas.toDataURL('image/png');
}

/**
 * Renders ONLY a lasso-selected region of vector elements cleanly cropped onto white paper
 * for Vision AI handwriting recognition (`问 AI`).
 */
export function renderSelectionToVisionDataUrl(
  payload: {
    strokes: HandwritingStroke[];
    shapes: HandwritingShapeElement[];
    texts: HandwritingTextElement[];
  },
  pageWidth = 1000,
  pageHeight = 1414
): string {
  if (typeof document === 'undefined') return '';
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const s of payload.strokes) {
    if (s.bbox[0] < minX) minX = s.bbox[0];
    if (s.bbox[1] < minY) minY = s.bbox[1];
    if (s.bbox[2] > maxX) maxX = s.bbox[2];
    if (s.bbox[3] > maxY) maxY = s.bbox[3];
  }
  for (const sh of payload.shapes) {
    minX = Math.min(minX, sh.x1, sh.x2);
    maxX = Math.max(maxX, sh.x1, sh.x2);
    minY = Math.min(minY, sh.y1, sh.y2);
    maxY = Math.max(maxY, sh.y1, sh.y2);
  }
  for (const t of payload.texts) {
    minX = Math.min(minX, t.x);
    maxX = Math.max(maxX, Math.min(1, t.x + 0.25));
    minY = Math.min(minY, Math.max(0, t.y - 0.04));
    maxY = Math.max(maxY, Math.min(1, t.y + 0.04));
  }
  if (minX >= maxX || minY >= maxY) return '';

  // Render full logical canvas then crop around the selection with generous margin for AI readability
  const fullW = pageWidth;
  const fullH = pageHeight;
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = fullW;
  srcCanvas.height = fullH;
  const sCtx = srcCanvas.getContext('2d');
  if (!sCtx) return '';
  sCtx.fillStyle = '#ffffff';
  sCtx.fillRect(0, 0, fullW, fullH);
  for (const s of payload.strokes) drawStroke(sCtx, s, fullW, fullH, { darkPaper: false });
  for (const sh of payload.shapes) drawShape(sCtx, sh, fullW, fullH);
  for (const t of payload.texts) drawTextElement(sCtx, t, fullW, fullH);

  const pad = 36;
  const sx = Math.max(0, Math.floor(minX * fullW - pad));
  const sy = Math.max(0, Math.floor(minY * fullH - pad));
  const sw = Math.min(fullW - sx, Math.ceil((maxX - minX) * fullW + pad * 2));
  const sh = Math.min(fullH - sy, Math.ceil((maxY - minY) * fullH + pad * 2));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = Math.max(200, sw);
  outCanvas.height = Math.max(120, sh);
  const oCtx = outCanvas.getContext('2d');
  if (!oCtx) return '';
  oCtx.fillStyle = '#ffffff';
  oCtx.fillRect(0, 0, outCanvas.width, outCanvas.height);
  oCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return outCanvas.toDataURL('image/jpeg', 0.9);
}

function triggerFileDownload(blobOrDataUrl: Blob | string, filename: string): void {
  const a = document.createElement('a');
  if (typeof blobOrDataUrl === 'string') {
    a.href = blobOrDataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  const url = URL.createObjectURL(blobOrDataUrl);
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadPageAsPng(
  page: HandwritingPage,
  noteTitle: string,
  pageIndex: number,
  includePaperBackground = true
): void {
  const dataUrl = renderPageToHdPngDataUrl(page, { includePaperBackground, maxEdgePx: 1650 });
  if (!dataUrl) return;
  const safeName = (noteTitle || '手写笔记').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40);
  triggerFileDownload(dataUrl, `${safeName}_P${pageIndex + 1}.png`);
}

export function downloadNoteAsEditableBackup(note: PersonalNoteDetail): void {
  const payload = {
    format: 'examcraft-personal-note-v1',
    exportedAt: new Date().toISOString(),
    note,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const safeName = (note.title || '个人笔记').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40);
  triggerFileDownload(blob, `${safeName}.examcraft-note.json`);
}

function escapeHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Memory-safe PDF export via native browser print-to-PDF window:
 * - Preserves Chinese typography, formulas, code blocks, images, and multi-page vector handwriting
 *   (including portrait & landscape pages and partial erases!).
 * - Renders pages sequentially onto a single reusable canvas to avoid exhausting iPad/browser memory.
 */
export function exportNoteToPdfPrint(
  note: PersonalNoteDetail,
  options?: { includePaperBackground?: boolean }
): boolean {
  const includeBg = options?.includePaperBackground ?? true;
  const win = window.open('', '_blank', 'width=960,height=780');
  if (!win) return false;

  const pageMap = new Map<string, HandwritingPage>();
  for (const p of note.handwritingDoc?.pages || []) {
    pageMap.set(p.id, p);
  }
  const renderedPageIds = new Set<string>();
  const sectionsHtml: string[] = [];

  // Render ordered hybrid blocks first
  for (const blk of note.contentBlocks || []) {
    if (blk.type === 'heading') {
      const tag = blk.level === 1 ? 'h1' : blk.level === 3 ? 'h3' : 'h2';
      sectionsHtml.push(`<${tag} class="blk-h">${escapeHtml(blk.text)}</${tag}>`);
    } else if (blk.type === 'text' && blk.markdown.trim()) {
      sectionsHtml.push(`<div class="blk-text">${escapeHtml(blk.markdown).replace(/\n/g, '<br/>')}</div>`);
    } else if (blk.type === 'formula' && blk.latex.trim()) {
      sectionsHtml.push(
        `<div class="blk-formula"><code>${escapeHtml(blk.latex)}</code>${blk.caption ? `<div class="cap">${escapeHtml(blk.caption)}</div>` : ''}</div>`
      );
    } else if (blk.type === 'code' && blk.code.trim()) {
      sectionsHtml.push(`<pre class="blk-code"><code>${escapeHtml(blk.code)}</code></pre>`);
    } else if (blk.type === 'question_ref') {
      sectionsHtml.push(
        `<div class="blk-quote"><strong>题目引用</strong><div>${escapeHtml(blk.stemPreview)}</div></div>`
      );
    } else if (blk.type === 'ai_quote') {
      sectionsHtml.push(
        `<div class="blk-quote"><strong>${escapeHtml(blk.sourceLabel)}</strong><div>${escapeHtml(blk.markdown).replace(/\n/g, '<br/>')}</div></div>`
      );
    } else if (blk.type === 'image' && blk.dataUrl) {
      sectionsHtml.push(
        `<figure class="blk-img"><img src="${blk.dataUrl}" />${blk.caption ? `<figcaption>${escapeHtml(blk.caption)}</figcaption>` : ''}</figure>`
      );
    } else if (blk.type === 'handwriting') {
      const pg = pageMap.get(blk.pageId);
      if (pg) {
        renderedPageIds.add(pg.id);
        const png = renderPageToHdPngDataUrl(pg, { includePaperBackground: includeBg, maxEdgePx: 1400 });
        if (png) {
          sectionsHtml.push(
            `<figure class="hw-page ${pg.orientation === 'landscape' ? 'landscape' : ''}"><img src="${png}" />${blk.caption ? `<figcaption>${escapeHtml(blk.caption)}</figcaption>` : ''}</figure>`
          );
        }
      }
    }
  }

  // Append any handwriting pages not explicitly referenced by a block
  for (const pg of note.handwritingDoc?.pages || []) {
    if (renderedPageIds.has(pg.id) || !isPageNonBlank(pg)) continue;
    const png = renderPageToHdPngDataUrl(pg, { includePaperBackground: includeBg, maxEdgePx: 1400 });
    if (png) {
      sectionsHtml.push(
        `<figure class="hw-page ${pg.orientation === 'landscape' ? 'landscape' : ''}"><img src="${png}" /><figcaption>${escapeHtml(pg.label || `第 ${pg.order + 1} 页`)}</figcaption></figure>`
      );
    }
  }

  win.document.open();
  win.document.write(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(note.title)} - ExamCraft 个人笔记</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #0f172a; margin: 24px; line-height: 1.65; }
  .header { border-bottom: 2px solid #e2e8f0; padding-bottom: 12px; margin-bottom: 18px; }
  .header h1 { margin: 0 0 6px; font-size: 22px; }
  .meta { font-size: 12px; color: #64748b; }
  .blk-h { margin: 16px 0 8px; }
  .blk-text { margin: 10px 0; font-size: 14px; }
  .blk-formula { margin: 12px 0; padding: 10px 14px; background: #f8fafc; border-left: 3px solid #6366f1; font-size: 14px; }
  .blk-code { margin: 12px 0; padding: 12px; background: #0f172a; color: #f8fafc; border-radius: 8px; overflow-x: auto; font-size: 12px; }
  .blk-quote { margin: 12px 0; padding: 10px 14px; background: #eef2ff; border-radius: 8px; font-size: 13px; }
  .blk-img, .hw-page { margin: 16px 0; text-align: center; page-break-inside: avoid; }
  .blk-img img, .hw-page img { max-width: 100%; max-height: 92vh; border: 1px solid #e2e8f0; border-radius: 8px; }
  figcaption, .cap { font-size: 11px; color: #64748b; margin-top: 6px; }
  @media print { body { margin: 12mm; } .hw-page { page-break-after: auto; } }
</style>
</head>
<body>
  <div class="header">
    <h1>${escapeHtml(note.title)}</h1>
    <div class="meta">${escapeHtml(note.courseName)}${note.chapterTitle ? ` · ${escapeHtml(note.chapterTitle)}` : ''} · 导出于 ${new Date().toLocaleString('zh-CN')}</div>
  </div>
  ${sectionsHtml.join('\n') || '<p>（空白笔记）</p>'}
  <script>window.onload = function () { setTimeout(function () { window.print(); }, 250); };</script>
</body>
</html>`);
  win.document.close();
  return true;
}
