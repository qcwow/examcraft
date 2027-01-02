import type {
  HandwritingDocument,
  HandwritingPage,
  PersonalNoteBlock,
  PersonalNoteDetail,
} from '../../../../shared/contracts/index.ts';

export type NoteDisplayMode = 'empty' | 'text_only' | 'handwriting_only' | 'hybrid';

export interface NormalizedContentBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Checks whether a handwriting page contains real visible ink, shapes, or text elements.
 * Excludes empty strokes and pure pixel-eraser strokes so completely erased pages are treated as blank.
 */
export function hasMeaningfulHandwritingPage(page: HandwritingPage | null | undefined): boolean {
  if (!page) return false;
  const realStrokes = Array.isArray(page.strokes)
    ? page.strokes.filter(
        (s) => s && s.tool !== 'eraser_pixel' && Array.isArray(s.points) && s.points.length > 0
      )
    : [];
  const shapes = Array.isArray(page.shapes) ? page.shapes.length : 0;
  const texts = Array.isArray(page.texts) ? page.texts.length : 0;
  return realStrokes.length > 0 || shapes > 0 || texts > 0;
}

export function isContentBlockMeaningful(
  block: PersonalNoteBlock | null | undefined,
  pageMap?: Map<string, HandwritingPage>
): boolean {
  if (!block) return false;
  switch (block.type) {
    case 'heading':
      return block.text.trim().length > 0;
    case 'text':
      return block.markdown.trim().length > 0;
    case 'formula':
      return block.latex.trim().length > 0;
    case 'code':
      return block.code.trim().length > 0;
    case 'image':
      return block.dataUrl.trim().length > 0;
    case 'question_ref':
      return block.stemPreview.trim().length > 0;
    case 'ai_quote':
      return block.markdown.trim().length > 0;
    case 'handwriting':
      return pageMap ? hasMeaningfulHandwritingPage(pageMap.get(block.pageId)) : false;
    default:
      return false;
  }
}

export function hasNonHandwritingContent(note: PersonalNoteDetail | null | undefined): boolean {
  if (!note) return false;
  const blocks = Array.isArray(note.contentBlocks) ? note.contentBlocks : [];
  for (const b of blocks) {
    if (b.type === 'handwriting') continue;
    if (isContentBlockMeaningful(b)) return true;
  }
  return Boolean(note.plainText && note.plainText.trim().length > 0);
}

export function getNonBlankHandwritingPages(doc: HandwritingDocument | null | undefined): HandwritingPage[] {
  if (!doc || !Array.isArray(doc.pages)) return [];
  return doc.pages.filter((p) => hasMeaningfulHandwritingPage(p));
}

export function hasMeaningfulNoteDetail(note: PersonalNoteDetail | null | undefined): boolean {
  if (!note) return false;
  return hasNonHandwritingContent(note) || getNonBlankHandwritingPages(note.handwritingDoc).length > 0;
}

/**
 * Classifies how the sidebar `QuestionNotePanel` should display a note:
 * - `empty`: compact quick input
 * - `text_only`: rendered Markdown / KaTeX / code + click to edit
 * - `handwriting_only`: full-width smart-cropped vector handwriting preview (hides blank textarea)
 * - `hybrid`: ordered block stream preserving exact user block order
 */
export function classifyNoteDisplayMode(note: PersonalNoteDetail | null | undefined): NoteDisplayMode {
  if (!note) return 'empty';
  const hasInk = getNonBlankHandwritingPages(note.handwritingDoc).length > 0;
  const hasOther = hasNonHandwritingContent(note);
  if (hasInk && hasOther) return 'hybrid';
  if (hasInk) return 'handwriting_only';
  if (hasOther) return 'text_only';
  return 'empty';
}

/**
 * Picks the best initial page index to display in sidebar preview:
 * prefers the user's `lastPageIndex` if it has content, otherwise the first non-blank page, else 0.
 */
export function getPreferredNonBlankPageIndex(
  doc: HandwritingDocument | null | undefined,
  lastPageIndex = 0
): number {
  if (!doc || !Array.isArray(doc.pages) || doc.pages.length === 0) return 0;
  const clamped = Math.max(0, Math.min(doc.pages.length - 1, lastPageIndex));
  if (hasMeaningfulHandwritingPage(doc.pages[clamped])) return clamped;
  const firstNonBlank = doc.pages.findIndex((p) => hasMeaningfulHandwritingPage(p));
  return firstNonBlank >= 0 ? firstNonBlank : clamped;
}

/**
 * Computes tight normalized [0..1] bounding box across all visible strokes, shapes, and texts on a page.
 * Used for non-destructive Smart Content Fit cropping in sidebar previews.
 */
export function computePageContentBounds(page: HandwritingPage | null | undefined): NormalizedContentBounds | null {
  if (!page || !hasMeaningfulHandwritingPage(page)) return null;
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let found = false;

  for (const s of page.strokes || []) {
    if (!s || s.tool === 'eraser_pixel' || !Array.isArray(s.points) || s.points.length === 0) continue;
    found = true;
    if (s.bbox && s.bbox.length === 4) {
      minX = Math.min(minX, s.bbox[0]);
      minY = Math.min(minY, s.bbox[1]);
      maxX = Math.max(maxX, s.bbox[2]);
      maxY = Math.max(maxY, s.bbox[3]);
    } else {
      for (const pt of s.points) {
        minX = Math.min(minX, pt[0]);
        minY = Math.min(minY, pt[1]);
        maxX = Math.max(maxX, pt[0]);
        maxY = Math.max(maxY, pt[1]);
      }
    }
  }

  for (const sh of page.shapes || []) {
    found = true;
    minX = Math.min(minX, sh.x1, sh.x2);
    maxX = Math.max(maxX, sh.x1, sh.x2);
    minY = Math.min(minY, sh.y1, sh.y2);
    maxY = Math.max(maxY, sh.y1, sh.y2);
    if (Array.isArray(sh.points)) {
      for (const pt of sh.points) {
        minX = Math.min(minX, pt[0]);
        maxX = Math.max(maxX, pt[0]);
        minY = Math.min(minY, pt[1]);
        maxY = Math.max(maxY, pt[1]);
      }
    }
  }

  for (const t of page.texts || []) {
    if (!t.text?.trim()) continue;
    found = true;
    const approxWidth = Math.min(0.6, Math.max(0.14, t.text.length * 0.018));
    const approxHeight = Math.max(0.04, (t.fontSize || 18) / Math.max(400, page.height) * 2.2);
    minX = Math.min(minX, t.x);
    maxX = Math.max(maxX, Math.min(1, t.x + approxWidth));
    minY = Math.min(minY, Math.max(0, t.y - approxHeight * 0.5));
    maxY = Math.max(maxY, Math.min(1, t.y + approxHeight));
  }

  if (!found) return null;
  return {
    minX: Math.max(0, Math.min(1, minX)),
    minY: Math.max(0, Math.min(1, minY)),
    maxX: Math.max(0, Math.min(1, maxX)),
    maxY: Math.max(0, Math.min(1, maxY)),
  };
}
