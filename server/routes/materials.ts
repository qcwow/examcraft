import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { db, uid, nowIso, UPLOADS_DIR } from '../db.ts';
import { parseUploadedFile, splitIntoChapters, cleanText, computeChapterStartPages } from '../services/parser.ts';
import { enqueuePdfOcr, cancelPdfOcr, getPdfPageCount } from '../services/ocr.ts';
import { chatJSON, STEM_SYSTEM_PROMPT } from '../services/llm.ts';
import { truncateText } from '../services/retrieval.ts';
import { autoLinkQuestion } from '../services/kpMatcher.ts';
import { computeStemHash } from '../services/bankHealth.ts';
import { requireAdmin } from '../shared/authContext.ts';
import { getShanghaiDate } from '../services/time.ts';

const router = Router();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.bin';
    cb(null, `${Date.now()}-${uid().slice(0, 8)}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 150 * 1024 * 1024 }, // 150MB for full scanned textbooks
});

function fixFileNameEncoding(name: string): string {
  try {
    const decoded = Buffer.from(name, 'latin1').toString('utf8');
    if (/[\u4e00-\u9fa5]/.test(decoded) && !/[\u4e00-\u9fa5]/.test(name)) {
      return decoded;
    }
    return name;
  } catch {
    return name;
  }
}

router.get('/course/:courseId', (req, res) => {
  const rows = db
    .prepare(
      `SELECT id, course_id, title, category, file_name, file_type, file_path,
              char_count, chapter_count, ocr_status, ocr_progress, ocr_total_pages, ocr_error,
              created_at, substr(raw_text, 1, 300) AS preview
       FROM materials
       WHERE course_id = ?
       ORDER BY created_at DESC`
    )
    .all(String(req.params.courseId));
  res.json(rows);
});

router.get('/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM materials WHERE id = ?').get(String(req.params.id));
  if (!row) {
    res.status(404).json({ error: '资料不存在' });
    return;
  }
  res.json(row);
});

/**
 * Stream the original uploaded PDF file inline so users can read original book pages in browser.
 */
router.get('/:id/file', (req, res) => {
  const row = db.prepare('SELECT title, file_path, file_type FROM materials WHERE id = ?').get(String(req.params.id)) as
    | { title: string; file_path: string; file_type: string }
    | undefined;

  if (!row || !row.file_path) {
    res.status(404).json({ error: '该资料没有保存原文件' });
    return;
  }

  const absPath = path.join(UPLOADS_DIR, path.basename(row.file_path));
  if (!existsSync(absPath)) {
    res.status(404).json({ error: '原文件已不存在' });
    return;
  }

  if (row.file_type === 'pdf') {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, max-age=86400');
  }
  // res.sendFile automatically supports HTTP Range requests for instant PDF page jumping!
  res.sendFile(absPath);
});

/**
 * Upload file(s): supports Text PDF, Scanned Image PDF (auto background OCR + keeps original PDF),
 * PPTX, DOCX, Markdown, TXT, and Images (PNG/JPG/WEBP via local OCR).
 */
router.post('/course/:courseId/upload', requireAdmin, upload.single('file'), async (req, res) => {
  const file = req.file;
  try {
    const courseId = String(req.params.courseId);
    const category = String(req.body.category || 'textbook');
    if (!['textbook', 'past_exam', 'key_points', 'question_types'].includes(category)) {
      if (file) await fs.unlink(file.path).catch(() => {});
      res.status(400).json({ error: '无效的资料分类' });
      return;
    }
    if (!file) {
      res.status(400).json({ error: '请先选择要上传的文件' });
      return;
    }

    const originalName = fixFileNameEncoding(file.originalname);
    const title = (req.body.title && String(req.body.title).trim()) || originalName;
    const parsed = await parseUploadedFile(file.path, originalName);

    const isPdf = parsed.fileType === 'pdf';
    const savedFileName = isPdf ? path.basename(file.path) : '';

    // Keep original PDF for inline viewing & OCR; remove temporary non-PDF files after extraction
    if (!isPdf) {
      await fs.unlink(file.path).catch(() => {});
    }

    // Scanned / Image PDF -> save immediately, keep PDF viewable, and start background OCR queue!
    if (parsed.needsOcr && isPdf) {
      const totalPages = parsed.pageOrSlideCount || (await getPdfPageCount(file.path)) || 1;
      const placeholderText = `（检测到扫描版 PDF，共 ${totalPages} 页，正在后台自动进行中文 OCR 文字识别；你现在就可以点「查看原版 PDF」直接看书，识别进度会实时写入章节）`;

      const result = await saveMaterialAndChapters({
        courseId,
        title,
        category,
        fileName: originalName,
        fileType: 'pdf',
        filePath: savedFileName,
        rawText: placeholderText,
        ocrStatus: 'queued',
        ocrTotalPages: totalPages,
        createPlaceholderChapter: category === 'textbook',
      });

      enqueuePdfOcr({
        materialId: result.id,
        startPage: 1,
        endPage: totalPages,
        existingPagesText: parsed.pagesText,
      });

      res.status(201).json({
        ...result,
        ocrQueued: true,
        ocrTotalPages: totalPages,
      });
      return;
    }

    if (!parsed.text || parsed.text.length < 5) {
      if (isPdf) await fs.unlink(file.path).catch(() => {});
      res.status(400).json({ error: '未能从文件中提取到有效文字内容，请确认文件是否清晰或未加密。' });
      return;
    }

    const result = await saveMaterialAndChapters({
      courseId,
      title,
      category,
      fileName: originalName,
      fileType: parsed.fileType,
      filePath: savedFileName,
      rawText: parsed.text,
      ocrStatus: 'none',
      ocrTotalPages: parsed.pageOrSlideCount || 0,
      pagesText: parsed.pagesText,
    });

    res.status(201).json(result);
  } catch (err) {
    if (file) await fs.unlink(file.path).catch(() => {});
    res.status(500).json({ error: `文件解析失败: ${(err as Error).message}` });
  }
});

/**
 * Trigger / restart OCR on an uploaded PDF (optionally for a specific page range).
 */
router.post('/:id/re-ocr', requireAdmin, async (req, res) => {
  const mat = db.prepare('SELECT id, file_path, ocr_total_pages FROM materials WHERE id = ?').get(String(req.params.id)) as
    | { id: string; file_path: string; ocr_total_pages: number }
    | undefined;

  if (!mat || !mat.file_path) {
    res.status(404).json({ error: '该资料没有保存原 PDF 文件，无法重新 OCR' });
    return;
  }

  const { startPage, endPage, replaceExisting = false } = (req.body || {}) as {
    startPage?: number;
    endPage?: number;
    replaceExisting?: boolean;
  };
  enqueuePdfOcr({
    materialId: mat.id,
    startPage: startPage ? Number(startPage) : 1,
    endPage: endPage ? Number(endPage) : mat.ocr_total_pages || undefined,
    replaceExisting: Boolean(replaceExisting),
  });

  res.json({ ok: true, ocrStatus: 'queued' });
});

router.post('/:id/stop-ocr', requireAdmin, (req, res) => {
  cancelPdfOcr(String(req.params.id));
  res.json({ ok: true });
});

router.post('/course/:courseId/paste', requireAdmin, async (req, res) => {
  const courseId = String(req.params.courseId);
  const { title, category = 'key_points', rawText } = req.body as {
    title?: string;
    category?: string;
    rawText?: string;
  };

  if (!['textbook', 'past_exam', 'key_points', 'question_types'].includes(category)) {
    res.status(400).json({ error: '无效的资料分类' });
    return;
  }
  if (!rawText || !rawText.trim()) {
    res.status(400).json({ error: '请粘贴资料内容' });
    return;
  }

  const cleanTitle = title?.trim() || `粘贴资料-${getShanghaiDate()}`;
  const result = await saveMaterialAndChapters({
    courseId,
    title: cleanTitle,
    category,
    fileName: '',
    fileType: 'text',
    filePath: '',
    rawText: rawText.trim(),
    ocrStatus: 'none',
    ocrTotalPages: 0,
  });
  res.status(201).json(result);
});

async function saveMaterialAndChapters(params: {
  courseId: string;
  title: string;
  category: string;
  fileName: string;
  fileType: string;
  filePath: string;
  rawText: string;
  ocrStatus: string;
  ocrTotalPages: number;
  createPlaceholderChapter?: boolean;
  pagesText?: string[];
}) {
  const materialId = uid();
  const now = nowIso();
  const baseTitle = params.title.replace(/\.[^.]+$/, '');

  const chapters = params.createPlaceholderChapter
    ? [{ title: `${baseTitle}（正在 OCR 识别中）`, content: params.rawText }]
    : params.category === 'textbook'
      ? splitIntoChapters(params.rawText, baseTitle, params.fileType)
      : [];

  const startPages =
    chapters.length > 0 && !params.createPlaceholderChapter && params.fileType === 'pdf'
      ? await computeChapterStartPages(chapters, {
          pdfPath: params.filePath ? path.join(UPLOADS_DIR, path.basename(params.filePath)) : undefined,
          pagesText: params.pagesText,
        })
      : chapters.map(() => 1);

  db.prepare(`
    INSERT INTO materials (id, course_id, title, category, file_name, file_type, file_path, raw_text, char_count, chapter_count, ocr_status, ocr_progress, ocr_total_pages, ocr_error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '', ?)
  `).run(
    materialId,
    params.courseId,
    params.title,
    params.category,
    params.fileName,
    params.fileType,
    params.filePath,
    params.rawText,
    params.createPlaceholderChapter ? 0 : params.rawText.length,
    chapters.length,
    params.ocrStatus,
    params.ocrTotalPages,
    now
  );

  if (chapters.length > 0) {
    const maxIdxRow = db
      .prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM chapters WHERE course_id = ?')
      .get(params.courseId) as { maxIdx: number };
    let nextIdx = (maxIdxRow?.maxIdx ?? -1) + 1;

    const insertCh = db.prepare(`
      INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, start_page, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '', '', 0, ?, ?)
    `);
    chapters.forEach((ch, idx) => {
      insertCh.run(uid(), params.courseId, materialId, nextIdx++, ch.title, ch.content, startPages[idx] || 1, now);
    });
  }

  db.prepare('UPDATE courses SET updated_at = ? WHERE id = ?').run(now, params.courseId);

  return {
    id: materialId,
    title: params.title,
    category: params.category,
    charCount: params.createPlaceholderChapter ? 0 : params.rawText.length,
    chapterCount: chapters.length,
  };
}

router.post('/:id/extract-questions', requireAdmin, async (req, res) => {
  try {
    const mat = db.prepare('SELECT * FROM materials WHERE id = ?').get(String(req.params.id)) as
      | { id: string; course_id: string; title: string; raw_text: string; ocr_status: string }
      | undefined;

    if (!mat) {
      res.status(404).json({ error: '资料不存在' });
      return;
    }
    if (mat.ocr_status === 'queued' || mat.ocr_status === 'running') {
      res.status(400).json({ error: '该文档正在后台 OCR 识别文字中，请稍等几秒识别完成后再抽取试题。' });
      return;
    }

    const excerpt = truncateText(mat.raw_text, 10000);
    const parsed = await chatJSON<{
      questions: Array<{
        type: string;
        difficulty?: string;
        stem: string;
        options?: string[];
        answer: string;
        rubric?: string[];
        explanation?: string;
        knowledgePoints?: string[];
      }>;
    }>([
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请将下面这份往年试题/习题文档《${mat.title}》中的题目提取为结构化题库（最多提取 15 道代表性题目；若原卷没有标准答案或解析，请你作为教授补全准确答案、采分点 rubric 与详细解析）。
允许的 type 值：single_choice, multiple_choice, true_false, fill_blank, short_answer, analysis, calculation, programming。
单选题答案只写单个字母（如 "A"），多选题写字母组合（如 "ABC"），判断题写 "正确" 或 "错误"。

【试题文本】
${excerpt}

严格返回 JSON：
{
  "questions": [
    {
      "type": "single_choice",
      "difficulty": "medium",
      "stem": "题干（公式用 $...$）",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "answer": "A",
      "rubric": ["采分点1", "采分点2"],
      "explanation": "详细解析",
      "knowledgePoints": ["知识点1"]
    }
  ]
}`,
      },
    ], { usageContext: { feature: 'past_exam_extract', courseId: mat.course_id } });

    const allowedTypes = new Set([
      'single_choice',
      'multiple_choice',
      'true_false',
      'fill_blank',
      'short_answer',
      'analysis',
      'calculation',
      'programming',
    ]);

    const insertQ = db.prepare(`
      INSERT INTO questions (id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json, explanation, knowledge_points_json, tags_json, source_basis, stem_hash, created_at)
      VALUES (?, ?, NULL, 'extracted_past_exam', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const now = nowIso();
    let count = 0;
    for (const q of parsed.questions || []) {
      if (!q.stem || !q.answer) continue;
      const qType = allowedTypes.has(q.type) ? q.type : 'short_answer';
      const diff = q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';
      const qId = uid();
      insertQ.run(
        qId,
        mat.course_id,
        qType,
        diff,
        q.stem,
        JSON.stringify(Array.isArray(q.options) ? q.options : []),
        String(q.answer),
        JSON.stringify(Array.isArray(q.rubric) ? q.rubric : []),
        q.explanation || '',
        JSON.stringify(Array.isArray(q.knowledgePoints) ? q.knowledgePoints : []),
        JSON.stringify(['往年真题', mat.title]),
        `提取自往年真题：${mat.title}`,
        computeStemHash(q.stem),
        now
      );
      autoLinkQuestion(mat.course_id, qId);
      count += 1;
    }

    res.json({ ok: true, extractedCount: count });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Re-split a textbook material into chapters with the latest heading/header-filtering rules,
 * preserving any already-generated AI guides by matching chapter titles.
 */
router.post('/:id/resplit', requireAdmin, async (req, res) => {
  const mat = db.prepare('SELECT * FROM materials WHERE id = ?').get(String(req.params.id)) as
    | { id: string; course_id: string; title: string; category: string; file_type: string; file_path: string; raw_text: string }
    | undefined;

  if (!mat) {
    res.status(404).json({ error: '资料不存在' });
    return;
  }

  const oldChapters = db
    .prepare('SELECT id, idx, title, summary, guide_markdown, mastery_score FROM chapters WHERE material_id = ? ORDER BY idx ASC')
    .all(mat.id) as Array<{
    id: string;
    idx: number;
    title: string;
    summary: string;
    guide_markdown: string;
    mastery_score: number;
  }>;

  const cleanedRaw = cleanText(mat.raw_text);
  const newChapters = splitIntoChapters(cleanedRaw, mat.title.replace(/\.[^.]+$/, ''), mat.file_type);
  const startPages =
    mat.file_type === 'pdf' && mat.file_path
      ? await computeChapterStartPages(newChapters, {
          pdfPath: path.join(UPLOADS_DIR, path.basename(mat.file_path)),
        })
      : newChapters.map(() => 1);
  const now = nowIso();

  // Build map of existing AI guides by chapter key (e.g. "第一章", "导论") or exact title
  const savedGuides = oldChapters.filter((c) => c.guide_markdown && c.guide_markdown.length > 20);
  const findGuide = (newTitle: string, idx: number) => {
    const normNew = newTitle.replace(/\s+/g, '');
    const exact = savedGuides.find((g) => {
      const normOld = g.title.replace(/\s+/g, '');
      if (normOld === normNew) return true;
      const mNew = normNew.match(/^第[零一二三四五六七八九十百0-9]+章/);
      const mOld = normOld.match(/^第[零一二三四五六七八九十百0-9]+章/);
      if (mNew && mOld && mNew[0] === mOld[0] && !normNew.includes('第2部分') && !normNew.includes('第3部分') && !normNew.includes('第4部分')) {
        return true;
      }
      if (idx === 0 && (normOld.includes('导论') || normOld.includes('前言')) && (normNew.includes('导论') || normNew.includes('前言'))) {
        return true;
      }
      return false;
    });
    return exact;
  };

  db.prepare('DELETE FROM chapters WHERE material_id = ?').run(mat.id);

  const baseIdxRow = db
    .prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM chapters WHERE course_id = ?')
    .get(mat.course_id) as { maxIdx: number };
  let nextIdx = (baseIdxRow?.maxIdx ?? -1) + 1;

  const insertCh = db.prepare(`
    INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, start_page, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (let i = 0; i < newChapters.length; i++) {
    const ch = newChapters[i];
    const prev = findGuide(ch.title, i);
    insertCh.run(
      uid(),
      mat.course_id,
      mat.id,
      nextIdx++,
      ch.title,
      ch.content,
      prev?.summary || '',
      prev?.guide_markdown || '',
      prev?.mastery_score || 0,
      startPages[i] || 1,
      now
    );
  }

  db.prepare('UPDATE materials SET raw_text = ?, char_count = ?, chapter_count = ? WHERE id = ?').run(
    cleanedRaw,
    cleanedRaw.length,
    newChapters.length,
    mat.id
  );
  res.json({
    ok: true,
    charCount: cleanedRaw.length,
    chapterCount: newChapters.length,
    chapters: newChapters.map((c, i) => ({ title: c.title, chars: c.content.length, startPage: startPages[i] || 1 })),
  });
});

router.delete('/:id', requireAdmin, async (req, res) => {
  const mat = db.prepare('SELECT file_path FROM materials WHERE id = ?').get(String(req.params.id)) as
    | { file_path?: string }
    | undefined;
  db.prepare('DELETE FROM materials WHERE id = ?').run(String(req.params.id));
  if (mat?.file_path) {
    await fs.unlink(path.join(UPLOADS_DIR, path.basename(mat.file_path))).catch(() => {});
  }
  res.json({ ok: true });
});

export default router;
