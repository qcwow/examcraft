import fs from 'node:fs';
import path from 'node:path';
import type {
  AuthUser,
  ImageReviewStatus,
  MaterialMediaItem,
  QuestionMediaItem,
  QuestionMediaRole,
} from '../../shared/contracts/index.ts';
import { BACKUPS_DIR, db, MEDIA_DIR, nowIso, runInTransaction, uid } from '../db.ts';
import { assertCourseAccess } from './coursePermissions.ts';
import { assertQuestionManageable, assertQuestionVisible, HttpError } from './permissions.ts';
import { logSecurityAudit } from './securityAudit.ts';
import { invalidatePastPaperAuditCacheByQuestion } from './pastPaperCacheInvalidator.ts';

export const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB
export const VALID_MEDIA_ROLES = new Set<QuestionMediaRole>([
  'stem',
  'option',
  'sub_question',
  'explanation',
  'reference_answer',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * Inspect raster image magic bytes & native pixel dimensions (zero native deps).
 * Rejects SVG/HTML/arbitrary payloads to prevent XSS.
 */
export function inspectImageBuffer(buffer: Buffer): {
  mimeType: string;
  ext: string;
  width: number | null;
  height: number | null;
} {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new HttpError(400, '无效的图片文件数据', 'INVALID_IMAGE');
  }
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw new HttpError(413, '单张图片大小不能超过 10 MB', 'IMAGE_TOO_LARGE');
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..23
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    const width = buffer.length >= 24 ? buffer.readUInt32BE(16) : null;
    const height = buffer.length >= 24 ? buffer.readUInt32BE(20) : null;
    return { mimeType: 'image/png', ext: '.png', width, height };
  }

  // JPEG: FF D8 FF ... scan SOF0..SOF3 markers for width/height
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    let width: number | null = null;
    let height: number | null = null;
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buffer.length) break;
      const segLen = buffer.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buffer.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buffer.length) {
          height = buffer.readUInt16BE(offset + 3);
          width = buffer.readUInt16BE(offset + 5);
        }
        break;
      }
      offset += segLen;
    }
    return { mimeType: 'image/jpeg', ext: '.jpg', width, height };
  }

  // GIF: GIF87a / GIF89a
  if (buffer.slice(0, 4).toString('ascii') === 'GIF8' && (buffer[4] === 0x37 || buffer[4] === 0x39)) {
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    return { mimeType: 'image/gif', ext: '.gif', width, height };
  }

  // WebP: RIFF....WEBP
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
    let width: number | null = null;
    let height: number | null = null;
    const chunkType = buffer.slice(12, 16).toString('ascii');
    if (chunkType === 'VP8X' && buffer.length >= 30) {
      width = 1 + buffer.readUIntLE(24, 3);
      height = 1 + buffer.readUIntLE(27, 3);
    } else if (chunkType === 'VP8 ' && buffer.length >= 30) {
      width = buffer.readUInt16LE(26) & 0x3fff;
      height = buffer.readUInt16LE(28) & 0x3fff;
    } else if (chunkType === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    }
    return { mimeType: 'image/webp', ext: '.webp', width, height };
  }

  throw new HttpError(400, '仅支持 PNG / JPG / WebP / GIF 格式的清晰图片', 'UNSUPPORTED_IMAGE_FORMAT');
}

export function mimeFromExt(fileName: string): string | null {
  return EXT_TO_MIME[path.extname(fileName).toLowerCase()] || null;
}

export function resolveSafeMediaAbsolutePath(relativeStoragePath: string): string {
  const cleaned = String(relativeStoragePath || '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
    throw new HttpError(400, '非法媒体存储路径', 'INVALID_MEDIA_PATH');
  }
  const abs = path.resolve(MEDIA_DIR, cleaned);
  const root = path.resolve(MEDIA_DIR);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new HttpError(400, '非法媒体存储路径', 'INVALID_MEDIA_PATH');
  }
  return abs;
}

/**
 * Guard against stuffing large Base64 data URIs directly into question stems.
 */
export function containsLargeInlineBase64Image(text: string): boolean {
  const s = String(text || '');
  return /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{256,}/i.test(s);
}

export function stripLargeInlineBase64FromStem(text: string): { cleaned: string; removedCount: number } {
  let removedCount = 0;
  const cleaned = String(text || '').replace(
    /!\[[^\]]*\]\(data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+\)/gi,
    () => {
      removedCount += 1;
      return '';
    }
  );
  return { cleaned: cleaned.trim(), removedCount };
}

export function serializeQuestionMediaRow(row: Record<string, unknown>): QuestionMediaItem {
  const id = String(row.id);
  return {
    id,
    questionId: String(row.question_id),
    courseId: String(row.course_id),
    role: String(row.role || 'stem') as QuestionMediaRole,
    optionKey: row.option_key ? String(row.option_key) : undefined,
    subQuestionId: row.sub_question_id ? String(row.sub_question_id) : undefined,
    sortOrder: Number(row.sort_order || 0),
    caption: String(row.caption || ''),
    altText: String(row.alt_text || row.caption || '题目图示'),
    url: `/api/media/questions/${id}`,
    mimeType: String(row.mime_type || 'image/png'),
    fileSize: Number(row.file_size || 0),
    width: row.width !== null && row.width !== undefined ? Number(row.width) : null,
    height: row.height !== null && row.height !== undefined ? Number(row.height) : null,
    sourceMaterialId: row.source_material_id ? String(row.source_material_id) : null,
    sourcePage: row.source_page !== null && row.source_page !== undefined ? Number(row.source_page) : null,
    sourceQuestionNo: row.source_question_no ? String(row.source_question_no) : undefined,
    bbox: (() => {
      if (!row.bbox_json) return null;
      try {
        const parsed = JSON.parse(String(row.bbox_json));
        if (Array.isArray(parsed) && parsed.length === 4 && parsed.every((n) => typeof n === 'number')) {
          return parsed as [number, number, number, number];
        }
      } catch {
        // ignore invalid bbox_json
      }
      return null;
    })(),
    extractionMethod: String(row.extraction_method || 'manual_upload'),
    visibility: String(row.visibility || 'public') === 'private' ? 'private' : 'public',
    createdAt: row.created_at ? String(row.created_at) : undefined,
  };
}

