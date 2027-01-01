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
import { inspectChoiceQuestion } from '../services/choiceOptionQuality.ts';
import {
  extractDocxMedia,
  extractPdfMedia,
  extractPptxMedia,
  saveScannedImageAsMaterialMedia,
} from '../services/mediaExtractor.ts';
import {
  assessQuestionImageDependency,
  attachMaterialMediaToQuestion,
  listMaterialMediaForUser,
  stripLargeInlineBase64FromStem,
} from '../services/questionMedia.service.ts';
import { getReqUser } from '../shared/authContext.ts';
import { getShanghaiDate } from '../services/time.ts';
import { HttpError } from '../services/permissions.ts';
import { getClientIp, getClientUserAgent, logSecurityAudit } from '../services/securityAudit.ts';
import {
  assertCourseAccess,
  assertMaterialAccessible,
  assertMaterialManageable,
  canManageCourse,
  materialVisibilitySql,
} from '../services/coursePermissions.ts';

const router = Router();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.bin';
    cb(null, `${Date.now()}-${uid().slice(0, 8)}${ext}`);
  },
});

const ALLOWED_UPLOAD_EXTS = new Set([
  '.pdf',
  '.txt',
  '.md',
  '.markdown',
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.csv',
  '.json',
]);

const upload = multer({
  storage,
  limits: { fileSize: 150 * 1024 * 1024 }, // 150MB for full scanned textbooks
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      cb(new HttpError(400, `不支持的文件类型 (${ext || '未知'})，仅允许 PDF/Word/PPT/Markdown/TXT/图片`, 'INVALID_FILE_TYPE'));
      return;
    }
    cb(null, true);
  },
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

