import fs from 'node:fs/promises';
import path from 'node:path';
import mammoth from 'mammoth';
import JSZip from 'jszip';
import { extractText } from 'unpdf';
import { ocrImageFile } from './ocr.ts';

export interface ParsedDocument {
  text: string;
  fileType: string;
  pageOrSlideCount?: number;
  needsOcr?: boolean;
  pagesText?: string[];
}

export interface SplitChapter {
  title: string;
  content: string;
}

export function cleanText(raw: string): string {
  // Normalize Kangxi / CJK radical compatibility chars (e.g. ⽹ -> 网, ⽤ -> 用, ⻓ -> 长) without altering punctuation
  let text = raw.replace(/[\u2E80-\u2FDF]/g, (ch) => ch.normalize('NFKC'));
  text = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n');

  // Remove spurious OCR single spaces between Chinese characters (e.g. "计 算 机 网 络" -> "计算机网络")
  const cjkGap = /([\u4e00-\u9fa5，。、；：？！（）《》“”]) +([\u4e00-\u9fa5，。、；：？！（）《》“”])/g;
  for (let pass = 0; pass < 3; pass++) {
    text = text.replace(cjkGap, '$1$2');
  }
  return text.trim();
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

async function parsePptxBuffer(buffer: Buffer): Promise<{ text: string; slides: number }> {
  const zip = await JSZip.loadAsync(buffer);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
      return na - nb;
    });

  const slideTexts: string[] = [];
  for (let i = 0; i < slideFiles.length; i++) {
    const xml = await zip.files[slideFiles[i]].async('string');
    const paragraphs = xml.match(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g) || [];
    const lines: string[] = [];
    for (const p of paragraphs) {
      const runs = p.match(/<(?:a:t|m:t)[^>]*>([\s\S]*?)<\/(?:a:t|m:t)>/g) || [];
      const line = runs
        .map((r) => decodeXmlEntities(r.replace(/<[^>]+>/g, '')))
        .join('')
        .trim();
      if (line) lines.push(line);
    }
    if (lines.length > 0) {
      slideTexts.push(`## 第 ${i + 1} 页：${lines[0]}\n\n${lines.slice(1).join('\n')}`.trim());
    }
  }

  return {
    text: cleanText(slideTexts.join('\n\n---\n\n')),
    slides: slideFiles.length,
  };
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);

export async function parseUploadedFile(filePath: string, originalName: string): Promise<ParsedDocument> {
  const ext = path.extname(originalName).toLowerCase();

  // Direct image upload -> immediate local Tesseract OCR (Chinese + English)
  if (IMAGE_EXTENSIONS.has(ext)) {
    const ocrText = await ocrImageFile(filePath);
    return {
      text: cleanText(ocrText),
      fileType: ext.replace('.', ''),
      pageOrSlideCount: 1,
    };
  }

  const buffer = await fs.readFile(filePath);

  if (ext === '.pdf') {
    const uint8 = new Uint8Array(buffer);
    let pages: string[] = [];
    let totalPages = 0;
    try {
      const result = await extractText(uint8, { mergePages: false });
      pages = Array.isArray(result.text) ? result.text.map((p) => String(p || '').trim()) : [String(result.text || '').trim()];
      totalPages = result.totalPages || pages.length;
    } catch {
      pages = [];
      totalPages = 0;
    }

    const nonEmptyPages = pages.filter((p) => p.length > 0);
    const realCharCount = nonEmptyPages.reduce((sum, p) => sum + p.length, 0);
    const isScanned = realCharCount < 50 || (totalPages >= 5 && realCharCount / Math.max(1, totalPages) < 20);

    if (isScanned) {
      return {
        text: '',
        fileType: 'pdf',
        pageOrSlideCount: totalPages,
        needsOcr: true,
        pagesText: pages,
      };
    }

    return {
      text: cleanText(nonEmptyPages.join('\n\n')),
      fileType: 'pdf',
      pageOrSlideCount: totalPages,
      needsOcr: false,
      pagesText: pages,
    };
  }

  if (ext === '.docx') {
    const res = await mammoth.extractRawText({ buffer });
    return {
      text: cleanText(res.value || ''),
      fileType: 'docx',
    };
  }

  if (ext === '.pptx') {
    const res = await parsePptxBuffer(buffer);
    return {
      text: res.text,
      fileType: 'pptx',
      pageOrSlideCount: res.slides,
    };
  }

  if (ext === '.md' || ext === '.markdown' || ext === '.txt' || ext === '.tex' || ext === '.csv') {
    return {
      text: cleanText(buffer.toString('utf-8')),
      fileType: ext.replace('.', ''),
    };
  }

  return {
    text: cleanText(buffer.toString('utf-8')),
    fileType: ext.replace('.', '') || 'text',
  };
}

