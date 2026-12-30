import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, uid, nowIso, UPLOADS_DIR, getAISettings } from '../db.ts';
import { splitIntoChapters } from './parser.ts';
import { parsePdfWithMinerU } from './mineru.ts';

const execFileAsync = promisify(execFile);

let ocrAvailableCache: boolean | null = null;
const FAST_TESSDATA_DIR = path.resolve(process.cwd(), 'tessdata');

export async function isLocalOcrAvailable(): Promise<boolean> {
  if (ocrAvailableCache !== null) return ocrAvailableCache;
  try {
    await execFileAsync('tesseract', ['--version'], { timeout: 5000 });
    await execFileAsync('pdftoppm', ['-v'], { timeout: 5000 });
    ocrAvailableCache = true;
  } catch {
    ocrAvailableCache = false;
  }
  return ocrAvailableCache;
}

function cleanOcrText(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').replace(/\f/g, '\n');
  // Remove extraneous spaces inserted by Tesseract between CJK characters & punctuation
  const cjkSpaceRe = /([\u4e00-\u9fa5，。、；：！？（）《》“”])\s+([\u4e00-\u9fa5，。、；：！？（）《》“”0-9])/g;
  for (let i = 0; i < 4; i++) {
    const next = text.replace(cjkSpaceRe, '$1$2');
    if (next === text) break;
    text = next;
  }
  return text
    .replace(/([0-9])\s+([\u4e00-\u9fa5])/g, '$1$2')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Run Tesseract OCR (fast quantized Simplified Chinese + English) on a single image file.
 */
export async function ocrImageFile(imagePath: string): Promise<string> {
  const available = await isLocalOcrAvailable();
  if (!available) {
    throw new Error('当前运行环境未安装 tesseract OCR 引擎（在 Docker 容器中已默认内置）。');
  }

  const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
  const useFastDir = existsSync(path.join(FAST_TESSDATA_DIR, 'chi_sim.traineddata'));
  const args = [
    imagePath,
    'stdout',
    ...(useFastDir ? ['--tessdata-dir', FAST_TESSDATA_DIR] : []),
    '-l',
    'chi_sim',
    '--oem',
    '1',
    '--psm',
    '6',
  ];

  try {
    const { stdout } = await execFileAsync('nice', ['-n', '10', 'tesseract', ...args], {
      env,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 90000,
    });
    return cleanOcrText(stdout || '');
  } catch {
    const { stdout } = await execFileAsync('tesseract', args, {
      env,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 90000,
    });
    return cleanOcrText(stdout || '');
  }
}

async function renderPdfPageToPng(pdfPath: string, pageNum: number, outPrefix: string): Promise<string | null> {
  const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
  const args = ['-png', '-gray', '-r', '110', '-f', String(pageNum), '-l', String(pageNum), pdfPath, outPrefix];

  try {
    await execFileAsync('nice', ['-n', '10', 'pdftoppm', ...args], { env, timeout: 30000 });
  } catch {
    await execFileAsync('pdftoppm', args, { env, timeout: 30000 });
  }

  const dir = path.dirname(outPrefix);
  const base = path.basename(outPrefix);
  const files = await fs.readdir(dir);
  const matched = files.find((f) => f.startsWith(`${base}-`) && f.endsWith('.png'));
  return matched ? path.join(dir, matched) : null;
}

export async function getPdfPageCount(pdfPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('pdfinfo', [pdfPath], { timeout: 10000 });
    const m = stdout.match(/Pages:\s+(\d+)/i);
    if (m) return Number(m[1]);
  } catch {
    // fallback
  }
  return 0;
}

interface OcrJob {
  materialId: string;
  startPage?: number;
  endPage?: number;
  existingPagesText?: string[];
  replaceExisting?: boolean;
  generation: number;
}

const queue: OcrJob[] = [];
const activeGen = new Map<string, number>();
let workerRunning = false;