export function serializeMaterialMediaRow(row: Record<string, unknown>): MaterialMediaItem {
  const id = String(row.id);
  return {
    id,
    materialId: String(row.material_id),
    courseId: String(row.course_id),
    pageNumber: row.page_number !== null && row.page_number !== undefined ? Number(row.page_number) : null,
    sortOrder: Number(row.sort_order || 0),
    originalRef: String(row.original_ref || ''),
    caption: String(row.caption || ''),
    contextText: String(row.context_text || ''),
    url: `/api/media/materials/${id}`,
    mimeType: String(row.mime_type || 'image/png'),
    fileSize: Number(row.file_size || 0),
    width: row.width !== null && row.width !== undefined ? Number(row.width) : null,
    height: row.height !== null && row.height !== undefined ? Number(row.height) : null,
    extractionMethod: String(row.extraction_method || 'unknown'),
    createdAt: row.created_at ? String(row.created_at) : undefined,
  };
}

/**
 * Save a material-level extracted image to persistent MEDIA_DIR/materials/<materialId>/ and DB.
 */
export function saveMaterialMediaBuffer(params: {
  materialId: string;
  courseId: string;
  buffer: Buffer;
  pageNumber?: number | null;
  sortOrder?: number;
  originalRef?: string;
  caption?: string;
  contextText?: string;
  extractionMethod: string;
  bbox?: number[] | null;
  visibility?: 'public' | 'private';
  ownerUserId?: string | null;
}): MaterialMediaItem {
  const meta = inspectImageBuffer(params.buffer);
  const id = uid();
  const relDir = path.join('materials', params.materialId);
  const relPath = path.join(relDir, `${id}${meta.ext}`);
  const absPath = resolveSafeMediaAbsolutePath(relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, params.buffer);

  const now = nowIso();
  const vis = params.ownerUserId || params.visibility === 'private' ? 'private' : 'public';
  db.prepare(`
    INSERT INTO material_media (
      id, material_id, course_id, page_number, sort_order, original_ref, caption, context_text,
      storage_path, mime_type, file_size, width, height, extraction_method, bbox_json,
      visibility, owner_user_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.materialId,
    params.courseId,
    params.pageNumber ?? null,
    params.sortOrder ?? 0,
    params.originalRef || '',
    (params.caption || '').slice(0, 240),
    (params.contextText || '').slice(0, 1000),
    relPath,
    meta.mimeType,
    params.buffer.length,
    meta.width,
    meta.height,
    params.extractionMethod,
    params.bbox ? JSON.stringify(params.bbox) : null,
    vis,
    params.ownerUserId || null,
    now
  );

  const row = db.prepare('SELECT * FROM material_media WHERE id = ?').get(id) as Record<string, unknown>;
  return serializeMaterialMediaRow(row);
}

/**
 * List material media visible to a user.
 */
export function listMaterialMediaForUser(user: AuthUser, materialId: string): MaterialMediaItem[] {
  const mat = db
    .prepare("SELECT id, course_id, owner_user_id, COALESCE(visibility, 'public') AS visibility FROM materials WHERE id = ?")
    .get(materialId) as { id: string; course_id: string; owner_user_id: string | null; visibility: string } | undefined;
  if (!mat) throw new HttpError(404, '资料不存在', 'NOT_FOUND');
  assertCourseAccess(user, mat.course_id);
  if (mat.visibility === 'private' && mat.owner_user_id && mat.owner_user_id !== user.id && user.role !== 'admin') {
    throw new HttpError(403, '无权访问他人私人资料图片', 'FORBIDDEN');
  }
  const rows = db
    .prepare('SELECT * FROM material_media WHERE material_id = ? ORDER BY COALESCE(page_number, 0) ASC, sort_order ASC, created_at ASC')
    .all(materialId) as Array<Record<string, unknown>>;
  return rows.map(serializeMaterialMediaRow);
}

/**
 * Attach a new image buffer to a question (inherits the question's public/private ownership automatically!).
 */
export function saveQuestionMediaBuffer(params: {
  questionId: string;
  buffer: Buffer;
  role: QuestionMediaRole;
  optionKey?: string;
  subQuestionId?: string;
  sortOrder?: number;
  caption?: string;
  altText?: string;
  sourceMaterialId?: string | null;
  sourcePage?: number | null;
  sourceQuestionNo?: string;
  extractionMethod?: string;
  bbox?: number[] | null;
  uploadedByUserId?: string | null;
  clearNeedsImage?: boolean;
}): QuestionMediaItem {
  if (!VALID_MEDIA_ROLES.has(params.role)) {
    throw new HttpError(400, `无效的图片用途角色: ${params.role}`, 'VALIDATION_ERROR');
  }
  const qRow = db
    .prepare("SELECT id, course_id, owner_user_id, COALESCE(visibility, 'public') AS visibility FROM questions WHERE id = ?")
    .get(params.questionId) as
    | { id: string; course_id: string; owner_user_id: string | null; visibility: string }
    | undefined;
  if (!qRow) throw new HttpError(404, '题目不存在', 'NOT_FOUND');

  const meta = inspectImageBuffer(params.buffer);
  const id = uid();
  const relDir = path.join('questions', qRow.id);
  const relPath = path.join(relDir, `${id}${meta.ext}`);
  const absPath = resolveSafeMediaAbsolutePath(relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, params.buffer);

  const existingMax = (
    db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM question_media WHERE question_id = ? AND role = ?')
      .get(qRow.id, params.role) as { m: number }
  ).m;
  const sortOrder = params.sortOrder !== undefined ? params.sortOrder : existingMax + 1;
  const vis = qRow.owner_user_id || qRow.visibility === 'private' ? 'private' : 'public';
  const now = nowIso();

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO question_media (
        id, question_id, course_id, role, option_key, sub_question_id, sort_order,
        caption, alt_text, storage_path, mime_type, file_size, width, height,
        source_material_id, source_page, source_question_no, extraction_method, bbox_json,
        visibility, owner_user_id, uploaded_by_user_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      qRow.id,
      qRow.course_id,
      params.role,
      (params.optionKey || '').trim().toUpperCase(),
      (params.subQuestionId || '').trim(),
      sortOrder,
      (params.caption || '').trim().slice(0, 240),
      (params.altText || params.caption || '题目图示').trim().slice(0, 240),
      relPath,
      meta.mimeType,
      params.buffer.length,
      meta.width,
      meta.height,
      params.sourceMaterialId ?? null,
      params.sourcePage ?? null,
      (params.sourceQuestionNo || '').trim().slice(0, 40),
      params.extractionMethod || 'manual_upload',
      params.bbox ? JSON.stringify(params.bbox) : null,
      vis,
      qRow.owner_user_id || null,
      params.uploadedByUserId || null,
      now
    );

    if (
      params.clearNeedsImage !== false &&
      (params.role === 'stem' || params.role === 'option' || params.role === 'sub_question')
    ) {
      db.prepare(`
        UPDATE questions
        SET needs_image = 0,
            missing_image_reason = '',
            image_review_status = CASE WHEN image_review_status = 'needs_image' THEN 'verified' ELSE 'verified' END
        WHERE id = ?
      `).run(qRow.id);
    }
  });

  const row = db.prepare('SELECT * FROM question_media WHERE id = ?').get(id) as Record<string, unknown>;
  invalidatePastPaperAuditCacheByQuestion(qRow.id, qRow.course_id);
  return serializeQuestionMediaRow(row);
}

/**
 * Copy a material_media asset onto a question as question_media (preserving original image file cleanly).
 */
export function attachMaterialMediaToQuestion(params: {
  materialMediaId: string;
  questionId: string;
  role?: QuestionMediaRole;
  optionKey?: string;
  subQuestionId?: string;
  sortOrder?: number;
  caption?: string;
  sourceQuestionNo?: string;
  extractionMethod?: string;
  uploadedByUserId?: string | null;
}): QuestionMediaItem {
  const matMedia = db.prepare('SELECT * FROM material_media WHERE id = ?').get(params.materialMediaId) as
    | Record<string, unknown>
    | undefined;
  if (!matMedia) throw new HttpError(404, '资料图片资源不存在', 'NOT_FOUND');

  const srcPath = resolveSafeMediaAbsolutePath(String(matMedia.storage_path));
  if (!fs.existsSync(srcPath)) throw new HttpError(404, '原始图片文件已丢失', 'MEDIA_FILE_MISSING');
  const buf = fs.readFileSync(srcPath);

  return saveQuestionMediaBuffer({
    questionId: params.questionId,
    buffer: buf,
    role: params.role || 'stem',
    optionKey: params.optionKey,
    subQuestionId: params.subQuestionId,
    sortOrder: params.sortOrder,
    caption: params.caption || String(matMedia.caption || ''),
    sourceMaterialId: String(matMedia.material_id),
    sourcePage: matMedia.page_number !== null && matMedia.page_number !== undefined ? Number(matMedia.page_number) : null,
    sourceQuestionNo: params.sourceQuestionNo,
    extractionMethod: params.extractionMethod || String(matMedia.extraction_method || 'recovered'),
    uploadedByUserId: params.uploadedByUserId || null,
  });
}

/**
 * Clone all media from a private question onto its newly approved public copy (clean, public visibility, zero personal data!).
 */
export function cloneQuestionMediaToPublicCopy(sourceQuestionId: string, targetPublicQuestionId: string): number {
  const rows = db
    .prepare('SELECT * FROM question_media WHERE question_id = ? ORDER BY role ASC, sort_order ASC')
    .all(sourceQuestionId) as Array<Record<string, unknown>>;
  let copied = 0;
  for (const r of rows) {
    try {
      const abs = resolveSafeMediaAbsolutePath(String(r.storage_path));
      if (!fs.existsSync(abs)) continue;
      const buf = fs.readFileSync(abs);
      saveQuestionMediaBuffer({
        questionId: targetPublicQuestionId,
        buffer: buf,
        role: String(r.role) as QuestionMediaRole,
        optionKey: String(r.option_key || ''),
        subQuestionId: String(r.sub_question_id || ''),
        sortOrder: Number(r.sort_order || 0),
        caption: String(r.caption || ''),
        altText: String(r.alt_text || ''),
        sourceMaterialId: r.source_material_id ? String(r.source_material_id) : null,
        sourcePage: r.source_page !== null && r.source_page !== undefined ? Number(r.source_page) : null,
        sourceQuestionNo: String(r.source_question_no || ''),
        extractionMethod: String(r.extraction_method || 'shared_copy'),
        clearNeedsImage: false,
      });
      copied += 1;
    } catch {
      // skip missing files safely
    }
  }
  return copied;
}

/**
 * Batch-load media grouped by questionId (used by serializeQuestion / exam / drill / mistakes).
 * When `includeAnswerMedia === false`, strictly omits `reference_answer` and `explanation` images!
 */
export function getQuestionMediaMap(
  questionIds: string[],
  includeAnswerMedia = true
): Map<string, QuestionMediaItem[]> {
  const map = new Map<string, QuestionMediaItem[]>();
  const uniqueIds = Array.from(new Set(questionIds.filter(Boolean)));
  if (uniqueIds.length === 0) return map;

  const placeholders = uniqueIds.map(() => '?').join(',');
  const roleClause = includeAnswerMedia ? '' : "AND role NOT IN ('reference_answer', 'explanation')";
  const rows = db
    .prepare(`
      SELECT * FROM question_media
      WHERE question_id IN (${placeholders}) ${roleClause}
      ORDER BY sort_order ASC, created_at ASC
    `)
    .all(...uniqueIds) as Array<Record<string, unknown>>;

  for (const r of rows) {
    const qId = String(r.question_id);
    const arr = map.get(qId) || [];
    arr.push(serializeQuestionMediaRow(r));
    map.set(qId, arr);
  }
  return map;
}

export function listQuestionMedia(questionId: string, includeAnswerMedia = true): QuestionMediaItem[] {
  return getQuestionMediaMap([questionId], includeAnswerMedia).get(questionId) || [];
}

export function isQuestionAnswerMediaLockedForUser(user: AuthUser, questionId: string): boolean {
  if (user.role === 'admin') return false;
  const activeMock = db
    .prepare(`
      SELECT e.id FROM exams e
      JOIN exam_items ei ON ei.exam_id = e.id
      WHERE e.user_id = ? AND e.mode = 'mock_exam' AND e.status = 'in_progress' AND ei.question_id = ?
      LIMIT 1
    `)
    .get(user.id, questionId);
  return Boolean(activeMock);
}

/**
 * Permission-checked resolution of a question media binary file for HTTP streaming.
 * Enforces:
 * 1. Course & question ownership visibility (private question images strictly isolated!)
 * 2. Active formal mock exam anti-spoiler lock on `reference_answer` / `explanation` images!
 */
export function resolveQuestionMediaFileForUser(
  user: AuthUser,
  mediaId: string
): { absPath: string; mimeType: string; visibility: 'public' | 'private'; item: QuestionMediaItem } {
  const row = db.prepare('SELECT * FROM question_media WHERE id = ?').get(mediaId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new HttpError(404, '图片资源不存在', 'NOT_FOUND');

  const questionId = String(row.question_id);
  const qRow = assertQuestionVisible(questionId, user);
  assertCourseAccess(user, String(qRow.course_id));

  const role = String(row.role || 'stem') as QuestionMediaRole;
  // Formal mock exam anti-spoiler check: never leak reference_answer/explanation images during active mock exam!
  if ((role === 'reference_answer' || role === 'explanation') && isQuestionAnswerMediaLockedForUser(user, questionId)) {
    throw new HttpError(403, '正式模拟考试交卷前禁止查看参考答案或解析图片', 'ANSWER_MEDIA_LOCKED_DURING_EXAM');
  }

  const absPath = resolveSafeMediaAbsolutePath(String(row.storage_path));
  if (!fs.existsSync(absPath)) {
    throw new HttpError(404, '图片文件在存储目录中不存在', 'MEDIA_FILE_MISSING');
  }

  const item = serializeQuestionMediaRow(row);
  return {
    absPath,
    mimeType: item.mimeType,
    visibility: item.visibility,
    item,
  };
}

export function resolveMaterialMediaFileForUser(
  user: AuthUser,
  mediaId: string
): { absPath: string; mimeType: string; visibility: 'public' | 'private'; item: MaterialMediaItem } {
  const row = db.prepare('SELECT * FROM material_media WHERE id = ?').get(mediaId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new HttpError(404, '资料图片不存在', 'NOT_FOUND');

  assertCourseAccess(user, String(row.course_id));
  const vis = String(row.visibility || 'public');
  const ownerId = row.owner_user_id ? String(row.owner_user_id) : null;
  if (vis === 'private' && ownerId && ownerId !== user.id && user.role !== 'admin') {
    throw new HttpError(403, '无权访问他人私人资料图片', 'FORBIDDEN');
  }

  const absPath = resolveSafeMediaAbsolutePath(String(row.storage_path));
  if (!fs.existsSync(absPath)) {
    throw new HttpError(404, '资料图片文件不存在', 'MEDIA_FILE_MISSING');
  }

  const item = serializeMaterialMediaRow(row);
  return {
    absPath,
    mimeType: item.mimeType,
    visibility: vis === 'private' ? 'private' : 'public',
    item,
  };
}

/**
 * Admin / owner management of question media (replace image, update order/caption/role, delete).
 */
export function replaceQuestionMediaBuffer(
  user: AuthUser,
  mediaId: string,
  buffer: Buffer,
  caption?: string
): QuestionMediaItem {
  const row = db.prepare('SELECT * FROM question_media WHERE id = ?').get(mediaId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new HttpError(404, '图片资源不存在', 'NOT_FOUND');
  assertQuestionManageable(String(row.question_id), user);

  const meta = inspectImageBuffer(buffer);
  const relDir = path.join('questions', String(row.question_id));
  const nextRelPath = path.join(relDir, `${uid()}${meta.ext}`);
  const nextAbs = resolveSafeMediaAbsolutePath(nextRelPath);
  fs.mkdirSync(path.dirname(nextAbs), { recursive: true });
  fs.writeFileSync(nextAbs, buffer);

  const oldAbs = resolveSafeMediaAbsolutePath(String(row.storage_path));
  db.prepare(`
    UPDATE question_media
    SET storage_path = ?, mime_type = ?, file_size = ?, width = ?, height = ?,
        caption = COALESCE(?, caption), alt_text = COALESCE(?, alt_text),
        uploaded_by_user_id = ?
    WHERE id = ?
  `).run(
    nextRelPath,
    meta.mimeType,
    buffer.length,
    meta.width,
    meta.height,
    caption !== undefined ? caption.trim().slice(0, 240) : null,
    caption !== undefined ? caption.trim().slice(0, 240) : null,
    user.id,
    mediaId
  );

  if (oldAbs !== nextAbs && fs.existsSync(oldAbs)) {
    try {
      fs.unlinkSync(oldAbs);
    } catch {
      // ignore cleanup error
    }
  }

  const updated = db.prepare('SELECT * FROM question_media WHERE id = ?').get(mediaId) as Record<string, unknown>;
  return serializeQuestionMediaRow(updated);
}

export function updateQuestionMediaMeta(
  user: AuthUser,
  mediaId: string,
  patch: {
    role?: QuestionMediaRole;
    optionKey?: string;
    subQuestionId?: string;
    sortOrder?: number;
    caption?: string;
    altText?: string;
    sourceMaterialId?: string | null;
    sourcePage?: number | null;
    bbox?: [number, number, number, number] | null;
  }
): QuestionMediaItem {
  const row = db.prepare('SELECT * FROM question_media WHERE id = ?').get(mediaId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new HttpError(404, '图片资源不存在', 'NOT_FOUND');
  assertQuestionManageable(String(row.question_id), user);

  if (patch.role !== undefined && !VALID_MEDIA_ROLES.has(patch.role)) {
    throw new HttpError(400, '无效的图片用途角色', 'VALIDATION_ERROR');
  }

  db.prepare(`
    UPDATE question_media
    SET role = COALESCE(?, role),
        option_key = COALESCE(?, option_key),
        sub_question_id = COALESCE(?, sub_question_id),
        sort_order = COALESCE(?, sort_order),
        caption = COALESCE(?, caption),
        alt_text = COALESCE(?, alt_text),
        source_material_id = CASE WHEN ? = 1 THEN ? ELSE source_material_id END,
        source_page = CASE WHEN ? = 1 THEN ? ELSE source_page END,
        bbox_json = CASE WHEN ? = 1 THEN ? ELSE bbox_json END
    WHERE id = ?
  `).run(
    patch.role ?? null,
    patch.optionKey !== undefined ? patch.optionKey.trim().toUpperCase() : null,
    patch.subQuestionId !== undefined ? patch.subQuestionId.trim() : null,
    typeof patch.sortOrder === 'number' && Number.isFinite(patch.sortOrder) ? Math.floor(patch.sortOrder) : null,
    patch.caption !== undefined ? patch.caption.trim().slice(0, 240) : null,
    patch.altText !== undefined ? patch.altText.trim().slice(0, 240) : null,
    patch.sourceMaterialId !== undefined ? 1 : 0,
    patch.sourceMaterialId ?? null,
    patch.sourcePage !== undefined ? 1 : 0,
    patch.sourcePage ?? null,
    patch.bbox !== undefined ? 1 : 0,
    patch.bbox ? JSON.stringify(patch.bbox) : null,
    mediaId
  );

  const updated = db.prepare('SELECT * FROM question_media WHERE id = ?').get(mediaId) as Record<string, unknown>;
  return serializeQuestionMediaRow(updated);
}

export function deleteQuestionMedia(user: AuthUser, mediaId: string): { ok: true; questionId: string } {
  const row = db.prepare('SELECT * FROM question_media WHERE id = ?').get(mediaId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new HttpError(404, '图片资源不存在', 'NOT_FOUND');
  const questionId = String(row.question_id);
  assertQuestionManageable(questionId, user);

  const abs = resolveSafeMediaAbsolutePath(String(row.storage_path));
  db.prepare('DELETE FROM question_media WHERE id = ?').run(mediaId);
  if (fs.existsSync(abs)) {
    try {
      fs.unlinkSync(abs);
    } catch {
      // ignore
    }
  }
  invalidatePastPaperAuditCacheByQuestion(questionId, row.course_id ? String(row.course_id) : undefined);
  return { ok: true, questionId };
}

/**
 * Load a question's persistent media as Base64 data URLs at AI-invocation time ONLY
 * (never stored inline in stem text!). Enforces strict role separation.
 */
export function loadQuestionMediaForAi(
  questionId: string,
  options?: {
    includeStem?: boolean;
    includeReferenceAnswer?: boolean;
    maxImages?: number;
  }
): Array<{
  mediaId: string;
  role: QuestionMediaRole;
  roleLabel: string;
  caption: string;
  mimeType: string;
  dataUrl: string;
}> {
  const includeStem = options?.includeStem !== false;
  const includeRef = Boolean(options?.includeReferenceAnswer);
  const maxImages = Math.max(1, Math.min(8, options?.maxImages ?? 4));

  const allowedRoles: QuestionMediaRole[] = [];
  if (includeStem) allowedRoles.push('stem', 'option', 'sub_question');
  if (includeRef) allowedRoles.push('reference_answer', 'explanation');
  if (allowedRoles.length === 0) return [];

  const placeholders = allowedRoles.map(() => '?').join(',');
  const rows = db
    .prepare(`
      SELECT * FROM question_media
      WHERE question_id = ? AND role IN (${placeholders})
      ORDER BY CASE role WHEN 'stem' THEN 0 WHEN 'option' THEN 1 WHEN 'sub_question' THEN 2 WHEN 'reference_answer' THEN 3 ELSE 4 END,
               sort_order ASC
      LIMIT ?
    `)
    .all(questionId, ...allowedRoles, maxImages) as Array<Record<string, unknown>>;

  const roleLabels: Record<QuestionMediaRole, string> = {
    stem: '题目原图',
    option: '选项图示',
    sub_question: '子问题图示',
    reference_answer: '参考答案图示',
    explanation: '解析图示',
  };

  const results: Array<{
    mediaId: string;
    role: QuestionMediaRole;
    roleLabel: string;
    caption: string;
    mimeType: string;
    dataUrl: string;
  }> = [];

  for (const r of rows) {
    try {
      const abs = resolveSafeMediaAbsolutePath(String(r.storage_path));
      if (!fs.existsSync(abs)) continue;
      const buf = fs.readFileSync(abs);
      if (buf.length > MAX_MEDIA_BYTES) continue;
      const mimeType = String(r.mime_type || 'image/png');
      const role = String(r.role) as QuestionMediaRole;
      results.push({
        mediaId: String(r.id),
        role,
        roleLabel:
          role === 'option' && r.option_key ? `选项 ${String(r.option_key)} 图示` : roleLabels[role] || '题目图示',
        caption: String(r.caption || ''),
        mimeType,
        dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
      });
    } catch {
      // skip unreadable file
    }
  }
  return results;
}

// ===== MISSING-IMAGE DETECTION, CLASSIFICATION & MATERIAL RECOVERY =====

const STRONG_VISUAL_DEP_RE =
  /(如图所示|如下图|见下图|见上图|见图\s*\d|如图\s*\d|根据下图|根据上图|根据图示|图中所示|图示如下|下图所示|上图所示|由图可知|看图|读图|图\s*\d+[-–.]\d+|如下左表所示|如上右表所示|如图\s*\d+\s*左表|如图\s*\d+\s*右表)/;

const DOMAIN_DIAGRAM_RE =
  /(网络拓扑图?|拓扑结构|电路图|流程图|UML\s*图|用例图|类图|时序图|顺序图|状态图|状态转换图|活动图|坐标图|函数图|树形图|二叉树|哈夫曼树|路由表|波形图|逻辑图|真值表|状态机)/i;

// Questions asking the student to DRAW a diagram from a pure-text business scenario do not require an input image
const DRAW_FROM_TEXT_RE = /(?:请)?(?:画出|绘制|构建|设计并画出).{0,18}(?:用例图|类图|状态图|活动图|顺序图|时序图|流程图|树形图|二叉树|哈夫曼树|拓扑图)/;

export interface MissingImageAssessment {
  status: 'has_media' | 'text_complete' | 'needs_image' | 'review_recommended';
  needsImage: boolean;
  matchedCues: string[];
  reason: string;
}

function hasTextCompleteTableOrData(stem: string): boolean {
  // Markdown pipe table (at least 2 rows)
  if (/\|[^\n]+\|\n\s*\|[-:\s|]+\|/.test(stem)) return true;
  // Explicit multi-line routing table rows like "RIP 192.168.0.0/24 ..." or "C 192.168.0.0/24 is directly connected" or "N1 7 A\nN2 2 B"
  const routeLines = stem.match(/(?:^|\n)\s*(?:[CRSOD\*]|RIP|OSPF|N\d+)\s+(?:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|\d+\s+[A-Z])/g);
  if (routeLines && routeLines.length >= 3) return true;
  return false;
}

/**
 * Distinguish truly image-dependent questions from text-complete questions and already-illustrated questions.
 */
export function assessQuestionImageDependency(input: {
  stem: string;
  options?: string[];
  referenceDiagramCode?: string;
  mediaCount?: number;
  existingImageReviewStatus?: string;
}): MissingImageAssessment {
  const stem = String(input.stem || '');
  const refDiagram = String(input.referenceDiagramCode || '').trim();
  const hasInlineImg = /!\[[^\]]*\]\(\/api\/media\/[^)]+\)|<img\s/i.test(stem);
  const hasMermaid = /```mermaid/i.test(stem) || Boolean(refDiagram);

  if ((input.mediaCount || 0) > 0 || hasInlineImg || hasMermaid) {
    return {
      status: 'has_media',
      needsImage: false,
      matchedCues: [],
      reason: '已关联题目图示或可视化图表',
    };
  }

  if (input.existingImageReviewStatus === 'text_complete') {
    return {
      status: 'text_complete',
      needsImage: false,
      matchedCues: [],
      reason: '已人工确认文字表述完整，无需额外配图',
    };
  }

  const strongMatches = stem.match(new RegExp(STRONG_VISUAL_DEP_RE.source, 'g')) || [];
  const domainMatches = stem.match(new RegExp(DOMAIN_DIAGRAM_RE.source, 'gi')) || [];
  const matchedCues = Array.from(new Set([...strongMatches, ...domainMatches])).slice(0, 6);

  if (strongMatches.length > 0) {
    // Special case: routing table already written in full text AND no topology/CWND curve/network diagram missing
    const mentionsTopologyOrGraph = /(拓扑|网络结构|以太网|交换机|拥塞窗口|CWND|电路|坐标|波形|树形|UML|时序|状态转换)/.test(stem);
    if (!mentionsTopologyOrGraph && hasTextCompleteTableOrData(stem)) {
      return {
        status: 'text_complete',
        needsImage: false,
        matchedCues,
        reason: '题干虽含「下图/下表」字样，但关键表格数据已完整包含在文字中',
      };
    }
    return {
      status: 'needs_image',
      needsImage: true,
      matchedCues,
      reason: `题干明确依赖原图（${strongMatches.slice(0, 3).join('、')}），但缺少关联图片`,
    };
  }

  if (domainMatches.length > 0) {
    if (DRAW_FROM_TEXT_RE.test(stem) || hasTextCompleteTableOrData(stem)) {
      return {
        status: 'text_complete',
        needsImage: false,
        matchedCues,
        reason: '按文字条件作图或文字数据完整，无需原图输入',
      };
    }
    return {
      status: 'review_recommended',
      needsImage: false,
      matchedCues,
      reason: `题干涉及图示概念（${domainMatches.slice(0, 3).join('、')}），建议按需核查是否需补充配图`,
    };
  }

  return {
    status: 'text_complete',
    needsImage: false,
    matchedCues: [],
    reason: '',
  };
}

export interface MissingImageAuditItem {
  questionId: string;
  courseId: string;
  courseName: string;
  type: string;
  source: string;
  visibility: string;
  stemPreview: string;
  status: MissingImageAssessment['status'];
  needsImage: boolean;
  currentNeedsImageFlag: boolean;
  imageReviewStatus: ImageReviewStatus;
  matchedCues: string[];
  reason: string;
  mediaCount: number;
  recoverableMaterialMedia: Array<{
    materialMediaId: string;
    materialId: string;
    pageNumber: number | null;
    caption: string;
    score: number;
    url: string;
  }>;
  attemptCount: number;
  examItemCount: number;
}

export interface MissingImageScanReport {
  scannedAt: string;
  totalQuestionsScanned: number;
  hasMediaCount: number;
  needsImageCount: number;
  textCompleteWithDiagramTermsCount: number;
  reviewRecommendedCount: number;
  autoRecoverableCount: number;
  manualUploadNeededCount: number;
  items: MissingImageAuditItem[];
}

function findRecoverableMaterialMedia(
  courseId: string,
  stem: string,
  sourceMaterialId: string | null,
  sourcePage: number | null
): MissingImageAuditItem['recoverableMaterialMedia'] {
  const candidates = db
    .prepare(`
      SELECT id, material_id, page_number, caption, context_text
      FROM material_media
      WHERE course_id = ?
      ORDER BY CASE WHEN material_id = ? THEN 0 ELSE 1 END, COALESCE(page_number, 0) ASC
      LIMIT 120
    `)
    .all(courseId, sourceMaterialId || '') as Array<{
    id: string;
    material_id: string;
    page_number: number | null;
    caption: string;
    context_text: string;
  }>;

  if (candidates.length === 0) return [];

  const figMatch = stem.match(/图\s*(\d+(?:[-–.]\d+)?)/);
  const figToken = figMatch ? `图${figMatch[1]}` : '';
  const stemKeywords = Array.from(
    new Set(
      stem
        .replace(/[^\u4e00-\u9fffA-Za-z0-9.\/]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3)
    )
  ).slice(0, 25);

  const scored: MissingImageAuditItem['recoverableMaterialMedia'] = [];
  for (const c of candidates) {
    let score = 0;
    const hay = `${c.caption} ${c.context_text}`;
    if (sourceMaterialId && c.material_id === sourceMaterialId) score += 25;
    if (sourcePage && c.page_number === sourcePage) score += 35;
    if (figToken && hay.replace(/\s+/g, '').includes(figToken)) score += 30;
    let kwHits = 0;
    for (const kw of stemKeywords) {
      if (hay.includes(kw)) kwHits += 1;
    }
    score += Math.min(40, kwHits * 8);
    if (score >= 45) {
      scored.push({
        materialMediaId: c.id,
        materialId: c.material_id,
        pageNumber: c.page_number,
        caption: c.caption,
        score,
        url: `/api/media/materials/${c.id}`,
      });
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 3);
}

/**
 * Full-bank or per-course read-only audit of missing-image questions & real-material recovery candidates.
 */
export function scanMissingImageQuestions(options?: { courseId?: string }): MissingImageScanReport {
  const cond = options?.courseId ? 'WHERE q.course_id = ?' : '';
  const params = options?.courseId ? [options.courseId] : [];

  const rows = db
    .prepare(`
      SELECT q.id, q.course_id, COALESCE(c.name, '未知课程') AS course_name,
             q.type, q.source, COALESCE(q.visibility, 'public') AS visibility,
             q.stem, q.reference_diagram_code, COALESCE(q.needs_image, 0) AS needs_image,
             COALESCE(q.image_review_status, 'none') AS image_review_status,
             q.source_material_id, q.source_page,
             (SELECT COUNT(*) FROM question_media qm WHERE qm.question_id = q.id AND qm.role IN ('stem','option','sub_question')) AS media_cnt,
             (SELECT COUNT(*) FROM question_attempts qa WHERE qa.question_id = q.id) AS att_cnt,
             (SELECT COUNT(*) FROM exam_items ei WHERE ei.question_id = q.id) AS ei_cnt
      FROM questions q
      LEFT JOIN courses c ON q.course_id = c.id
      ${cond}
      ORDER BY q.course_id ASC, q.created_at DESC
    `)
    .all(...params) as Array<Record<string, unknown>>;

  let hasMediaCount = 0;
  let needsImageCount = 0;
  let textCompleteWithDiagramTermsCount = 0;
  let reviewRecommendedCount = 0;
  let autoRecoverableCount = 0;
  let manualUploadNeededCount = 0;

  const items: MissingImageAuditItem[] = [];

  for (const r of rows) {
    const mediaCnt = Number(r.media_cnt || 0);
    const currentFlag = Number(r.needs_image || 0) === 1;
    const reviewStatus = String(r.image_review_status || 'none') as ImageReviewStatus;
    const stem = String(r.stem || '');
    const assessment = assessQuestionImageDependency({
      stem,
      referenceDiagramCode: String(r.reference_diagram_code || ''),
      mediaCount: mediaCnt,
      existingImageReviewStatus: reviewStatus,
    });

    if (assessment.status === 'has_media') {
      hasMediaCount += 1;
      continue;
    }

    if (assessment.status === 'text_complete') {
      if (assessment.matchedCues.length > 0) textCompleteWithDiagramTermsCount += 1;
      if (!currentFlag) continue;
    }

    if (assessment.status === 'review_recommended') {
      reviewRecommendedCount += 1;
      if (!currentFlag) continue;
    }

    const effectiveNeedsImage = assessment.needsImage || currentFlag;
    if (effectiveNeedsImage) {
      needsImageCount += 1;
      const recoverable = findRecoverableMaterialMedia(
        String(r.course_id),
        stem,
        r.source_material_id ? String(r.source_material_id) : null,
        r.source_page !== null && r.source_page !== undefined ? Number(r.source_page) : null
      );
      if (recoverable.length > 0) autoRecoverableCount += 1;
      else manualUploadNeededCount += 1;

      items.push({
        questionId: String(r.id),
        courseId: String(r.course_id),
        courseName: String(r.course_name),
        type: String(r.type),
        source: String(r.source || ''),
        visibility: String(r.visibility || 'public'),
        stemPreview: stem.slice(0, 140),
        status: assessment.status,
        needsImage: true,
        currentNeedsImageFlag: currentFlag,
        imageReviewStatus: reviewStatus,
        matchedCues: assessment.matchedCues,
        reason: assessment.reason || '已标记缺失必要图片',
        mediaCount: mediaCnt,
        recoverableMaterialMedia: recoverable,
        attemptCount: Number(r.att_cnt || 0),
        examItemCount: Number(r.ei_cnt || 0),
      });
    }
  }

  return {
    scannedAt: nowIso(),
    totalQuestionsScanned: rows.length,
    hasMediaCount,
    needsImageCount,
    textCompleteWithDiagramTermsCount,
    reviewRecommendedCount,
    autoRecoverableCount,
    manualUploadNeededCount,
    items,
  };
}

/**
 * Admin action: apply missing-image governance (mark needs_image=1 on unillustrated figure-dependent questions,
 * and optionally auto-attach verified matches from real material_media — NEVER fabricates images!).
 */
export function applyMissingImageGovernanceByAdmin(
  admin: AuthUser,
  options?: { courseId?: string; autoRecoverFromMaterials?: boolean; dryRun?: boolean }
) {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅超级管理员可执行历史缺图治理', 'FORBIDDEN');
  }
  const report = scanMissingImageQuestions({ courseId: options?.courseId });
  const dryRun = Boolean(options?.dryRun);
  const autoRecover = Boolean(options?.autoRecoverFromMaterials);

  const toRecover = autoRecover ? report.items.filter((i) => i.recoverableMaterialMedia.length > 0) : [];
  const toMarkNeedsImage = report.items.filter((i) => !toRecover.some((r) => r.questionId === i.questionId));

  if (dryRun) {
    return {
      dryRun: true,
      backupDbPath: null,
      markedNeedsImageCount: toMarkNeedsImage.length,
      autoRecoveredCount: toRecover.length,
      report,
    };
  }

  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDbPath = path.join(BACKUPS_DIR, `missing_image_governance_${ts}.db`);
  db.exec(`VACUUM INTO '${backupDbPath.replace(/'/g, "''")}'`);

  let autoRecoveredCount = 0;
  let markedNeedsImageCount = 0;

  for (const rec of toRecover) {
    const best = rec.recoverableMaterialMedia[0];
    if (!best) continue;
    attachMaterialMediaToQuestion({
      materialMediaId: best.materialMediaId,
      questionId: rec.questionId,
      role: 'stem',
      caption: best.caption,
      extractionMethod: 'recovered',
      uploadedByUserId: admin.id,
    });
    db.prepare(`UPDATE questions SET needs_image = 0, missing_image_reason = '', image_review_status = 'recovered' WHERE id = ?`).run(
      rec.questionId
    );
    autoRecoveredCount += 1;
  }

  runInTransaction(() => {
    const upd = db.prepare(`
      UPDATE questions
      SET needs_image = 1, missing_image_reason = ?, image_review_status = 'needs_image'
      WHERE id = ?
    `);
    for (const item of toMarkNeedsImage) {
      upd.run(item.reason, item.questionId);
      markedNeedsImageCount += 1;
    }
  });

  logSecurityAudit({
    eventType: 'question_missing_image_governance',
    actorUserId: admin.id,
    actorUsername: admin.username,
    status: 'success',
    detail: {
      courseId: options?.courseId || 'global',
      markedNeedsImageCount,
      autoRecoveredCount,
      backupDbPath,
    },
  });

  return {
    dryRun: false,
    backupDbPath,
    markedNeedsImageCount,
    autoRecoveredCount,
  };
}

/**
 * Admin manually confirms a question's image review state
 * (needs_image | wrong_image | cropped_incomplete | verified | text_complete).
 */
export function resolveQuestionMissingImageStatusByAdmin(
  admin: AuthUser,
  questionId: string,
  payload: {
    status: 'text_complete' | 'verified' | 'needs_image' | 'wrong_image' | 'cropped_incomplete';
    reason?: string;
  }
) {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅超级管理员可确认题目缺图状态', 'FORBIDDEN');
  }
  const q = db.prepare('SELECT id FROM questions WHERE id = ?').get(questionId);
  if (!q) throw new HttpError(404, '题目不存在', 'NOT_FOUND');

  if (payload.status === 'needs_image' || payload.status === 'wrong_image') {
    const defaultReason = payload.status === 'wrong_image' ? '管理员标记配图错误待替换' : '管理员标记缺少必要图示';
    db.prepare(`UPDATE questions SET needs_image = 1, missing_image_reason = ?, image_review_status = ? WHERE id = ?`).run(
      (payload.reason || defaultReason).trim(),
      payload.status,
      questionId
    );
  } else if (payload.status === 'cropped_incomplete') {
    db.prepare(`UPDATE questions SET needs_image = 0, missing_image_reason = ?, image_review_status = 'cropped_incomplete' WHERE id = ?`).run(
      (payload.reason || '管理员标记图片裁切不完整待精修').trim(),
      questionId
    );
  } else {
    if (payload.status === 'verified') {
      const cnt = (
        db
          .prepare("SELECT COUNT(*) AS c FROM question_media WHERE question_id = ?")
          .get(questionId) as { c: number }
      ).c;
      if (cnt === 0) {
        throw new HttpError(400, '尚未上传任何题目图片，请先上传图片或选择「确认文字完整无需配图」', 'NO_MEDIA_ATTACHED');
      }
    }
    db.prepare(`UPDATE questions SET needs_image = 0, missing_image_reason = '', image_review_status = ? WHERE id = ?`).run(
      payload.status,
      questionId
    );
  }

  return {
    ok: true,
    questionId,
    needsImage: payload.status === 'needs_image' || payload.status === 'wrong_image',
    imageReviewStatus: payload.status,
  };
}