const TIER1_CHAPTER_PATTERNS = [
  /^(?:第\s*[零一二三四五六七八九十百千万0-9]+\s*[章讲篇单元](?:\s|$|[：:.\-—，,]))/,
  /^(?:导\s*论|绪\s*论|引\s*言|总\s*论|结\s*语|附\s*录\s*[A-Z0-9一二三四五六七八九十]*)$/,
  /^(?:Chapter|CHAPTER|Unit|UNIT|Lecture|LECTURE|Part|PART)\s+[0-9IVX]+(?:\s|$|[:.\-—])[^\n]{0,70}$/,
  /^#\s+([^\n]{1,80})$/,
];

const TIER2_SECTION_PATTERNS = [
  /^(?:第\s*[零一二三四五六七八九十百千万0-9]+\s*节(?:\s|$|[：:.\-—])[^\n]{0,65})$/,
  /^##\s+[^\n]{1,80}$/,
];

function parseChineseOrArabicNum(raw: string): number | null {
  const s = raw.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const map: Record<string, number> = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [left, right] = s.split('十');
    const tens = left ? (map[left] ?? 1) : 1;
    const ones = right ? (map[right] ?? 0) : 0;
    return tens * 10 + ones;
  }
  return map[s] ?? null;
}

function extractChapterNumber(line: string): number | null {
  const m = line.trim().match(/^第\s*([零一二三四五六七八九十0-9]{1,4})\s*[章讲篇单元](?![中里内的之])/);
  if (!m) return null;
  return parseChineseOrArabicNum(m[1]);
}

function cleanChapterTitle(raw: string): string {
  return raw
    .replace(/^#+\s*/, '')
    // Strip trailing OCR dot/colon/page number noise like "… ：37", "• •373", " ：57", "39", " 17"
    .replace(/[\s•·.…：:，,]+(\d{1,4})?\s*$/, '')
    .replace(/([\u4e00-\u9fa5])(\d{1,4})$/, '$1')
    // Normalize spacing after 第X章
    .replace(/^(第\s*[零一二三四五六七八九十0-9]+\s*[章讲篇单元])[\s：:，,•·]+/, '$1 ')
    .replace(/^(第\s*[零一二三四五六七八九十0-9]+\s*[章讲篇单元])([\u4e00-\u9fa5])/, '$1 $2')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isRunningPageHeader(line: string): boolean {
  const trimmed = line.trim();
  if (/\s+\d{1,4}$/.test(trimmed)) return true;
  if (/^\d{1,4}\s+/.test(trimmed)) return true;
  if (/[.…·]{3,}\s*\d+$/.test(trimmed)) return true;
  return false;
}

function normalizeHeadingKey(title: string): string {
  return cleanChapterTitle(title).replace(/\s+/g, '').toLowerCase();
}

function isTier1Heading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 85) return false;
  if (trimmed.startsWith('<!--') || trimmed.startsWith('```') || trimmed.startsWith('[第 ')) return false;
  // Reject prose sentences referencing another chapter, e.g. "第7章中介绍）。"
  if (/[。）】]$/.test(trimmed) || /^第\s*[0-9一二三四五六七八九十]+\s*章[中里内的之]/.test(trimmed)) return false;
  if (isRunningPageHeader(trimmed)) return false;
  return TIER1_CHAPTER_PATTERNS.some((re) => re.test(trimmed));
}

function isTier2Heading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 85) return false;
  if (trimmed.startsWith('<!--') || trimmed.startsWith('```') || trimmed.startsWith('[第 ')) return false;
  if (isRunningPageHeader(trimmed)) return false;
  return TIER2_SECTION_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Specialized Chinese numbered-chapter splitter (第1章..第N章 / 第一章..第十七章).
 * Automatically detects and skips early Table-of-Contents passes, skips repeated running page headers,
 * and cleans OCR artifacts from chapter titles.
 */
