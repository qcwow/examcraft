import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import type { MaterialMediaItem } from '../../shared/contracts/index.ts';
import { mimeFromExt, saveMaterialMediaBuffer } from './questionMedia.service.ts';

const execFileAsync = promisify(execFile);

export interface MaterialMediaContext {
  materialId: string;
  courseId: string;
  visibility?: 'public' | 'private';
  ownerUserId?: string | null;
}

const VECTOR_FIGURE_PAGE_RE =
  /(如图所示|如下图|见下图|见图\s*\d|如图\s*\d|图\s*\d+[-–.]\d+|网络拓扑|拓扑结构|电路图|流程图|UML|用例图|类图|时序图|顺序图|状态图|状态转换图|坐标图|函数图|树形图|填写下[面列]?的?表格|填写下表|完成下表|填表|如下表|见下表|对照表|真值表|路由表|状态表)/i;

function decodeXml(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function normalizeRelTarget(baseDir: string, target: string): string {
  const joined = path.posix.normalize(path.posix.join(baseDir, target));
  return joined.replace(/^\/+/, '');
}

/**
 * Extract all images from a MinerU ZIP bundle, persist them into material_media,
 * and rewrite relative Markdown image links (`![](images/xxx.jpg)`) into persistent
 * `/api/media/materials/<id>` URLs while preserving exact document order and captions!
 */
export async function extractMinerUZipWithMedia(
  zipBuffer: Buffer | ArrayBuffer,
  ctx?: MaterialMediaContext,
  pageOffset = 0
): Promise<{ markdown: string; media: MaterialMediaItem[] }> {
  const zip = await JSZip.loadAsync(zipBuffer);

  const mdName =
    Object.keys(zip.files).find((k) => /(^|\/)full\.md$/i.test(k)) ||
    Object.keys(zip.files).find((k) => k.toLowerCase().endsWith('.md'));

  if (!mdName) {
    throw new Error('MinerU 返回的 ZIP 包中未找到 Markdown 文件');
  }

  let md = await zip.files[mdName].async('string');

  // Parse MinerU content_list.json if present for exact page_idx, bbox, and img_caption!
  const contentListKey = Object.keys(zip.files).find((k) => /content_list\.json$/i.test(k));
  const metaByImageFile = new Map<
    string,
    { pageNumber: number | null; caption: string; bbox: number[] | null; contextText: string }
  >();

  if (contentListKey) {
    try {
      const rawJson = await zip.files[contentListKey].async('string');
      const items = JSON.parse(rawJson) as Array<Record<string, unknown>>;
      if (Array.isArray(items)) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const imgPath = String(item.img_path || '').trim();
          if (!imgPath) continue;
          const base = path.posix.basename(imgPath);
          const pageIdx = typeof item.page_idx === 'number' ? item.page_idx + 1 + pageOffset : null;
          const capArr = Array.isArray(item.img_caption) ? item.img_caption : Array.isArray(item.table_caption) ? item.table_caption : [];
          const caption = capArr.map((c) => String(c || '').trim()).filter(Boolean).join(' ');
          const bbox = Array.isArray(item.bbox) && item.bbox.length === 4 ? item.bbox.map(Number) : null;
          const prevText = i > 0 ? String(items[i - 1]?.text || '') : '';
          const nextText = i + 1 < items.length ? String(items[i + 1]?.text || '') : '';
          const contextText = [prevText, caption, nextText].filter(Boolean).join(' ').slice(0, 600);
          metaByImageFile.set(base, { pageNumber: pageIdx, caption, bbox, contextText });
        }
      }
    } catch {
      // Ignore malformed content_list.json gracefully
    }
  }

  const savedMedia: MaterialMediaItem[] = [];
  if (!ctx) {
    return { markdown: md.trim(), media: [] };
  }

  // Index all image entries in the ZIP by basename & relative path
  const zipImageByRef = new Map<string, string>();
  for (const key of Object.keys(zip.files)) {
    const file = zip.files[key];
    if (file.dir) continue;
    if (!mimeFromExt(key)) continue;
    zipImageByRef.set(key, key);
    zipImageByRef.set(path.posix.basename(key), key);
    const imgSub = key.match(/(images\/.+)$/i)?.[1];
    if (imgSub) zipImageByRef.set(imgSub, key);
  }

  const persistedByRef = new Map<string, MaterialMediaItem>();
  let sortIdx = 0;

  // Match markdown image syntax: ![alt](images/foo.jpg)
  const imgRefRe = /!\[([^\]]*)\]\(([^)]+)\)/g;
  const matches = Array.from(md.matchAll(imgRefRe));

  for (const m of matches) {
    const fullMatch = m[0];
    const alt = String(m[1] || '').trim();
    const rawTarget = String(m[2] || '').trim().replace(/^<\s*|\s*>$/g, '');
    if (/^https?:\/\//i.test(rawTarget) || rawTarget.startsWith('/api/media/')) continue;

    const base = path.posix.basename(rawTarget);
    const zipKey = zipImageByRef.get(rawTarget) || zipImageByRef.get(base);
    if (!zipKey) continue;

    let item = persistedByRef.get(zipKey);
    if (!item) {
      try {
        const buf = await zip.files[zipKey].async('nodebuffer');
        const info = metaByImageFile.get(base);
        const matchIndex = m.index ?? 0;
        const surrounding = md
          .slice(Math.max(0, matchIndex - 240), Math.min(md.length, matchIndex + fullMatch.length + 240))
          .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
          .trim();

        item = saveMaterialMediaBuffer({
          materialId: ctx.materialId,
          courseId: ctx.courseId,
          buffer: buf,
          pageNumber: info?.pageNumber ?? null,
          sortOrder: sortIdx++,
          originalRef: rawTarget,
          caption: info?.caption || alt || `资料原图 ${sortIdx}`,
          contextText: info?.contextText || surrounding,
          extractionMethod: 'mineru',
          bbox: info?.bbox ?? null,
          visibility: ctx.visibility,
          ownerUserId: ctx.ownerUserId,
        });
        persistedByRef.set(zipKey, item);
        savedMedia.push(item);
      } catch {
        // Skip unsupported or corrupted image files safely
        continue;
      }
    }

    const safeAlt = (item.caption || alt || '资料原图').replace(/[\[\]]/g, '');
    md = md.replace(fullMatch, `![${safeAlt}](${item.url})`);
  }

  return { markdown: md.trim(), media: savedMedia };
}