export function cancelPdfOcr(materialId: string): void {
  const nextGen = (activeGen.get(materialId) || 0) + 1;
  activeGen.set(materialId, nextGen);
  // Remove queued jobs for this material
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].materialId === materialId) {
      queue.splice(i, 1);
    }
  }
  db.prepare(`
    UPDATE materials
    SET ocr_status = CASE WHEN char_count > 50 THEN 'done' ELSE 'none' END,
        ocr_error = ''
    WHERE id = ? AND ocr_status IN ('queued', 'running')
  `).run(materialId);
}

export function enqueuePdfOcr(job: Omit<OcrJob, 'generation'>): void {
  // Preempt any existing job for this same material
  const nextGen = (activeGen.get(job.materialId) || 0) + 1;
  activeGen.set(job.materialId, nextGen);
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].materialId === job.materialId) {
      queue.splice(i, 1);
    }
  }

  queue.push({ ...job, generation: nextGen });
  db.prepare(`
    UPDATE materials
    SET ocr_status = 'queued', ocr_error = ''
    WHERE id = ?
  `).run(job.materialId);

  if (!workerRunning) {
    void processQueue();
  }
}

export function resumePendingOcrJobs(): void {
  try {
    const rows = db
      .prepare(`SELECT id, ocr_progress, ocr_total_pages FROM materials WHERE ocr_status IN ('queued', 'running') AND file_path != ''`)
      .all() as Array<{ id: string; ocr_progress: number; ocr_total_pages: number }>;

    for (const r of rows) {
      console.log(`[OCR] Resuming unfinished job material=${r.id} from page ${r.ocr_progress + 1}/${r.ocr_total_pages}`);
      enqueuePdfOcr({
        materialId: r.id,
        startPage: Math.max(1, (r.ocr_progress || 0) + 1),
      });
    }
  } catch (err) {
    console.error('[OCR] Failed to resume pending jobs:', (err as Error).message);
  }
}

async function processQueue(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;

  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      if (activeGen.get(job.materialId) !== job.generation) continue;
      await runSinglePdfOcrJob(job);
    }
  } finally {
    workerRunning = false;
  }
}

function syncChaptersFromMaterial(materialId: string, courseId: string, title: string, category: string, fullText: string) {
  if (category !== 'textbook' || !fullText.trim()) return;

  const newChapters = splitIntoChapters(fullText, title.replace(/\.[^.]+$/, ''), 'pdf');
  if (newChapters.length === 0) return;

  const existing = db
    .prepare('SELECT id, idx, title, summary, guide_markdown, mastery_score FROM chapters WHERE material_id = ? ORDER BY idx ASC')
    .all(materialId) as Array<{
    id: string;
    idx: number;
    title: string;
    summary: string;
    guide_markdown: string;
    mastery_score: number;
  }>;

  const now = nowIso();
  const updateCh = db.prepare('UPDATE chapters SET title = ?, content = ?, updated_at = ? WHERE id = ?');
  const insertCh = db.prepare(`
    INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, '', '', 0, ?)
  `);

  const baseIdxRow = db
    .prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM chapters WHERE course_id = ? AND (material_id IS NULL OR material_id != ?)')
    .get(courseId, materialId) as { maxIdx: number };
  const baseIdx = existing.length > 0 ? existing[0].idx : (baseIdxRow?.maxIdx ?? -1) + 1;

  for (let i = 0; i < newChapters.length; i++) {
    const ch = newChapters[i];
    if (i < existing.length) {
      updateCh.run(ch.title, ch.content, now, existing[i].id);
    } else {
      insertCh.run(uid(), courseId, materialId, baseIdx + i, ch.title, ch.content, now);
    }
  }

  if (newChapters.length < existing.length) {
    for (let i = newChapters.length; i < existing.length; i++) {
      if (!existing[i].guide_markdown) {
        db.prepare('DELETE FROM chapters WHERE id = ?').run(existing[i].id);
      }
    }
  }

  db.prepare('UPDATE materials SET chapter_count = ? WHERE id = ?').run(newChapters.length, materialId);
}