router.get('/course/:courseId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = String(req.params.courseId);
    assertCourseAccess(user, courseId);
    const vis = materialVisibilitySql('', user.id);
    const manageable = canManageCourse(user, courseId);
    const rows = db
      .prepare(
        `SELECT id, course_id, title, category, file_name, file_type, file_path,
                char_count, chapter_count, ocr_status, ocr_progress, ocr_total_pages, ocr_error,
                COALESCE(visibility, 'course_shared') AS visibility, owner_user_id, uploaded_by_user_id,
                created_at, substr(raw_text, 1, 300) AS preview
         FROM materials
         WHERE course_id = ? AND COALESCE(file_type, '') != 'import_staging' AND ${vis.clause}
         ORDER BY created_at DESC`
      )
      .all(courseId, ...vis.params) as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        canManage:
          r.visibility === 'private'
            ? String(r.owner_user_id || '') === user.id || user.role === 'admin'
            : manageable,
      }))
    );
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/resources-summary', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = String(req.params.courseId);
    assertCourseAccess(user, courseId);
    const vis = materialVisibilitySql('', user.id);

    const matCounts = db
      .prepare(`
        SELECT
          SUM(CASE WHEN category = 'textbook' AND (owner_user_id IS NULL OR visibility = 'course_shared') THEN 1 ELSE 0 END) AS sharedTextbooks,
          SUM(CASE WHEN category = 'textbook' AND owner_user_id = ? AND visibility = 'private' THEN 1 ELSE 0 END) AS privateTextbooks,
          SUM(CASE WHEN category = 'key_points' THEN 1 ELSE 0 END) AS keyPointsDocs,
          SUM(CASE WHEN category = 'question_types' THEN 1 ELSE 0 END) AS blueprintDocs,
          SUM(CASE WHEN category = 'past_exam' THEN 1 ELSE 0 END) AS pastExamDocs,
          SUM(CASE WHEN visibility = 'private' AND owner_user_id = ? THEN 1 ELSE 0 END) AS myPrivateMaterials
        FROM materials
        WHERE course_id = ? AND ${vis.clause}
      `)
      .get(user.id, user.id, courseId, ...vis.params) as Record<string, number>;

    const qCounts = db
      .prepare(`
        SELECT
          SUM(CASE WHEN owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public' THEN 1 ELSE 0 END) AS publicQuestions,
          SUM(CASE WHEN owner_user_id = ? THEN 1 ELSE 0 END) AS privateQuestions,
          SUM(CASE WHEN (COALESCE(is_ai_generated, 0) = 1 OR source IN ('generated', 'variant')) AND ((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?) THEN 1 ELSE 0 END) AS aiQuestions,
          SUM(CASE WHEN source = 'extracted_past_exam' AND ((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?) THEN 1 ELSE 0 END) AS pastExamQuestions
        FROM questions
        WHERE course_id = ?
      `)
      .get(user.id, user.id, user.id, courseId) as Record<string, number>;

    const chCounts = db
      .prepare(`
        SELECT
          COUNT(*) AS totalChapters,
          SUM(CASE WHEN length(guide_markdown) > 20 THEN 1 ELSE 0 END) AS aiGuideChapters
        FROM chapters
        WHERE course_id = ?
      `)
      .get(courseId) as Record<string, number>;

    const kpCounts = db
      .prepare(`
        SELECT
          COUNT(*) AS totalKps,
          SUM(CASE WHEN scope_status = 'must_exam' OR importance = 'high' THEN 1 ELSE 0 END) AS highImportanceKps
        FROM knowledge_points
        WHERE course_id = ?
      `)
      .get(courseId) as Record<string, number>;

    res.json({
      courseId,
      canManageCourse: canManageCourse(user, courseId),
      materials: {
        sharedTextbooks: Number(matCounts?.sharedTextbooks || 0),
        privateTextbooks: Number(matCounts?.privateTextbooks || 0),
        keyPointsDocs: Number(matCounts?.keyPointsDocs || 0),
        blueprintDocs: Number(matCounts?.blueprintDocs || 0),
        pastExamDocs: Number(matCounts?.pastExamDocs || 0),
        myPrivateMaterials: Number(matCounts?.myPrivateMaterials || 0),
      },
      questions: {
        publicQuestions: Number(qCounts?.publicQuestions || 0),
        privateQuestions: Number(qCounts?.privateQuestions || 0),
        aiQuestions: Number(qCounts?.aiQuestions || 0),
        pastExamQuestions: Number(qCounts?.pastExamQuestions || 0),
      },
      chapters: {
        totalChapters: Number(chCounts?.totalChapters || 0),
        aiGuideChapters: Number(chCounts?.aiGuideChapters || 0),
      },
      knowledgePoints: {
        totalKps: Number(kpCounts?.totalKps || 0),
        highImportanceKps: Number(kpCounts?.highImportanceKps || 0),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const row = assertMaterialAccessible(String(req.params.id), user);
    res.json(row);
  } catch (err) {
    next(err);
  }
});

/**
 * Stream the original uploaded PDF file inline so users can read original book pages in browser.
 */
router.get('/:id/file', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const row = assertMaterialAccessible(String(req.params.id), user) as {
      title: string;
      file_path: string;
      file_type: string;
      visibility?: string;
    };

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
      res.setHeader('Cache-Control', row.visibility === 'private' ? 'no-store, private' : 'private, no-cache');
    } else {
      res.setHeader('Cache-Control', 'no-store, private');
    }
    res.sendFile(absPath);
  } catch (err) {
    next(err);
  }
});

/**
 * Upload file(s):
 * - Course creators/admins can upload shared course materials (default 'course_shared') or private personal materials.
 * - Ordinary course members can upload personal private materials (strictly visibility='private', owner_user_id=user.id).
 */