function splitByNumberedChapters(lines: string[]): { lineIdx: number; title: string }[] | null {
  interface Candidate {
    lineIdx: number;
    chNum: number | null; // null for 导论 / 结语
    specialKind?: 'intro' | 'outro';
    title: string;
    isHeaderLike: boolean;
  }

  const candidates: Candidate[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.length > 65) continue;
    if (trimmed.startsWith('<!--') || trimmed.startsWith('```') || trimmed.startsWith('[第 ')) continue;
    if (/[。！？）)】]$/.test(trimmed)) continue;

    // Special intro/outro headings (导论 / 绪论 / 结语)
    const stripped = trimmed.replace(/\s+\d{1,4}$/, '').trim();
    if (/^(?:导\s*论|绪\s*论)$/.test(stripped)) {
      candidates.push({ lineIdx: i, chNum: null, specialKind: 'intro', title: stripped.replace(/\s+/g, ' '), isHeaderLike: /\d+$/.test(trimmed) });
      continue;
    }
    if (/^(?:结\s*语)$/.test(stripped)) {
      candidates.push({ lineIdx: i, chNum: null, specialKind: 'outro', title: stripped.replace(/\s+/g, ' '), isHeaderLike: /\d+$/.test(trimmed) });
      continue;
    }

    const chNum = extractChapterNumber(trimmed);
    if (chNum !== null && chNum >= 1 && chNum <= 40) {
      let title = cleanChapterTitle(trimmed);
      // Merge wrapped 2nd line of Chinese chapter titles (like "第二章 以中国式现代化全面推进" + "中华民族伟大复兴")
      const nextLine = (lines[i + 1] || '').trim();
      if (
        !/\d{1,4}$/.test(trimmed) &&
        nextLine &&
        nextLine.length <= 16 &&
        !/^[第0-9一二三四五六七八九十(#\[]/.test(nextLine) &&
        !isRunningPageHeader(nextLine) &&
        /^[的之]?[\u4e00-\u9fa5“”《》a-zA-Z0-9、（）()]+$/.test(nextLine) &&
        !/(学习要点|内容提要|思考题|本章小结)/.test(nextLine) &&
        (/[、和与推进重点统一构建]$/.test(title) || (title.length >= 10 && title.length <= 20))
      ) {
        title = `${title}${nextLine}`;
      }
      candidates.push({
        lineIdx: i,
        chNum,
        title,
        isHeaderLike: /[\s•·.…：:]\d{1,4}$|\d{1,4}$/.test(trimmed),
      });
    }
  }

  const numbered = candidates.filter((c) => c.chNum !== null);
  const distinctNums = new Set(numbered.map((c) => c.chNum));
  if (distinctNums.size < 2) return null;

  // Detect early TOC pass: if chNum=1 appears in first 15% of lines AND chNum=1 appears again later after >=3 other chapter numbers
  let bodyStartLine = 0;
  const ch1List = numbered.filter((c) => c.chNum === 1);
  if (ch1List.length >= 2) {
    const firstCh1 = ch1List[0];
    const laterCh1 = ch1List.find((c) => {
      if (c.lineIdx <= firstCh1.lineIdx + 30) return false;
      const betweenNums = new Set(
        numbered.filter((x) => x.lineIdx > firstCh1.lineIdx && x.lineIdx < c.lineIdx).map((x) => x.chNum)
      );
      return betweenNums.size >= 3;
    });
    if (laterCh1 && firstCh1.lineIdx < lines.length * 0.25) {
      bodyStartLine = laterCh1.lineIdx;
    }
  }

  // Build monotonic chapter list starting from bodyStartLine
  const picked: { lineIdx: number; title: string; chNum: number | null; specialKind?: string }[] = [];
  let maxChNumSeen = 0;
  let hasIntro = false;
  let hasOutro = false;

  for (const c of candidates) {
    if (c.lineIdx < bodyStartLine) continue;

    if (c.specialKind === 'intro') {
      if (!hasIntro && maxChNumSeen === 0 && !c.isHeaderLike) {
        picked.push({ lineIdx: c.lineIdx, title: c.title, chNum: null, specialKind: 'intro' });
        hasIntro = true;
      }
      continue;
    }

    if (c.specialKind === 'outro') {
      if (!hasOutro && maxChNumSeen >= 2 && !c.isHeaderLike) {
        picked.push({ lineIdx: c.lineIdx, title: c.title, chNum: null, specialKind: 'outro' });
        hasOutro = true;
      }
      continue;
    }

    if (c.chNum !== null) {
      // Strictly accept next chapter in order (allows skipping 1 missing number if OCR mangled a chapter, blocks backward/wild jumps)
      if (c.chNum > maxChNumSeen && c.chNum <= maxChNumSeen + 2) {
        picked.push({ lineIdx: c.lineIdx, title: c.title, chNum: c.chNum });
        maxChNumSeen = c.chNum;
      }
    }
  }

  return picked.length >= 2 ? picked.map(({ lineIdx, title }) => ({ lineIdx, title })) : null;
}