/**
 * Extract embedded images from a .docx Word file in document reading order with surrounding text context.
 */
export async function extractDocxMedia(
  buffer: Buffer,
  ctx: MaterialMediaContext
): Promise<MaterialMediaItem[]> {
  const zip = await JSZip.loadAsync(buffer);
  const relsXml = await zip.files['word/_rels/document.xml.rels']?.async('string');
  const docXml = await zip.files['word/document.xml']?.async('string');
  if (!relsXml || !docXml) return [];

  const relMap = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)) {
    relMap.set(m[1], normalizeRelTarget('word', m[2]));
  }

  const saved: MaterialMediaItem[] = [];
  const seenTargets = new Set<string>();
  let sortIdx = 0;

  const paragraphs = docXml.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) || [];
  let prevParagraphText = '';

  for (const p of paragraphs) {
    const text = decodeXml((p.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')).trim();
    const embedMatches = Array.from(p.matchAll(/r:(?:embed|id)="([^"]+)"/g));

    for (const em of embedMatches) {
      const target = relMap.get(em[1]);
      if (!target || !target.startsWith('word/media/') || seenTargets.has(target)) continue;
      if (!mimeFromExt(target)) continue;
      const entry = zip.files[target];
      if (!entry || entry.dir) continue;
      seenTargets.add(target);
      try {
        const imgBuf = await entry.async('nodebuffer');
        if (imgBuf.length < 200) continue; // ignore tiny 1px spacer icons
        const item = saveMaterialMediaBuffer({
          materialId: ctx.materialId,
          courseId: ctx.courseId,
          buffer: imgBuf,
          pageNumber: null,
          sortOrder: sortIdx++,
          originalRef: target,
          caption: text ? text.slice(0, 80) : `Word 原图 ${sortIdx}`,
          contextText: [prevParagraphText, text].filter(Boolean).join('\n').slice(0, 600),
          extractionMethod: 'docx',
          visibility: ctx.visibility,
          ownerUserId: ctx.ownerUserId,
        });
        saved.push(item);
      } catch {
        // skip unsupported image format (e.g. emf/wmf)
      }
    }

    if (text) prevParagraphText = text;
  }

  return saved;
}

/**
 * Extract embedded images from a .pptx presentation linked to exact slide numbers & slide text.
 */
export async function extractPptxMedia(
  buffer: Buffer,
  ctx: MaterialMediaContext
): Promise<MaterialMediaItem[]> {
  const zip = await JSZip.loadAsync(buffer);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0) - Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0));

  const saved: MaterialMediaItem[] = [];
  let sortIdx = 0;

  for (let i = 0; i < slideFiles.length; i++) {
    const slidePath = slideFiles[i];
    const slideNo = Number(slidePath.match(/slide(\d+)\.xml/i)?.[1] || i + 1);
    const relsPath = `ppt/slides/_rels/slide${slideNo}.xml.rels`;
    const relsXml = await zip.files[relsPath]?.async('string');
    if (!relsXml) continue;

    const slideXml = await zip.files[slidePath].async('string');
    const slideText = decodeXml(
      (slideXml.match(/<(?:a:t|m:t)[^>]*>([\s\S]*?)<\/(?:a:t|m:t)>/g) || [])
        .map((r) => r.replace(/<[^>]+>/g, ''))
        .join(' ')
    )
      .replace(/\s+/g, ' ')
      .trim();

    const relMap = new Map<string, string>();
    for (const m of relsXml.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)) {
      relMap.set(m[1], normalizeRelTarget('ppt/slides', m[2]));
    }

    const usedOnSlide = new Set<string>();
    for (const em of slideXml.matchAll(/r:embed="([^"]+)"/g)) {
      const target = relMap.get(em[1]);
      if (!target || !target.startsWith('ppt/media/') || usedOnSlide.has(target)) continue;
      if (!mimeFromExt(target)) continue;
      const entry = zip.files[target];
      if (!entry || entry.dir) continue;
      usedOnSlide.add(target);
      try {
        const imgBuf = await entry.async('nodebuffer');
        if (imgBuf.length < 400) continue;
        const item = saveMaterialMediaBuffer({
          materialId: ctx.materialId,
          courseId: ctx.courseId,
          buffer: imgBuf,
          pageNumber: slideNo,
          sortOrder: sortIdx++,
          originalRef: target,
          caption: `第 ${slideNo} 页幻灯片图示`,
          contextText: slideText.slice(0, 600),
          extractionMethod: 'pptx',
          visibility: ctx.visibility,
          ownerUserId: ctx.ownerUserId,
        });
        saved.push(item);
      } catch {
        // skip unsupported formats
      }
    }
  }

  return saved;
}