router.post('/course/:courseId/upload', upload.single('file'), async (req, res, next) => {
  const file = req.file;
  try {
    const user = getReqUser(req);
    const courseId = String(req.params.courseId);
    assertCourseAccess(user, courseId);
    const manageable = canManageCourse(user, courseId);
    const requestedVis = String(req.body.visibility || '').trim();
    const visibility: 'course_shared' | 'private' =
      manageable && requestedVis !== 'private' ? 'course_shared' : 'private';
    const ownerUserId = visibility === 'private' ? user.id : null;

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
    const isDocx = parsed.fileType === 'docx';
    const isPptx = parsed.fileType === 'pptx';
    const isImageUpload = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'].includes(parsed.fileType);
    const savedFileName = isPdf ? path.basename(file.path) : '';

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
        createPlaceholderChapter: category === 'textbook' && visibility === 'course_shared',
        visibility,
        ownerUserId,
        uploadedByUserId: user.id,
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
      await fs.unlink(file.path).catch(() => {});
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
      visibility,
      ownerUserId,
      uploadedByUserId: user.id,
    });

    let extractedImageCount = 0;
    const mediaCtx = {
      materialId: result.id,
      courseId,
      visibility: visibility === 'private' ? ('private' as const) : ('public' as const),
      ownerUserId,
    };
    try {
      if (isPdf) {
        const imgs = await extractPdfMedia({ pdfPath: file.path, pagesText: parsed.pagesText, ctx: mediaCtx });
        extractedImageCount = imgs.length;
      } else if (isDocx) {
        const buf = await fs.readFile(file.path);
        const imgs = await extractDocxMedia(buf, mediaCtx);
        extractedImageCount = imgs.length;
      } else if (isPptx) {
        const buf = await fs.readFile(file.path);
        const imgs = await extractPptxMedia(buf, mediaCtx);
        extractedImageCount = imgs.length;
      } else if (isImageUpload) {
        const img = await saveScannedImageAsMaterialMedia(file.path, originalName, parsed.text, mediaCtx);
        extractedImageCount = img ? 1 : 0;
      }
    } catch (mediaErr) {
      console.warn(`[MediaExtract] Failed extracting media for material=${result.id}:`, (mediaErr as Error).message);
    } finally {
      if (!isPdf) {
        await fs.unlink(file.path).catch(() => {});
      }
    }

    res.status(201).json({ ...result, extractedImageCount });
  } catch (err) {
    if (file) await fs.unlink(file.path).catch(() => {});
    next(err);
  }
});

/**
 * Trigger / restart OCR on an uploaded PDF (optionally for a specific page range).
 */
router.post('/:id/re-ocr', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const mat = assertMaterialManageable(String(req.params.id), user) as {
      id: string;
      file_path: string;
      ocr_total_pages: number;
    };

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
  } catch (err) {
    next(err);
  }
});