export function splitIntoChapters(rawText: string, defaultTitle: string, fileType = 'text'): SplitChapter[] {
  const text = cleanText(rawText);
  if (!text) return [];

  if (fileType === 'pptx') {
    const slides = text.split(/\n+---\n+/).filter((s) => s.trim().length > 0);
    if (slides.length > 15) {
      const groupSize = Math.ceil(slides.length / Math.min(10, Math.ceil(slides.length / 10)));
      const modules: SplitChapter[] = [];
      for (let i = 0; i < slides.length; i += groupSize) {
        const chunk = slides.slice(i, i + groupSize);
        const firstHeading = chunk[0].split('\n')[0].replace(/^#+\s*/, '').trim();
        const startPage = i + 1;
        const endPage = Math.min(slides.length, i + groupSize);
        modules.push({
          title: `${defaultTitle} (P${startPage}-P${endPage} · ${firstHeading.slice(0, 24)})`,
          content: chunk.join('\n\n---\n\n'),
        });
      }
      return modules;
    }
    return [{ title: defaultTitle, content: text }];
  }

  const lines = text.split('\n');

  // Strategy 1: Monotonic Chinese numbered chapters (handles TOC skipping & running headers!)
  const numberedIndices = splitByNumberedChapters(lines);
  if (numberedIndices && numberedIndices.length >= 2) {
    const rawChapters: SplitChapter[] = [];
    for (let k = 0; k < numberedIndices.length; k++) {
      const start = numberedIndices[k].lineIdx;
      const end = k + 1 < numberedIndices.length ? numberedIndices[k + 1].lineIdx : lines.length;
      const content = lines.slice(start, end).join('\n').trim();
      if (content.length < 150 && k + 1 < numberedIndices.length) continue;
      rawChapters.push({ title: numberedIndices[k].title, content });
    }
    if (rawChapters.length >= 2) {
      return normalizeChapterSizes(rawChapters);
    }
  }

  // Strategy 2: Generic Markdown / English Chapter / Section headings
  const collectHeadings = (matcher: (l: string) => boolean) => {
    const found: { lineIdx: number; title: string; key: string }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!matcher(line)) continue;
      const title = cleanChapterTitle(line);
      const key = normalizeHeadingKey(title);
      if (found.length > 0 && found[found.length - 1].key === key) {
        continue;
      }
      found.push({ lineIdx: i, title, key });
    }
    return found;
  };

  let indices = collectHeadings(isTier1Heading);
  if (indices.length < 2) {
    const tier2 = collectHeadings(isTier2Heading);
    if (tier2.length >= 2) {
      indices = tier2;
    }
  }

  if (indices.length >= 2) {
    const rawChapters: SplitChapter[] = [];
    const preamble = lines.slice(0, indices[0].lineIdx).join('\n').trim();
    if (preamble.length > 400) {
      rawChapters.push({ title: `${defaultTitle} · 前言/目录`, content: preamble });
    }
    for (let k = 0; k < indices.length; k++) {
      const start = indices[k].lineIdx;
      const end = k + 1 < indices.length ? indices[k + 1].lineIdx : lines.length;
      const content = lines.slice(start, end).join('\n').trim();
      if (content.length < 220 && k + 1 < indices.length) {
        continue;
      }
      rawChapters.push({
        title: indices[k].title,
        content,
      });
    }
    if (rawChapters.length >= 1) {
      return normalizeChapterSizes(rawChapters);
    }
  }

  if (text.length <= 7000) {
    return [{ title: defaultTitle, content: text }];
  }

  return chunkBySize(text, defaultTitle, 5500);
}