/**
 * Extract raster images (via `pdfimages`) AND render vector-diagram pages (via `pdftoppm`)
 * from a PDF file. Preserves native clarity, aspect ratio, and exact page associations.
 */
export async function extractPdfMedia(params: {
  pdfPath: string;
  pagesText?: string[];
  ctx: MaterialMediaContext;
  maxImages?: number;
}): Promise<MaterialMediaItem[]> {
  const { pdfPath, pagesText = [], ctx, maxImages = 60 } = params;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'examcraft-pdfimg-'));
  const saved: MaterialMediaItem[] = [];
  const pagesWithExtractedImg = new Set<number>();

  try {
    // Step 1: Parse page mapping via `pdfimages -list`
    const pageByImgNum = new Map<number, number>();
    let hasPdfImages = false;
    try {
      const { stdout } = await execFileAsync('pdfimages', ['-list', pdfPath], { timeout: 30000 });
      hasPdfImages = true;
      for (const line of stdout.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(image|smask)\s+(\d+)\s+(\d+)/);
        if (!m || m[3] !== 'image') continue;
        const pageNo = Number(m[1]);
        const imgNum = Number(m[2]);
        const w = Number(m[4]);
        const h = Number(m[5]);
        if (w >= 48 && h >= 48) {
          pageByImgNum.set(imgNum, pageNo);
        }
      }
    } catch {
      hasPdfImages = false;
    }

    if (hasPdfImages && pageByImgNum.size > 0) {
      const prefix = path.join(tmpDir, 'img');
      try {
        await execFileAsync('pdfimages', ['-png', pdfPath, prefix], { timeout: 60000 });
        const files = (await fs.readdir(tmpDir))
          .filter((f) => /^img-\d+\.png$/i.test(f))
          .sort();
        let sortIdx = 0;
        for (const f of files) {
          if (saved.length >= maxImages) break;
          const imgNum = Number(f.match(/img-(\d+)\.png/i)?.[1] ?? -1);
          const pageNo = pageByImgNum.get(imgNum);
          if (pageNo === undefined) continue;
          const buf = await fs.readFile(path.join(tmpDir, f));
          if (buf.length < 1500) continue; // ignore tiny logos/bullets
          const pageText = pagesText[pageNo - 1] || '';
          const item = saveMaterialMediaBuffer({
            materialId: ctx.materialId,
            courseId: ctx.courseId,
            buffer: buf,
            pageNumber: pageNo,
            sortOrder: sortIdx++,
            originalRef: `pdf:p${pageNo}:${f}`,
            caption: `PDF 第 ${pageNo} 页原图`,
            contextText: pageText.slice(0, 600),
            extractionMethod: 'pdf_extract',
            visibility: ctx.visibility,
            ownerUserId: ctx.ownerUserId,
          });
          saved.push(item);
          pagesWithExtractedImg.add(pageNo);
        }
      } catch {
        // fallback cleanly to page rendering below
      }
    }

    // Step 2: Vector diagram fallback — render pages that explicitly reference figures/topology/UML/circuits
    // but had 0 raster images extracted (typical of vector line drawings in PDFs!)
    const vectorCandidatePages: number[] = [];
    for (let p = 0; p < pagesText.length; p++) {
      const pageNo = p + 1;
      if (pagesWithExtractedImg.has(pageNo)) continue;
      if (VECTOR_FIGURE_PAGE_RE.test(pagesText[p] || '')) {
        vectorCandidatePages.push(pageNo);
      }
    }

    for (const pageNo of vectorCandidatePages.slice(0, Math.max(0, maxImages - saved.length))) {
      const outPrefix = path.join(tmpDir, `vec_p${pageNo}`);
      try {
        await execFileAsync(
          'pdftoppm',
          ['-png', '-r', '220', '-f', String(pageNo), '-l', String(pageNo), pdfPath, outPrefix],
          { timeout: 30000 }
        );
        const rendered = (await fs.readdir(tmpDir)).find((f) => f.startsWith(`vec_p${pageNo}`) && f.endsWith('.png'));
        if (!rendered) continue;
        const buf = await fs.readFile(path.join(tmpDir, rendered));
        const item = saveMaterialMediaBuffer({
          materialId: ctx.materialId,
          courseId: ctx.courseId,
          buffer: buf,
          pageNumber: pageNo,
          sortOrder: saved.length,
          originalRef: `pdf:vector_page:${pageNo}`,
          caption: `PDF 第 ${pageNo} 页矢量图示原页`,
          contextText: (pagesText[pageNo - 1] || '').slice(0, 600),
          extractionMethod: 'pdf_vector_crop',
          visibility: ctx.visibility,
          ownerUserId: ctx.ownerUserId,
        });
        saved.push(item);
      } catch {
        // pdftoppm unavailable or page render failed; continue safely
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  return saved;
}

/**
 * Render (and optionally crop) a specific page of an uploaded PDF at high DPI to capture vector diagrams.
 */
export async function renderPdfPageToMedia(params: {
  pdfPath: string;
  pageNumber: number;
  ctx: MaterialMediaContext;
  caption?: string;
  crop?: { x: number; y: number; w: number; h: number };
  dpi?: number;
}): Promise<MaterialMediaItem> {
  const { pdfPath, pageNumber, ctx, caption, crop, dpi = 200 } = params;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'examcraft-pdfcrop-'));
  try {
    const outPrefix = path.join(tmpDir, 'crop');
    const args = ['-png', '-r', String(dpi), '-f', String(pageNumber), '-l', String(pageNumber)];
    if (crop) {
      args.push(
        '-x',
        String(Math.max(0, Math.round(crop.x))),
        '-y',
        String(Math.max(0, Math.round(crop.y))),
        '-W',
        String(Math.max(10, Math.round(crop.w))),
        '-H',
        String(Math.max(10, Math.round(crop.h)))
      );
    }
    args.push(pdfPath, outPrefix);
    await execFileAsync('pdftoppm', args, { timeout: 30000 });
    const rendered = (await fs.readdir(tmpDir)).find((f) => f.startsWith('crop') && f.endsWith('.png'));
    if (!rendered) throw new Error('未能从 PDF 渲染出目标页面图片');
    const buf = await fs.readFile(path.join(tmpDir, rendered));
    return saveMaterialMediaBuffer({
      materialId: ctx.materialId,
      courseId: ctx.courseId,
      buffer: buf,
      pageNumber,
      originalRef: `pdf:p${pageNumber}${crop ? ':crop' : ''}`,
      caption: caption || `PDF 第 ${pageNumber} 页裁剪图示`,
      extractionMethod: crop ? 'pdf_crop' : 'pdf_vector_crop',
      bbox: crop ? [crop.x, crop.y, crop.w, crop.h] : null,
      visibility: ctx.visibility,
      ownerUserId: ctx.ownerUserId,
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Persist an uploaded scanned paper image directly as material_media (page 1).
 */
export async function saveScannedImageAsMaterialMedia(
  filePath: string,
  originalName: string,
  ocrText: string,
  ctx: MaterialMediaContext
): Promise<MaterialMediaItem | null> {
  try {
    const buf = await fs.readFile(filePath);
    return saveMaterialMediaBuffer({
      materialId: ctx.materialId,
      courseId: ctx.courseId,
      buffer: buf,
      pageNumber: 1,
      sortOrder: 0,
      originalRef: originalName,
      caption: `扫描原图：${originalName}`,
      contextText: ocrText.slice(0, 600),
      extractionMethod: 'scan_upload',
      visibility: ctx.visibility,
      ownerUserId: ctx.ownerUserId,
    });
  } catch {
    return null;
  }
}