async function runSinglePdfOcrJob(job: OcrJob): Promise<void> {
  const mat = db
    .prepare(
      "SELECT id, course_id, title, category, file_path, raw_text, ocr_total_pages, COALESCE(visibility, 'public') AS visibility, owner_user_id FROM materials WHERE id = ?"
    )
    .get(job.materialId) as
    | {
        id: string;
        course_id: string;
        title: string;
        category: string;
        file_path: string;
        raw_text: string;
        ocr_total_pages: number;
        visibility: string;
        owner_user_id: string | null;
      }
    | undefined;

  if (!mat || !mat.file_path) return;

  const pdfPath = path.join(UPLOADS_DIR, mat.file_path);
  try {
    await fs.access(pdfPath);
  } catch {
    db.prepare(`UPDATE materials SET ocr_status = 'failed', ocr_error = '原 PDF 文件不存在' WHERE id = ?`).run(mat.id);
    return;
  }

  const detectedPages = (await getPdfPageCount(pdfPath)) || mat.ocr_total_pages || 1;
  const startPage = Math.max(1, Math.min(detectedPages, job.startPage || 1));
  const endPage = Math.max(startPage, Math.min(detectedPages, job.endPage || detectedPages));

  db.prepare(`UPDATE materials SET ocr_status = 'running', ocr_total_pages = ?, ocr_error = '' WHERE id = ?`).run(
    endPage,
    mat.id
  );

  // PRIORITY 1: Use MinerU v4 Cloud GPU Parser when user configured a MinerU API Token!
  const aiSettings = getAISettings();
  if (aiSettings.mineruToken) {
    try {
      const isCancelled = () =>
        activeGen.get(mat.id) !== job.generation || !db.prepare('SELECT id FROM materials WHERE id = ?').get(mat.id);

      const markdown = await parsePdfWithMinerU({
        pdfPath,
        startPage,
        endPage,
        totalPages: detectedPages,
        token: aiSettings.mineruToken,
        modelVersion: aiSettings.mineruModelVersion,
        mediaContext: {
          materialId: mat.id,
          courseId: mat.course_id,
          visibility: mat.visibility === 'private' ? 'private' : 'public',
          ownerUserId: mat.owner_user_id || null,
        },
        onProgress: (extracted, _total) => {
          if (isCancelled()) return;
          const progressPage = Math.min(endPage, startPage - 1 + extracted);
          db.prepare('UPDATE materials SET ocr_progress = ?, ocr_total_pages = ? WHERE id = ?').run(
            progressPage,
            endPage,
            mat.id
          );
        },
        isCancelled,
      });

      if (isCancelled()) return;
      if (!markdown) throw new Error('MinerU 未返回有效 Markdown 内容');

      const mergedText =
        !job.replaceExisting &&
        mat.raw_text &&
        !mat.raw_text.startsWith('（检测到扫描版') &&
        !mat.raw_text.startsWith('（正在后台 OCR')
          ? `${mat.raw_text}\n\n---\n\n${markdown}`
          : markdown;

      db.prepare(`
        UPDATE materials
        SET raw_text = ?, char_count = ?, ocr_status = 'done', ocr_progress = ?, ocr_total_pages = ?, ocr_error = ''
        WHERE id = ?
      `).run(mergedText, mergedText.length, endPage, endPage, mat.id);

      syncChaptersFromMaterial(mat.id, mat.course_id, mat.title, mat.category, mergedText);
      return;
    } catch (err) {
      if (activeGen.get(mat.id) !== job.generation) return;
      console.error(`[MinerU] Failed material=${mat.id}:`, (err as Error).message);
      db.prepare(`UPDATE materials SET ocr_status = 'failed', ocr_error = ? WHERE id = ?`).run(
        `MinerU 云端解析失败: ${(err as Error).message.slice(0, 260)}`,
        mat.id
      );
      return;
    }
  }

  // FALLBACK: Local Tesseract OCR when no MinerU Token is configured
  const available = await isLocalOcrAvailable();
  if (!available) {
    db.prepare(
      `UPDATE materials SET ocr_status = 'failed', ocr_error = '未配置 MinerU 云端 Token 且当前环境无本地 OCR 引擎' WHERE id = ?`
    ).run(mat.id);
    return;
  }

  console.log(`[OCR-Fast] Start material=${mat.id} (${mat.title}) pages ${startPage}..${endPage} (total ${detectedPages})`);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'examcraft-ocr-'));
  let accumulatedText =
    !job.replaceExisting && mat.raw_text && !mat.raw_text.startsWith('（检测到扫描版') && !mat.raw_text.startsWith('（正在后台 OCR')
      ? mat.raw_text
      : '';

  try {
    const flushBatch = (currentPage: number) => {
      if (activeGen.get(mat.id) !== job.generation) return;
      const cleaned = accumulatedText.trim();
      db.prepare(`
        UPDATE materials
        SET raw_text = ?, char_count = ?, ocr_progress = ?
        WHERE id = ?
      `).run(cleaned || `（正在后台 OCR 识别中：已完成 ${currentPage}/${endPage} 页...）`, cleaned.length, currentPage, mat.id);

      if (cleaned.length > 60) {
        syncChaptersFromMaterial(mat.id, mat.course_id, mat.title, mat.category, cleaned);
      }
    };

    for (let page = startPage; page <= endPage; page++) {
      // Stop immediately if canceled, superseded, or deleted
      if (activeGen.get(mat.id) !== job.generation) {
        console.log(`[OCR-Fast] Job superseded/canceled for material=${mat.id}`);
        return;
      }
      const stillExists = db.prepare('SELECT id FROM materials WHERE id = ?').get(mat.id);
      if (!stillExists) {
        console.log(`[OCR-Fast] Material ${mat.id} deleted during OCR, aborting.`);
        return;
      }

      let pageText = (job.existingPagesText?.[page - 1] || '').trim();

      if (pageText.length < 40) {
        const outPrefix = path.join(tmpDir, `p_${page}`);
        const pngPath = await renderPdfPageToPng(pdfPath, page, outPrefix);
        if (pngPath) {
          try {
            pageText = await ocrImageFile(pngPath);
          } finally {
            await fs.unlink(pngPath).catch(() => {});
          }
        }
      }

      if (pageText) {
        accumulatedText = accumulatedText
          ? `${accumulatedText}\n\n[第 ${page} 页]\n${pageText}`
          : `[第 ${page} 页]\n${pageText}`;
      }

      // Flush every 5 pages (and right on first 2 pages) for snappy UI feedback
      if (page === startPage || page === startPage + 1 || page % 5 === 0 || page === endPage) {
        flushBatch(page);
      } else {
        db.prepare('UPDATE materials SET ocr_progress = ? WHERE id = ?').run(page, mat.id);
      }
    }

    if (activeGen.get(mat.id) !== job.generation) return;
    flushBatch(endPage);
    db.prepare(`UPDATE materials SET ocr_status = 'done', ocr_progress = ?, ocr_total_pages = ? WHERE id = ?`).run(
      endPage,
      detectedPages,
      mat.id
    );
    console.log(`[OCR-Fast] Completed material=${mat.id} (${mat.title}), totalChars=${accumulatedText.length}`);
  } catch (err) {
    if (activeGen.get(mat.id) !== job.generation) return;
    console.error(`[OCR-Fast] Failed material=${mat.id}:`, (err as Error).message);
    db.prepare(`UPDATE materials SET ocr_status = 'failed', ocr_error = ? WHERE id = ?`).run(
      (err as Error).message.slice(0, 300),
      mat.id
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