function normalizeChapterSizes(chapters: SplitChapter[]): SplitChapter[] {
  const result: SplitChapter[] = [];
  for (const ch of chapters) {
    if (ch.content.length > 60000) {
      const subChunks = chunkBySize(ch.content, ch.title, 35000);
      result.push(...subChunks);
    } else {
      result.push(ch);
    }
  }
  return result;
}

function chunkBySize(text: string, baseTitle: string, targetSize: number): SplitChapter[] {
  const paragraphs = text.split(/\n{2,}/);
  const chunks: SplitChapter[] = [];
  let current = '';
  let part = 1;

  for (const p of paragraphs) {
    if (current.length + p.length + 2 > targetSize && current.length > 800) {
      chunks.push({
        title: `${baseTitle} · 第 ${part} 部分`,
        content: current.trim(),
      });
      part += 1;
      current = p;
    } else {
      current = current ? `${current}\n\n${p}` : p;
    }
  }
  if (current.trim()) {
    chunks.push({
      title: part === 1 ? baseTitle : `${baseTitle} · 第 ${part} 部分`,
      content: current.trim(),
    });
  }
  return chunks;
}

function compactForMatch(s: string): string {
  return cleanText(s).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
}

/**
 * Compute exact 1-indexed physical PDF page numbers for each chapter.
 * Works for text/dual-layer PDFs (via unpdf per-page matching) and OCR PDFs ([第 N 页] markers).
 */
export async function computeChapterStartPages(
  chapters: SplitChapter[],
  options?: { pdfPath?: string; pagesText?: string[] }
): Promise<number[]> {
  if (chapters.length === 0) return [];

  // Fast path: check if chapters contain OCR "[第 N 页]" markers
  const markerPages = chapters.map((ch) => {
    const m = ch.content.match(/\[第\s*(\d+)\s*页\]/);
    return m ? Number(m[1]) : 0;
  });
  if (markerPages.some((p) => p > 0)) {
    let last = 1;
    return markerPages.map((p) => {
      if (p > 0) last = p;
      return last;
    });
  }

  let pages = options?.pagesText;
  if ((!pages || pages.length === 0) && options?.pdfPath) {
    try {
      const buf = await fs.readFile(options.pdfPath);
      const res = await extractText(new Uint8Array(buf), { mergePages: false });
      pages = Array.isArray(res.text) ? res.text.map((p) => String(p || '')) : [];
    } catch {
      pages = [];
    }
  }

  if (!pages || pages.length === 0) {
    return chapters.map(() => 1);
  }

  const compactPages = pages.map((p) => compactForMatch(p));
  const result: number[] = [];
  let cursor = 0; // monotonic 0-indexed physical PDF page cursor

  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i];
    const lines = ch.content
      .split('\n')
      .map((l) => compactForMatch(l))
      .filter((l) => l.length >= 6);

    // Build strong search needles from body lines (skip generic 1st header line if a rich body line exists)
    const bodyProbe = compactForMatch(ch.content.slice(0, 600));
    const needles: string[] = [];
    if (bodyProbe.length >= 36) needles.push(bodyProbe.slice(12, 48));
    if (bodyProbe.length >= 80) needles.push(bodyProbe.slice(40, 80));
    if (lines.length >= 2 && lines[1].length >= 12) needles.push(lines[1].slice(0, 28));
    if (lines.length >= 1 && lines[0].length >= 6) needles.push(lines[0].slice(0, 24));

    let foundPage = -1;
    // Search forward from cursor first (monotonic), avoiding early TOC pages when matching chapters after i=0
    for (const needle of needles) {
      if (needle.length < 6) continue;
      for (let p = cursor; p < compactPages.length; p++) {
        if (compactPages[p].includes(needle)) {
          foundPage = p;
          break;
        }
      }
      if (foundPage !== -1) break;
    }

    // Fallback: search whole book if not found forward
    if (foundPage === -1 && needles.length > 0) {
      for (const needle of needles) {
        if (needle.length < 8) continue;
        for (let p = 0; p < compactPages.length; p++) {
          if (compactPages[p].includes(needle)) {
            foundPage = p;
            break;
          }
        }
        if (foundPage !== -1) break;
      }
    }

    if (foundPage !== -1) {
      cursor = foundPage;
      result.push(foundPage + 1); // 1-indexed physical PDF page!
    } else {
      result.push(cursor + 1);
    }
  }

  return result;
}