router.post('/:id/stop-ocr', (req, res, next) => {
  try {
    const user = getReqUser(req);
    assertMaterialManageable(String(req.params.id), user);
    cancelPdfOcr(String(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/paste', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = String(req.params.courseId);
    assertCourseAccess(user, courseId);
    const manageable = canManageCourse(user, courseId);

    const { title, category = 'key_points', rawText, visibility: reqVis } = req.body as {
      title?: string;
      category?: string;
      rawText?: string;
      visibility?: string;
    };

    if (!['textbook', 'past_exam', 'key_points', 'question_types'].includes(category)) {
      res.status(400).json({ error: '无效的资料分类' });
      return;
    }
    if (!rawText || !rawText.trim()) {
      res.status(400).json({ error: '请粘贴资料内容' });
      return;
    }

    const visibility: 'course_shared' | 'private' =
      manageable && reqVis !== 'private' ? 'course_shared' : 'private';
    const ownerUserId = visibility === 'private' ? user.id : null;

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
      visibility,
      ownerUserId,
      uploadedByUserId: user.id,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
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
  visibility?: 'course_shared' | 'private';
  ownerUserId?: string | null;
  uploadedByUserId?: string | null;
}) {
  const materialId = uid();
  const now = nowIso();
  const baseTitle = params.title.replace(/\.[^.]+$/, '');
  const visibility = params.visibility || 'course_shared';

  // Only shared course textbooks (including a creator's own private course textbooks!) split into course chapters.
  // Private materials attached to a shared public course stay strictly private without polluting shared chapters.
  const chapters = params.createPlaceholderChapter
    ? [{ title: `${baseTitle}（正在 OCR 识别中）`, content: params.rawText }]
    : params.category === 'textbook' && visibility === 'course_shared'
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
    INSERT INTO materials (id, course_id, title, category, file_name, file_type, file_path, raw_text, char_count, chapter_count, ocr_status, ocr_progress, ocr_total_pages, ocr_error, owner_user_id, visibility, uploaded_by_user_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '', ?, ?, ?, ?)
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
    params.ownerUserId || null,
    visibility,
    params.uploadedByUserId || null,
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
    visibility,
    charCount: params.createPlaceholderChapter ? 0 : params.rawText.length,
    chapterCount: chapters.length,
  };
}

router.post('/:id/extract-questions', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const mat = assertMaterialManageable(String(req.params.id), user) as {
      id: string;
      course_id: string;
      title: string;
      raw_text: string;
      ocr_status: string;
      visibility?: string;
    };
    if (mat.ocr_status === 'queued' || mat.ocr_status === 'running') {
      res.status(400).json({ error: '该文档正在后台 OCR 识别文字中，请稍等几秒识别完成后再抽取试题。' });
      return;
    }

    const excerpt = truncateText(mat.raw_text, 10000);
    const matMediaList = listMaterialMediaForUser(user, mat.id);
    const matMediaCatalog =
      matMediaList.length > 0
        ? `\n【本资料已提取原图清单（如题目依赖原图，请通过 mediaRefs 关联对应 materialMediaId，严禁编造或内联 Base64）】\n` +
          matMediaList
            .slice(0, 40)
            .map(
              (m) =>
                `- mediaId="${m.id}" | 第${m.pageNumber ?? '?'}页 | 标题="${m.caption}" | 上下文="${m.contextText.slice(0, 80)}"`
            )
            .join('\n')
        : '';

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
        sourcePage?: number;
        sourceQuestionNo?: string;
        mediaRefs?: Array<{
          materialMediaId: string;
          role?: 'stem' | 'option' | 'sub_question' | 'explanation' | 'reference_answer';
          optionKey?: string;
          subQuestionId?: string;
          caption?: string;
        }>;
      }>;
    }>([
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请将下面这份往年试题/习题文档《${mat.title}》中的题目提取为结构化题库（最多提取 15 道代表性题目；若原卷没有标准答案或解析，请你作为教授补全准确答案、采分点 rubric 与详细解析）。
允许的 type 值：single_choice, multiple_choice, true_false, fill_blank, short_answer, analysis, calculation, programming。
单选题答案只写单个字母（如 "A"），多选题写字母组合（如 "ABC"），判断题写 "正确" 或 "错误"。
如题目含图示且在下方原图清单中有对应原图，请在 mediaRefs 中关联；若无对应原图，切勿编造图片或输出 Base64。${matMediaCatalog}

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
      "knowledgePoints": ["知识点1"],
      "sourcePage": 1,
      "sourceQuestionNo": "1",
      "mediaRefs": []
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

    const isPrivateMat = mat.visibility === 'private';
    const qOwnerId = isPrivateMat || user.role !== 'admin' ? user.id : null;
    const qVisibility = qOwnerId ? 'private' : 'public';
    const validMatMediaIds = new Set(matMediaList.map((m) => m.id));

    const insertQ = db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
        explanation, knowledge_points_json, tags_json, source_basis, stem_hash, owner_user_id,
        visibility, creator_user_id, needs_image, missing_image_reason, image_review_status,
        source_material_id, source_page, source_question_no, created_at
      )
      VALUES (?, ?, NULL, 'extracted_past_exam', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const now = nowIso();
    let count = 0;
    let skippedInvalid = 0;
    let attachedImagesCount = 0;
    let flaggedNeedsImageCount = 0;

    for (const q of parsed.questions || []) {
      if (!q.stem || !q.answer) continue;
      const { cleaned: cleanStem } = stripLargeInlineBase64FromStem(q.stem);
      if (!cleanStem) continue;
      const qType = allowedTypes.has(q.type) ? q.type : 'short_answer';
      let opts = Array.isArray(q.options) ? q.options.map((o) => String(o ?? '').trim()) : [];
      if (qType === 'single_choice' || qType === 'multiple_choice') {
        const check = inspectChoiceQuestion({ type: qType, stem: cleanStem, options: opts, answer: String(q.answer) });
        if (!check.valid) {
          if (check.repairability === 'auto_high' && check.proposedOptions) {
            opts = check.proposedOptions;
          } else {
            skippedInvalid += 1;
            continue;
          }
        }
      }
      const validRefs = (Array.isArray(q.mediaRefs) ? q.mediaRefs : []).filter(
        (ref) => ref && typeof ref.materialMediaId === 'string' && validMatMediaIds.has(ref.materialMediaId)
      );
      const imgAssessment = assessQuestionImageDependency({
        stem: cleanStem,
        options: opts,
        mediaCount: validRefs.length,
      });
      if (imgAssessment.needsImage) flaggedNeedsImageCount += 1;

      const diff = q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';
      const qId = uid();
      insertQ.run(
        qId,
        mat.course_id,
        qType,
        diff,
        cleanStem,
        JSON.stringify(opts),
        String(q.answer),
        JSON.stringify(Array.isArray(q.rubric) ? q.rubric : []),
        q.explanation || '',
        JSON.stringify(Array.isArray(q.knowledgePoints) ? q.knowledgePoints : []),
        JSON.stringify(['往年真题', mat.title]),
        `提取自往年真题：${mat.title}`,
        computeStemHash(cleanStem),
        qOwnerId,
        qVisibility,
        user.id,
        imgAssessment.needsImage ? 1 : 0,
        imgAssessment.needsImage ? imgAssessment.reason : '',
        imgAssessment.needsImage ? 'needs_image' : validRefs.length > 0 ? 'recovered' : 'none',
        mat.id,
        typeof q.sourcePage === 'number' && Number.isFinite(q.sourcePage) ? Math.floor(q.sourcePage) : null,
        typeof q.sourceQuestionNo === 'string' ? q.sourceQuestionNo.slice(0, 40) : '',
        now
      );

      for (let mIdx = 0; mIdx < validRefs.length; mIdx++) {
        const ref = validRefs[mIdx];
        try {
          attachMaterialMediaToQuestion({
            materialMediaId: ref.materialMediaId,
            questionId: qId,
            role: ref.role || 'stem',
            optionKey: ref.optionKey,
            subQuestionId: ref.subQuestionId,
            sortOrder: mIdx,
            caption: ref.caption,
            sourceQuestionNo: typeof q.sourceQuestionNo === 'string' ? q.sourceQuestionNo : undefined,
            extractionMethod: 'past_exam_extract',
            uploadedByUserId: user.id,
          });
          attachedImagesCount += 1;
        } catch {
          // ignore
        }
      }

      autoLinkQuestion(mat.course_id, qId);
      count += 1;
    }

    res.json({
      ok: true,
      extractedCount: count,
      skippedInvalidCount: skippedInvalid,
      attachedImagesCount,
      flaggedNeedsImageCount,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Re-split a textbook material into chapters with the latest heading/header-filtering rules,
 * preserving any already-generated AI guides by matching chapter titles.
 */
router.post('/:id/resplit', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const mat = assertMaterialManageable(String(req.params.id), user) as {
      id: string;
      course_id: string;
      title: string;
      category: string;
      file_type: string;
      file_path: string;
      raw_text: string;
    };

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
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const mat = assertMaterialManageable(String(req.params.id), user) as { file_path?: string; course_id?: string; title?: string };
    db.prepare('DELETE FROM materials WHERE id = ?').run(String(req.params.id));
    if (mat?.file_path) {
      await fs.unlink(path.join(UPLOADS_DIR, path.basename(mat.file_path))).catch(() => {});
    }
    logSecurityAudit({
      eventType: 'data.delete',
      actorUserId: user.id,
      actorUsername: user.username,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'success',
      detail: { resource: 'material', materialId: String(req.params.id), courseId: mat?.course_id || '' },
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
