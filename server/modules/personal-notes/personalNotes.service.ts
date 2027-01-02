import type {
  AuthUser,
  HandwritingDocument,
  HandwritingPage,
  PersonalNoteBlock,
  PersonalNoteDetail,
  PersonalNoteKind,
  PersonalNotesListResponse,
  PersonalNoteSummary,
  PersonalNoteTargetType,
  TransferToNotePayload,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid, withDbRetry } from '../../db.ts';
import { assertCourseAccess } from '../../services/coursePermissions.ts';
import { HttpError } from '../../services/permissions.ts';
import { resolveCanonicalBookmarkTarget, upsertBookmarkForUser } from '../bookmarks/index.ts';

const MAX_NOTE_DOC_BYTES = 5 * 1024 * 1024; // 5 MB safety limit per note
const MAX_NOTE_PAGES = 60;
const DATA_IMAGE_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/;

function isPageHasContent(page: HandwritingPage | null | undefined): boolean {
  if (!page) return false;
  const strokes = Array.isArray(page.strokes)
    ? page.strokes.filter((s) => s && s.tool !== 'eraser_pixel' && Array.isArray(s.points) && s.points.length > 0)
    : [];
  const shapes = Array.isArray(page.shapes) ? page.shapes : [];
  const texts = Array.isArray(page.texts) ? page.texts : [];
  return strokes.length > 0 || shapes.length > 0 || texts.length > 0;
}

function extractPlainTextFromBlocks(blocks: PersonalNoteBlock[], fallback = ''): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === 'heading' && b.text?.trim()) parts.push(b.text.trim());
    else if (b.type === 'text' && b.markdown?.trim()) parts.push(b.markdown.trim());
    else if (b.type === 'formula' && b.latex?.trim()) parts.push(`$$${b.latex.trim()}$$`);
    else if (b.type === 'code' && b.code?.trim()) parts.push(`\`\`\`${b.language || ''}\n${b.code}\n\`\`\``);
    else if (b.type === 'question_ref' && b.stemPreview?.trim()) parts.push(`> 题目引用：${b.stemPreview.trim()}`);
    else if (b.type === 'ai_quote' && b.markdown?.trim()) parts.push(b.markdown.trim());
    else if (b.type === 'image' && b.caption?.trim()) parts.push(b.caption.trim());
    else if (b.type === 'handwriting' && b.caption?.trim()) parts.push(b.caption.trim());
  }
  const joined = parts.join('\n\n').trim();
  return joined || fallback.trim();
}

function countNonBlankPages(hwDoc: HandwritingDocument | null | undefined): number {
  if (!hwDoc || !Array.isArray(hwDoc.pages)) return 0;
  return hwDoc.pages.filter((p) => isPageHasContent(p)).length;
}

function hasTextOrMediaBlocks(blocks: PersonalNoteBlock[], plainText: string): boolean {
  return (
    blocks.some(
      (b) =>
        (b.type === 'heading' && b.text.trim().length > 0) ||
        (b.type === 'text' && b.markdown.trim().length > 0) ||
        (b.type === 'formula' && b.latex.trim().length > 0) ||
        (b.type === 'code' && b.code.trim().length > 0) ||
        (b.type === 'image' && b.dataUrl.length > 0) ||
        (b.type === 'question_ref' && b.stemPreview.trim().length > 0) ||
        (b.type === 'ai_quote' && b.markdown.trim().length > 0)
    ) || plainText.trim().length > 0
  );
}

function computeNoteKind(blocks: PersonalNoteBlock[], hwDoc: HandwritingDocument | null, plainText: string): PersonalNoteKind {
  const hasInk = countNonBlankPages(hwDoc) > 0;
  const hasHwBlock = blocks.some((b) => b.type === 'handwriting');
  const hasHandwriting = hasInk || (hasHwBlock && Boolean(hwDoc?.pages?.length));
  const hasTextContent = hasTextOrMediaBlocks(blocks, plainText);

  if (hasHandwriting && hasTextContent) return 'hybrid';
  if (hasHandwriting) return 'handwriting';
  return 'text';
}

function sanitizeThumbnail(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s || s.length > 260_000) return null;
  return DATA_IMAGE_RE.test(s) ? s : null;
}

function sanitizeBlocks(raw: unknown): PersonalNoteBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: PersonalNoteBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id || `blk_${uid().slice(0, 8)}`);
    const type = String(rec.type || '');
    if (type === 'heading') {
      const level = rec.level === 1 || rec.level === 3 ? rec.level : 2;
      out.push({ id, type: 'heading', level, text: String(rec.text || '') });
    } else if (type === 'text') {
      out.push({ id, type: 'text', markdown: String(rec.markdown || '') });
    } else if (type === 'handwriting') {
      const pageId = String(rec.pageId || '');
      if (pageId) out.push({ id, type: 'handwriting', pageId, caption: rec.caption ? String(rec.caption) : undefined });
    } else if (type === 'image') {
      const dataUrl = String(rec.dataUrl || '').trim();
      if (DATA_IMAGE_RE.test(dataUrl)) {
        out.push({ id, type: 'image', dataUrl, caption: rec.caption ? String(rec.caption) : undefined });
      }
    } else if (type === 'formula') {
      out.push({ id, type: 'formula', latex: String(rec.latex || ''), caption: rec.caption ? String(rec.caption) : undefined });
    } else if (type === 'code') {
      out.push({ id, type: 'code', language: String(rec.language || 'cpp'), code: String(rec.code || '') });
    } else if (type === 'question_ref') {
      out.push({
        id,
        type: 'question_ref',
        questionId: String(rec.questionId || ''),
        courseId: String(rec.courseId || ''),
        stemPreview: String(rec.stemPreview || ''),
        answerPreview: rec.answerPreview ? String(rec.answerPreview) : undefined,
      });
    } else if (type === 'ai_quote') {
      out.push({
        id,
        type: 'ai_quote',
        sourceLabel: String(rec.sourceLabel || 'AI 助教'),
        markdown: String(rec.markdown || ''),
      });
    }
  }
  return out.slice(0, 200);
}

function makeDefaultNoteHandwritingDoc(params: {
  noteId: string;
  courseId: string | null;
  questionId?: string | null;
  template?: HandwritingPage['template'];
  orientation?: HandwritingPage['orientation'];
}): HandwritingDocument {
  const orientation = params.orientation || 'portrait';
  const now = nowIso();
  const pageId = `pg_${uid().slice(0, 10)}`;
  return {
    scopeKey: `note:${params.noteId}`,
    courseId: params.courseId || '',
    questionId: params.questionId ?? null,
    examId: null,
    examItemId: null,
    sheetKind: 'note',
    version: 1,
    activePageId: pageId,
    updatedAt: now,
    pages: [
      {
        id: pageId,
        order: 0,
        label: '第 1 页',
        template: params.template || 'grid',
        orientation,
        width: orientation === 'landscape' ? 1414 : 1000,
        height: orientation === 'landscape' ? 1000 : 1414,
        strokes: [],
        shapes: [],
        texts: [],
        updatedAt: now,
      },
    ],
  };
}

function deepClonePageWithFreshIds(page: HandwritingPage, order: number, label?: string): HandwritingPage {
  const now = nowIso();
  return {
    ...page,
    id: `pg_${uid().slice(0, 10)}`,
    order,
    label: label || page.label || `第 ${order + 1} 页`,
    strokes: (page.strokes || []).map((s) => ({
      ...s,
      id: `st_${uid().slice(0, 10)}`,
      points: (s.points || []).map((pt) => [pt[0], pt[1], pt[2]] as [number, number, number]),
      bbox: s.bbox ? ([...s.bbox] as [number, number, number, number]) : [0, 0, 1, 1],
    })),
    shapes: (page.shapes || []).map((sh) => ({
      ...sh,
      id: `sh_${uid().slice(0, 10)}`,
      points: sh.points ? sh.points.map((pt) => [pt[0], pt[1]] as [number, number]) : undefined,
      subLabels: sh.subLabels ? [...sh.subLabels] : undefined,
    })),
    texts: (page.texts || []).map((t) => ({
      ...t,
      id: `tx_${uid().slice(0, 10)}`,
    })),
    updatedAt: now,
  };
}

function resolveTargetMetadata(targetType: PersonalNoteTargetType, targetId: string | null): {
  defaultTitle: string;
  courseId: string | null;
  chapterId: string | null;
  kpIds: string[];
} {
  if (!targetId || targetType === 'standalone') {
    return { defaultTitle: '未命名笔记', courseId: null, chapterId: null, kpIds: [] };
  }
  if (targetType === 'question') {
    const q = db
      .prepare('SELECT id, course_id, chapter_id, stem FROM questions WHERE id = ?')
      .get(targetId) as { id: string; course_id: string; chapter_id: string | null; stem: string } | undefined;
    const kpRows = db
      .prepare("SELECT kp_id FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed'")
      .all(targetId) as Array<{ kp_id: string }>;
    const stem = String(q?.stem || '').replace(/\s+/g, ' ').trim();
    return {
      defaultTitle: stem ? stem.slice(0, 48) + (stem.length > 48 ? '…' : '') : `题目笔记 ${targetId.slice(0, 6)}`,
      courseId: q?.course_id || null,
      chapterId: q?.chapter_id || null,
      kpIds: kpRows.map((r) => r.kp_id),
    };
  }
  if (targetType === 'chapter') {
    const ch = db
      .prepare('SELECT id, course_id, title FROM chapters WHERE id = ?')
      .get(targetId) as { id: string; course_id: string; title: string } | undefined;
    return {
      defaultTitle: ch?.title || `章节笔记 ${targetId.slice(0, 6)}`,
      courseId: ch?.course_id || null,
      chapterId: ch?.id || targetId,
      kpIds: [],
    };
  }
  if (targetType === 'kp') {
    const kp = db
      .prepare('SELECT id, course_id, chapter_id, name FROM knowledge_points WHERE id = ?')
      .get(targetId) as { id: string; course_id: string; chapter_id: string | null; name: string } | undefined;
    return {
      defaultTitle: kp?.name || `考点笔记 ${targetId.slice(0, 6)}`,
      courseId: kp?.course_id || null,
      chapterId: kp?.chapter_id || null,
      kpIds: [targetId],
    };
  }
  return { defaultTitle: '个人笔记', courseId: null, chapterId: null, kpIds: [] };
}

function hydrateNoteRow(row: Record<string, unknown>, includeFullDoc: boolean): PersonalNoteDetail {
  const courseId = row.course_id ? String(row.course_id) : null;
  const chapterId = row.chapter_id ? String(row.chapter_id) : null;
  const kpIds = safeJsonParse<string[]>(String(row.kp_ids_json || '[]'), []);
  const contentBlocks = safeJsonParse<PersonalNoteBlock[]>(String(row.content_blocks_json || '[]'), []);
  const plainText = String(row.plain_text || '');
  const parsedHwForCount = row.handwriting_doc_json
    ? safeJsonParse<HandwritingDocument | null>(String(row.handwriting_doc_json), null)
    : null;
  const handwritingDoc = includeFullDoc ? parsedHwForCount : null;
  const nonBlankPageCount = countNonBlankPages(parsedHwForCount);
  const hasMeaningfulContent = nonBlankPageCount > 0 || hasTextOrMediaBlocks(contentBlocks, plainText);
  const effectiveKind = String(row.note_kind || 'text') as PersonalNoteKind;

  let courseName = '未分类';
  if (courseId) {
    const cRow = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name?: string } | undefined;
    if (cRow?.name) courseName = cRow.name;
  }

  let chapterTitle = '';
  if (chapterId) {
    const chRow = db.prepare('SELECT title FROM chapters WHERE id = ?').get(chapterId) as { title?: string } | undefined;
    if (chRow?.title) chapterTitle = chRow.title;
  }

  const kpNames: string[] = [];
  if (kpIds.length > 0) {
    const kpRows = db
      .prepare(`SELECT id, name FROM knowledge_points WHERE id IN (${kpIds.map(() => '?').join(',')})`)
      .all(...kpIds) as Array<{ id: string; name: string }>;
    const map = new Map(kpRows.map((k) => [k.id, k.name]));
    for (const id of kpIds) {
      if (map.has(id)) kpNames.push(map.get(id)!);
    }
  }

  return {
    id: String(row.id),
    userId: String(row.user_id),
    courseId,
    courseName,
    title: String(row.title || '未命名笔记'),
    targetType: String(row.target_type) as PersonalNoteTargetType,
    targetId: row.target_id ? String(row.target_id) : null,
    chapterId,
    chapterTitle,
    kpIds,
    kpNames,
    noteKind: effectiveKind,
    plainTextPreview: plainText.replace(/\s+/g, ' ').trim().slice(0, 140),
    plainText,
    thumbnailDataUrl: row.thumbnail_data_url ? String(row.thumbnail_data_url) : null,
    pageCount: Number(row.page_count || 0),
    nonBlankPageCount,
    hasMeaningfulContent,
    lastPageIndex: Number(row.last_page_index || 0),
    isStarred: Boolean(row.is_starred),
    isExamFocus: Boolean(row.is_exam_focus),
    revision: Number(row.revision || 1),
    contentBlocks,
    handwritingDoc,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Syncs text summary and starred state back to legacy `user_notes_bookmarks` for question/chapter/kp targets
 * so existing DrillView / MyNotes / Global AI Teacher consumers stay 100% consistent!
 */
function syncBackToLegacyBookmark(
  userId: string,
  targetType: PersonalNoteTargetType,
  targetId: string | null,
  courseId: string | null,
  plainText: string,
  isStarred: boolean
): void {
  if (targetType === 'standalone' || !targetId) return;
  try {
    upsertBookmarkForUser(userId, {
      courseId: courseId || undefined,
      targetType,
      targetId,
      isBookmarked: isStarred,
      noteMarkdown: plainText,
      mode: 'replace',
      confirmClear: true,
      skipPersonalNoteSync: true,
    });
  } catch {
    // Non-fatal if target course/question was archived or deleted; personal note still remains intact!
  }
}

export function getPersonalNoteByIdForUser(user: AuthUser, noteId: string): PersonalNoteDetail {
  const cleanId = String(noteId || '').trim();
  if (!cleanId) throw new HttpError(400, '缺少笔记 ID', 'BAD_REQUEST');

  // Support opening a projected legacy bookmark ID (`legacy:<targetType>:<targetId>`) seamlessly!
  if (cleanId.startsWith('legacy:')) {
    const [, tType, ...rest] = cleanId.split(':');
    const tId = rest.join(':');
    if ((tType === 'question' || tType === 'chapter' || tType === 'kp') && tId) {
      return getOrCreateTargetNoteForUser(user, { targetType: tType, targetId: tId });
    }
  }

  const row = db
    .prepare('SELECT * FROM personal_notes WHERE id = ?')
    .get(cleanId) as Record<string, unknown> | undefined;

  if (!row) {
    throw new HttpError(404, '个人笔记不存在', 'NOT_FOUND');
  }
  if (String(row.user_id) !== user.id) {
    throw new HttpError(403, '无权访问其他用户的个人笔记', 'FORBIDDEN');
  }
  return hydrateNoteRow(row, true);
}

export function findRelatedNotesForTarget(
  userId: string,
  targetType: 'question' | 'chapter' | 'kp',
  targetId: string,
  excludeNoteId?: string | null
): PersonalNoteSummary[] {
  if (targetType !== 'question') return [];
  const rows = db
    .prepare(
      `SELECT id, user_id, course_id, title, target_type, target_id, chapter_id, kp_ids_json,
              note_kind, content_blocks_json, plain_text, handwriting_doc_json, thumbnail_data_url,
              page_count, last_page_index, is_starred, is_exam_focus, revision, created_at, updated_at
       FROM personal_notes
       WHERE user_id = ? AND target_type = 'standalone'
         AND (content_blocks_json LIKE ? OR handwriting_doc_json LIKE ?)
       ORDER BY updated_at DESC
       LIMIT 10`
    )
    .all(userId, `%${targetId}%`, `%${targetId}%`) as Array<Record<string, unknown>>;

  const related: PersonalNoteSummary[] = [];
  for (const r of rows) {
    if (excludeNoteId && String(r.id) === excludeNoteId) continue;
    const det = hydrateNoteRow(r, false);
    if (!det.hasMeaningfulContent) continue;
    const { contentBlocks: _cb, handwritingDoc: _hw, plainText: _pt, ...summary } = det;
    related.push(summary);
  }
  return related;
}

/**
 * Read-only lookup for a target note (NEVER inserts an empty row when no note exists!).
 * If a legacy `user_notes_bookmarks` row with non-empty markdown exists, returns a virtual PersonalNoteDetail
 * (`id: legacy:<targetType>:<targetId>`) so the sidebar can render it cleanly without mutating the DB.
 */
export function lookupTargetNoteForUser(
  user: AuthUser,
  params: {
    targetType: 'question' | 'chapter' | 'kp';
    targetId: string;
    courseId?: string | null;
    title?: string;
  }
): { note: PersonalNoteDetail | null; relatedNotes: PersonalNoteSummary[] } {
  const resolved = resolveCanonicalBookmarkTarget(
    user.id,
    params.targetType,
    params.targetId,
    params.courseId || undefined
  );
  const existing = db
    .prepare('SELECT * FROM personal_notes WHERE user_id = ? AND target_type = ? AND target_id = ?')
    .get(user.id, resolved.targetType, resolved.targetId) as Record<string, unknown> | undefined;

  if (existing) {
    const detail = hydrateNoteRow(existing, true);
    const legacy = db
      .prepare('SELECT is_bookmarked, note_markdown, updated_at FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?')
      .get(user.id, resolved.targetType, resolved.targetId) as
      | { is_bookmarked: number; note_markdown: string; updated_at: string }
      | undefined;
    if (
      legacy &&
      legacy.note_markdown?.trim() &&
      legacy.updated_at > detail.updatedAt &&
      !detail.plainText.includes(legacy.note_markdown.trim())
    ) {
      const merged = getOrCreateTargetNoteForUser(user, params);
      return {
        note: merged,
        relatedNotes: findRelatedNotesForTarget(user.id, resolved.targetType, resolved.targetId, merged.id),
      };
    }
    return {
      note: detail,
      relatedNotes: findRelatedNotesForTarget(user.id, resolved.targetType, resolved.targetId, detail.id),
    };
  }

  const legacy = db
    .prepare('SELECT is_bookmarked, note_markdown, updated_at FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?')
    .get(user.id, resolved.targetType, resolved.targetId) as
    | { is_bookmarked: number; note_markdown: string; updated_at: string }
    | undefined;

  const relatedNotes = findRelatedNotesForTarget(user.id, resolved.targetType, resolved.targetId, null);
  const legacyText = String(legacy?.note_markdown || '').trim();
  if (!legacyText) {
    return { note: null, relatedNotes };
  }

  const meta = resolveTargetMetadata(resolved.targetType, resolved.targetId);
  let courseName = '未分类';
  const effCourseId = resolved.courseId || meta.courseId;
  if (effCourseId) {
    const cRow = db.prepare('SELECT name FROM courses WHERE id = ?').get(effCourseId) as { name?: string } | undefined;
    if (cRow?.name) courseName = cRow.name;
  }
  let chapterTitle = '';
  if (meta.chapterId) {
    const chRow = db.prepare('SELECT title FROM chapters WHERE id = ?').get(meta.chapterId) as { title?: string } | undefined;
    if (chRow?.title) chapterTitle = chRow.title;
  }
  const virtualNote: PersonalNoteDetail = {
    id: `legacy:${resolved.targetType}:${resolved.targetId}`,
    userId: user.id,
    courseId: effCourseId,
    courseName,
    title: (params.title || '').trim() || meta.defaultTitle,
    targetType: resolved.targetType,
    targetId: resolved.targetId,
    chapterId: meta.chapterId,
    chapterTitle,
    kpIds: meta.kpIds,
    kpNames: [],
    noteKind: 'text',
    plainTextPreview: legacyText.replace(/\s+/g, ' ').trim().slice(0, 140),
    plainText: legacyText,
    thumbnailDataUrl: null,
    pageCount: 0,
    nonBlankPageCount: 0,
    hasMeaningfulContent: true,
    lastPageIndex: 0,
    isStarred: Boolean(legacy?.is_bookmarked),
    isExamFocus: false,
    revision: 1,
    isLegacyBookmark: true,
    contentBlocks: [{ id: `blk_legacy_${resolved.targetId.slice(0, 8)}`, type: 'text', markdown: legacyText }],
    handwritingDoc: null,
    createdAt: String(legacy?.updated_at || nowIso()),
    updatedAt: String(legacy?.updated_at || nowIso()),
  };
  return { note: virtualNote, relatedNotes };
}

/**
 * Fetches or lazily materializes a personal note for a canonical target (`question`, `chapter`, or `kp`),
 * automatically importing any historical text/bookmark from `user_notes_bookmarks` so ZERO legacy data is ever lost!
 */
export function getOrCreateTargetNoteForUser(
  user: AuthUser,
  params: {
    targetType: 'question' | 'chapter' | 'kp';
    targetId: string;
    courseId?: string | null;
    title?: string;
    ensureHandwritingPage?: boolean;
  }
): PersonalNoteDetail {
  const resolved = resolveCanonicalBookmarkTarget(
    user.id,
    params.targetType,
    params.targetId,
    params.courseId || undefined
  );
  const existing = db
    .prepare('SELECT * FROM personal_notes WHERE user_id = ? AND target_type = ? AND target_id = ?')
    .get(user.id, resolved.targetType, resolved.targetId) as Record<string, unknown> | undefined;

  if (existing) {
    // Also merge any fresher text written via legacy bookmark endpoint (e.g., Global AI save_personal_note!)
    const legacy = db
      .prepare('SELECT is_bookmarked, note_markdown, updated_at FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?')
      .get(user.id, resolved.targetType, resolved.targetId) as
      | { is_bookmarked: number; note_markdown: string; updated_at: string }
      | undefined;
    const detail = hydrateNoteRow(existing, true);
    if (
      legacy &&
      legacy.note_markdown?.trim() &&
      legacy.updated_at > detail.updatedAt &&
      !detail.plainText.includes(legacy.note_markdown.trim())
    ) {
      const mergedBlocks: PersonalNoteBlock[] = [
        ...detail.contentBlocks,
        { id: `blk_${uid().slice(0, 8)}`, type: 'text', markdown: legacy.note_markdown.trim() },
      ];
      const nextPlain = extractPlainTextFromBlocks(mergedBlocks, legacy.note_markdown);
      const nextKind = computeNoteKind(mergedBlocks, detail.handwritingDoc, nextPlain);
      const now = nowIso();
      db.prepare(
        `UPDATE personal_notes
         SET content_blocks_json = ?, plain_text = ?, note_kind = ?, is_starred = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND user_id = ?`
      ).run(
        JSON.stringify(mergedBlocks),
        nextPlain,
        nextKind,
        legacy.is_bookmarked ? 1 : detail.isStarred ? 1 : 0,
        now,
        detail.id,
        user.id
      );
      return getPersonalNoteByIdForUser(user, detail.id);
    }
    return detail;
  }

  // Materialize from legacy user_notes_bookmarks (if any) or create clean new target note
  const legacy = db
    .prepare('SELECT is_bookmarked, note_markdown, updated_at FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?')
    .get(user.id, resolved.targetType, resolved.targetId) as
    | { is_bookmarked: number; note_markdown: string; updated_at: string }
    | undefined;

  const meta = resolveTargetMetadata(resolved.targetType, resolved.targetId);
  const noteId = uid();
  const now = nowIso();
  const legacyText = String(legacy?.note_markdown || '').trim();
  const blocks: PersonalNoteBlock[] = [];
  if (legacyText) {
    blocks.push({ id: `blk_${uid().slice(0, 8)}`, type: 'text', markdown: legacyText });
  }

  const hwDoc = params.ensureHandwritingPage
    ? makeDefaultNoteHandwritingDoc({
        noteId,
        courseId: resolved.courseId,
        questionId: resolved.targetType === 'question' ? resolved.targetId : null,
      })
    : null;

  if (hwDoc) {
    blocks.push({ id: `blk_${uid().slice(0, 8)}`, type: 'handwriting', pageId: hwDoc.pages[0].id });
  }

  const title = (params.title || '').trim() || meta.defaultTitle;
  const noteKind = computeNoteKind(blocks, hwDoc, legacyText);

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO personal_notes (
        id, user_id, course_id, title, target_type, target_id, chapter_id, kp_ids_json,
        note_kind, content_blocks_json, plain_text, handwriting_doc_json, thumbnail_data_url,
        page_count, last_page_index, is_starred, is_exam_focus, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, 0, 1, ?, ?)
    `).run(
      noteId,
      user.id,
      resolved.courseId || meta.courseId,
      title,
      resolved.targetType,
      resolved.targetId,
      meta.chapterId,
      JSON.stringify(meta.kpIds),
      noteKind,
      JSON.stringify(blocks),
      legacyText,
      hwDoc ? JSON.stringify(hwDoc) : null,
      hwDoc ? hwDoc.pages.length : 0,
      legacy?.is_bookmarked ? 1 : 0,
      now,
      legacy?.updated_at || now
    );
  });

  return getPersonalNoteByIdForUser(user, noteId);
}

export function createStandaloneNoteForUser(
  user: AuthUser,
  params: {
    title?: string;
    courseId?: string | null;
    chapterId?: string | null;
    kpIds?: string[];
    initialMode?: PersonalNoteKind;
    paperTemplate?: HandwritingPage['template'];
    orientation?: HandwritingPage['orientation'];
    initialMarkdown?: string;
    isStarred?: boolean;
    isExamFocus?: boolean;
  }
): PersonalNoteDetail {
  const courseId = params.courseId && params.courseId !== 'all' ? String(params.courseId).trim() : null;
  if (courseId) {
    assertCourseAccess(user, courseId);
  }

  const noteId = uid();
  const now = nowIso();
  const mode: PersonalNoteKind = params.initialMode || 'handwriting';
  const title = (params.title || '').trim() || (mode === 'handwriting' ? '新建手写笔记' : mode === 'hybrid' ? '新建混合笔记' : '新建文字笔记');
  const blocks: PersonalNoteBlock[] = [];
  let hwDoc: HandwritingDocument | null = null;

  const initMd = String(params.initialMarkdown || '').trim();
  if (mode === 'text' || mode === 'hybrid' || initMd) {
    blocks.push({ id: `blk_${uid().slice(0, 8)}`, type: 'text', markdown: initMd });
  }
  if (mode === 'handwriting' || mode === 'hybrid') {
    hwDoc = makeDefaultNoteHandwritingDoc({
      noteId,
      courseId,
      template: params.paperTemplate || 'grid',
      orientation: params.orientation || 'portrait',
    });
    blocks.push({ id: `blk_${uid().slice(0, 8)}`, type: 'handwriting', pageId: hwDoc.pages[0].id });
  }

  const plainText = extractPlainTextFromBlocks(blocks, initMd);
  const kpIds = Array.isArray(params.kpIds) ? params.kpIds.map(String).filter(Boolean) : [];

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO personal_notes (
        id, user_id, course_id, title, target_type, target_id, chapter_id, kp_ids_json,
        note_kind, content_blocks_json, plain_text, handwriting_doc_json, thumbnail_data_url,
        page_count, last_page_index, is_starred, is_exam_focus, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'standalone', NULL, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, 1, ?, ?)
    `).run(
      noteId,
      user.id,
      courseId,
      title,
      params.chapterId || null,
      JSON.stringify(kpIds),
      mode,
      JSON.stringify(blocks),
      plainText,
      hwDoc ? JSON.stringify(hwDoc) : null,
      hwDoc ? hwDoc.pages.length : 0,
      params.isStarred ? 1 : 0,
      params.isExamFocus ? 1 : 0,
      now,
      now
    );
  });

  return getPersonalNoteByIdForUser(user, noteId);
}

export function savePersonalNoteForUser(
  user: AuthUser,
  noteId: string,
  payload: {
    title?: string;
    courseId?: string | null;
    chapterId?: string | null;
    kpIds?: string[];
    contentBlocks?: PersonalNoteBlock[];
    handwritingDoc?: HandwritingDocument | null;
    thumbnailDataUrl?: string | null;
    lastPageIndex?: number;
    isStarred?: boolean;
    isExamFocus?: boolean;
    expectedRevision?: number;
    force?: boolean;
    createConflictCopy?: boolean;
  }
): { ok: true; note: PersonalNoteDetail; conflictCopy?: PersonalNoteDetail } | { ok: false; conflict: true; serverNote: PersonalNoteDetail } {
  return withDbRetry(() =>
    runInTransaction(() => {
      const existing = db
        .prepare('SELECT * FROM personal_notes WHERE id = ?')
        .get(noteId) as Record<string, unknown> | undefined;
      if (!existing) throw new HttpError(404, '个人笔记不存在', 'NOT_FOUND');
      if (String(existing.user_id) !== user.id) {
        throw new HttpError(403, '无权修改其他用户的个人笔记', 'FORBIDDEN');
      }

      const currentRevision = Number(existing.revision || 1);
      const isConflict =
        !payload.force &&
        typeof payload.expectedRevision === 'number' &&
        payload.expectedRevision !== currentRevision;

      if (isConflict && !payload.createConflictCopy) {
        return {
          ok: false as const,
          conflict: true as const,
          serverNote: hydrateNoteRow(existing, true),
        };
      }

      const nextCourseId =
        payload.courseId !== undefined
          ? payload.courseId && payload.courseId !== 'all'
            ? String(payload.courseId)
            : null
          : existing.course_id
            ? String(existing.course_id)
            : null;
      if (nextCourseId) {
        assertCourseAccess(user, nextCourseId);
      }

      const nextTitle =
        payload.title !== undefined ? String(payload.title).trim() || '未命名笔记' : String(existing.title || '未命名笔记');
      const nextChapterId =
        payload.chapterId !== undefined ? payload.chapterId : existing.chapter_id ? String(existing.chapter_id) : null;
      const nextKpIds =
        payload.kpIds !== undefined
          ? payload.kpIds.map(String).filter(Boolean)
          : safeJsonParse<string[]>(String(existing.kp_ids_json || '[]'), []);

      const nextBlocks =
        payload.contentBlocks !== undefined
          ? sanitizeBlocks(payload.contentBlocks)
          : safeJsonParse<PersonalNoteBlock[]>(String(existing.content_blocks_json || '[]'), []);

      let nextHwDoc: HandwritingDocument | null =
        payload.handwritingDoc !== undefined
          ? payload.handwritingDoc
          : existing.handwriting_doc_json
            ? safeJsonParse<HandwritingDocument | null>(String(existing.handwriting_doc_json), null)
            : null;

      if (nextHwDoc) {
        if (!Array.isArray(nextHwDoc.pages) || nextHwDoc.pages.length === 0) {
          nextHwDoc = null;
        } else {
          if (nextHwDoc.pages.length > MAX_NOTE_PAGES) {
            throw new HttpError(400, `单篇手写笔记最多支持 ${MAX_NOTE_PAGES} 页`, 'TOO_MANY_PAGES');
          }
          nextHwDoc = {
            ...nextHwDoc,
            scopeKey: `note:${noteId}`,
            courseId: nextCourseId || '',
            sheetKind: 'note',
            updatedAt: nowIso(),
          };
        }
      }

      const hwJson = nextHwDoc ? JSON.stringify(nextHwDoc) : null;
      if (hwJson && Buffer.byteLength(hwJson, 'utf8') > MAX_NOTE_DOC_BYTES) {
        throw new HttpError(413, '单篇手写笔记体积超出上限 (5MB)，请拆分新笔记', 'PAYLOAD_TOO_LARGE');
      }

      const nextPlainText = extractPlainTextFromBlocks(nextBlocks, '');
      const nextNoteKind = computeNoteKind(nextBlocks, nextHwDoc, nextPlainText);
      const nextPageCount = nextHwDoc ? nextHwDoc.pages.length : 0;
      const nextLastPage =
        payload.lastPageIndex !== undefined
          ? Math.max(0, Math.min(Math.max(0, nextPageCount - 1), Number(payload.lastPageIndex) || 0))
          : Number(existing.last_page_index || 0);
      const nextStarred = payload.isStarred !== undefined ? (payload.isStarred ? 1 : 0) : Number(existing.is_starred || 0);
      const nextExamFocus = payload.isExamFocus !== undefined ? (payload.isExamFocus ? 1 : 0) : Number(existing.is_exam_focus || 0);
      const nextThumb =
        payload.thumbnailDataUrl !== undefined
          ? sanitizeThumbnail(payload.thumbnailDataUrl)
          : existing.thumbnail_data_url
            ? String(existing.thumbnail_data_url)
            : null;

      const now = nowIso();

      // If caller explicitly chose to preserve conflicting edits as a separate conflict copy!
      if (isConflict && payload.createConflictCopy) {
        const copyId = uid();
        const copyTitle = `${nextTitle} (冲突副本)`;
        const copyHwDoc = nextHwDoc ? { ...nextHwDoc, scopeKey: `note:${copyId}` } : null;
        db.prepare(`
          INSERT INTO personal_notes (
            id, user_id, course_id, title, target_type, target_id, chapter_id, kp_ids_json,
            note_kind, content_blocks_json, plain_text, handwriting_doc_json, thumbnail_data_url,
            page_count, last_page_index, is_starred, is_exam_focus, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'standalone', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(
          copyId,
          user.id,
          nextCourseId,
          copyTitle,
          nextChapterId,
          JSON.stringify(nextKpIds),
          nextNoteKind,
          JSON.stringify(nextBlocks),
          nextPlainText,
          copyHwDoc ? JSON.stringify(copyHwDoc) : null,
          nextThumb,
          nextPageCount,
          nextLastPage,
          nextStarred,
          nextExamFocus,
          now,
          now
        );
        return {
          ok: true as const,
          note: hydrateNoteRow(existing, true),
          conflictCopy: getPersonalNoteByIdForUser(user, copyId),
        };
      }

      // Atomic conditional UPDATE guarded by revision unless caller explicitly passed force=true
      const res = payload.force
        ? db
            .prepare(`
              UPDATE personal_notes
              SET course_id = ?, title = ?, chapter_id = ?, kp_ids_json = ?,
                  note_kind = ?, content_blocks_json = ?, plain_text = ?,
                  handwriting_doc_json = ?, thumbnail_data_url = ?, page_count = ?,
                  last_page_index = ?, is_starred = ?, is_exam_focus = ?,
                  revision = revision + 1, updated_at = ?
              WHERE id = ? AND user_id = ?
            `)
            .run(
              nextCourseId,
              nextTitle,
              nextChapterId,
              JSON.stringify(nextKpIds),
              nextNoteKind,
              JSON.stringify(nextBlocks),
              nextPlainText,
              hwJson,
              nextThumb,
              nextPageCount,
              nextLastPage,
              nextStarred,
              nextExamFocus,
              now,
              noteId,
              user.id
            )
        : db
            .prepare(`
              UPDATE personal_notes
              SET course_id = ?, title = ?, chapter_id = ?, kp_ids_json = ?,
                  note_kind = ?, content_blocks_json = ?, plain_text = ?,
                  handwriting_doc_json = ?, thumbnail_data_url = ?, page_count = ?,
                  last_page_index = ?, is_starred = ?, is_exam_focus = ?,
                  revision = revision + 1, updated_at = ?
              WHERE id = ? AND user_id = ? AND revision = ?
            `)
            .run(
              nextCourseId,
              nextTitle,
              nextChapterId,
              JSON.stringify(nextKpIds),
              nextNoteKind,
              JSON.stringify(nextBlocks),
              nextPlainText,
              hwJson,
              nextThumb,
              nextPageCount,
              nextLastPage,
              nextStarred,
              nextExamFocus,
              now,
              noteId,
              user.id,
              currentRevision
            );

      if (Number(res.changes || 0) === 0) {
        const latest = db.prepare('SELECT * FROM personal_notes WHERE id = ? AND user_id = ?').get(noteId, user.id) as
          | Record<string, unknown>
          | undefined;
        if (latest) {
          return {
            ok: false as const,
            conflict: true as const,
            serverNote: hydrateNoteRow(latest, true),
          };
        }
      }

      syncBackToLegacyBookmark(
        user.id,
        String(existing.target_type) as PersonalNoteTargetType,
        existing.target_id ? String(existing.target_id) : null,
        nextCourseId,
        nextPlainText,
        Boolean(nextStarred)
      );

      return { ok: true as const, note: getPersonalNoteByIdForUser(user, noteId) };
    })
  );
}

export function deletePersonalNoteForUser(user: AuthUser, noteId: string): { ok: true } {
  const existing = db
    .prepare('SELECT id, user_id, target_type, target_id, course_id FROM personal_notes WHERE id = ?')
    .get(noteId) as
    | { id: string; user_id: string; target_type: string; target_id: string | null; course_id: string | null }
    | undefined;
  if (!existing) throw new HttpError(404, '个人笔记不存在', 'NOT_FOUND');
  if (existing.user_id !== user.id) throw new HttpError(403, '无权删除其他用户的个人笔记', 'FORBIDDEN');

  // Strictly deletes ONLY the personal note; NEVER touches questions, courses, mistakes, or exams!
  db.prepare('DELETE FROM personal_notes WHERE id = ? AND user_id = ?').run(noteId, user.id);

  // Clear mirrored markdown on legacy bookmark row (while preserving is_bookmarked star!) so deleted notes never leave ghost dots
  if (existing.target_type !== 'standalone' && existing.target_id) {
    db.prepare(
      `UPDATE user_notes_bookmarks
       SET note_markdown = '', updated_at = ?
       WHERE user_id = ? AND target_type = ? AND target_id = ?`
    ).run(nowIso(), user.id, existing.target_type, existing.target_id);
  }
  return { ok: true };
}

/**
 * One-click idempotent transfer from Scratchpad / Lasso Selection / Formal Answer Sheet -> Personal Note.
 * Produces an independent editable vector copy with fresh IDs; clearing the source scratchpad NEVER affects the note.
 */
export function transferToPersonalNoteForUser(
  user: AuthUser,
  input: TransferToNotePayload
): { ok: true; deduplicated: boolean; note: PersonalNoteDetail; addedPageCount: number } {
  if (!input || !input.destination) {
    throw new HttpError(400, '缺少转存目标 destination', 'BAD_REQUEST');
  }

  // Build independent cloned pages from either full pages or normalized lasso selection
  const pagesToAppend: HandwritingPage[] = [];
  if (input.mode === 'selection' && input.selection) {
    const sel = input.selection;
    const hasElems =
      (sel.strokes?.length || 0) > 0 || (sel.shapes?.length || 0) > 0 || (sel.texts?.length || 0) > 0;
    if (!hasElems) {
      throw new HttpError(400, '选中区域为空，无法转存', 'EMPTY_SELECTION');
    }
    const orientation = sel.orientation || 'portrait';
    const rawPage: HandwritingPage = {
      id: `pg_${uid().slice(0, 10)}`,
      order: 0,
      label: '草稿摘录',
      template: sel.template || 'grid',
      orientation,
      width: sel.pageWidth || (orientation === 'landscape' ? 1414 : 1000),
      height: sel.pageHeight || (orientation === 'landscape' ? 1000 : 1414),
      strokes: sel.strokes || [],
      shapes: sel.shapes || [],
      texts: sel.texts || [],
      updatedAt: nowIso(),
    };
    pagesToAppend.push(deepClonePageWithFreshIds(rawPage, 0, '草稿摘录'));
  } else if (Array.isArray(input.pages) && input.pages.length > 0) {
    for (let i = 0; i < input.pages.length; i++) {
      pagesToAppend.push(deepClonePageWithFreshIds(input.pages[i], i));
    }
  } else {
    throw new HttpError(400, '缺少可转存的草稿页面或选中笔迹', 'EMPTY_TRANSFER');
  }

  return withDbRetry(() =>
    runInTransaction(() => {
      // Resolve or create destination note inside transaction for atomic idempotency & append
      let targetNote: PersonalNoteDetail;
      if (input.destination === 'existing_note') {
        if (!input.existingNoteId) throw new HttpError(400, '请选择目标已有笔记', 'BAD_REQUEST');
        targetNote = getPersonalNoteByIdForUser(user, input.existingNoteId);
      } else if (input.destination === 'new_note') {
        targetNote = createStandaloneNoteForUser(user, {
          title: input.newTitle?.trim() || '草稿转存笔记',
          courseId: input.courseId,
          chapterId: input.chapterId,
          kpIds: input.kpIds,
          initialMode: 'handwriting',
        });
        // Replace the initial empty placeholder page cleanly with the transferred pages
        if (targetNote.handwritingDoc && !isPageHasContent(targetNote.handwritingDoc.pages[0])) {
          targetNote.handwritingDoc.pages = [];
          targetNote.contentBlocks = targetNote.contentBlocks.filter((b) => b.type !== 'handwriting');
        }
      } else {
        if (!input.targetId) throw new HttpError(400, '缺少关联目标 ID', 'BAD_REQUEST');
        targetNote = getOrCreateTargetNoteForUser(user, {
          targetType: input.destination,
          targetId: input.targetId,
          courseId: input.courseId,
        });
      }

      // Idempotency check: prevent rapid double-clicks from duplicating transferred pages!
      const idemKey = input.idempotencyKey ? String(input.idempotencyKey).trim().slice(0, 120) : null;
      if (idemKey) {
        const row = db
          .prepare('SELECT last_transfer_key FROM personal_notes WHERE id = ? AND user_id = ?')
          .get(targetNote.id, user.id) as { last_transfer_key?: string | null } | undefined;
        if (row?.last_transfer_key && row.last_transfer_key === idemKey) {
          return { ok: true as const, deduplicated: true, note: targetNote, addedPageCount: 0 };
        }
      }

      const baseDoc: HandwritingDocument =
        targetNote.handwritingDoc ||
        makeDefaultNoteHandwritingDoc({
          noteId: targetNote.id,
          courseId: targetNote.courseId,
          questionId: targetNote.targetType === 'question' ? targetNote.targetId : null,
        });

      // Drop empty initial page if this note had only 1 completely blank default page
      const existingPages =
        baseDoc.pages.length === 1 && !isPageHasContent(baseDoc.pages[0]) ? [] : [...baseDoc.pages];
      const existingBlocks =
        existingPages.length === 0
          ? targetNote.contentBlocks.filter((b) => b.type !== 'handwriting')
          : [...targetNote.contentBlocks];

      const startOrder = existingPages.length;
      const reindexedNew = pagesToAppend.map((p, i) => ({
        ...p,
        order: startOrder + i,
        label: p.label || `第 ${startOrder + i + 1} 页`,
      }));

      const mergedPages = [...existingPages, ...reindexedNew];
      if (mergedPages.length > MAX_NOTE_PAGES) {
        throw new HttpError(400, `目标笔记页数将超过上限 (${MAX_NOTE_PAGES}页)，请新建一篇笔记保存`, 'TOO_MANY_PAGES');
      }

      const nextDoc: HandwritingDocument = {
        ...baseDoc,
        scopeKey: `note:${targetNote.id}`,
        sheetKind: 'note',
        pages: mergedPages,
        activePageId: reindexedNew[0].id,
        updatedAt: nowIso(),
      };

      const nextBlocks: PersonalNoteBlock[] = [
        ...existingBlocks,
        ...reindexedNew.map((p) => ({
          id: `blk_${uid().slice(0, 8)}`,
          type: 'handwriting' as const,
          pageId: p.id,
          caption: input.mode === 'selection' ? '草稿摘录' : undefined,
        })),
      ];

      const saved = savePersonalNoteForUser(user, targetNote.id, {
        contentBlocks: nextBlocks,
        handwritingDoc: nextDoc,
        thumbnailDataUrl: targetNote.thumbnailDataUrl || input.thumbnailDataUrl || undefined,
        lastPageIndex: startOrder,
        expectedRevision: targetNote.revision,
      });

      if (!saved.ok) {
        throw new HttpError(409, '转存笔记发生并发冲突，请重试', 'NOTE_VERSION_CONFLICT');
      }

      if (idemKey) {
        db.prepare('UPDATE personal_notes SET last_transfer_key = ? WHERE id = ? AND user_id = ?').run(
          idemKey,
          targetNote.id,
          user.id
        );
      }

      return {
        ok: true as const,
        deduplicated: false,
        note: saved.note,
        addedPageCount: reindexedNew.length,
      };
    })
  );
}

/**
 * Unified Personal Notes Hub listing:
 * Combines durable `personal_notes` + any historical `user_notes_bookmarks` rows that haven't been
 * migrated into `personal_notes` yet, with full filtering & per-user strict isolation.
 */
export function listPersonalNotesForUser(
  user: AuthUser,
  filters: {
    courseId?: string;
    chapterId?: string;
    kpId?: string;
    targetType?: 'all' | PersonalNoteTargetType;
    noteKind?: 'all' | PersonalNoteKind;
    starredOnly?: boolean;
    examFocusOnly?: boolean;
    keyword?: string;
  } = {}
): PersonalNotesListResponse {
  const noteRows = db
    .prepare(
      `SELECT
        id, user_id, course_id, title, target_type, target_id, chapter_id, kp_ids_json,
        note_kind, content_blocks_json, plain_text, handwriting_doc_json, thumbnail_data_url, page_count,
        last_page_index, is_starred, is_exam_focus, revision, created_at, updated_at
       FROM personal_notes
       WHERE user_id = ?
       ORDER BY updated_at DESC`
    )
    .all(user.id) as Array<Record<string, unknown>>;

  const materializedTargetKeys = new Set<string>();
  const allSummaries: PersonalNoteSummary[] = noteRows.map((r) => {
    const det = hydrateNoteRow(r, false);
    if (det.targetType !== 'standalone' && det.targetId) {
      materializedTargetKeys.add(`${det.targetType}:${det.targetId}`);
    }
    const { contentBlocks: _cb, handwritingDoc: _hw, plainText: _pt, ...summary } = det;
    return summary;
  });

  // Project historical `user_notes_bookmarks` entries that have text notes or bookmarks and aren't yet in `personal_notes`
  const legacyRows = db
    .prepare(`
      SELECT
        b.id, b.user_id, b.course_id, COALESCE(c.name, '未知课程') AS course_name,
        b.target_type, b.target_id, b.is_bookmarked, COALESCE(b.note_markdown, '') AS note_markdown, b.updated_at,
        q.stem AS q_stem, q.chapter_id AS q_chapter_id, COALESCE(qch.title, '') AS q_chapter_title,
        ch.title AS ch_title,
        kp.name AS kp_name, kp.chapter_id AS kp_chapter_id, COALESCE(kpch.title, '') AS kp_chapter_title
      FROM user_notes_bookmarks b
      LEFT JOIN courses c ON c.id = b.course_id
      LEFT JOIN questions q ON b.target_type = 'question' AND q.id = b.target_id
      LEFT JOIN chapters qch ON qch.id = q.chapter_id
      LEFT JOIN chapters ch ON b.target_type = 'chapter' AND ch.id = b.target_id
      LEFT JOIN knowledge_points kp ON b.target_type = 'kp' AND kp.id = b.target_id
      LEFT JOIN chapters kpch ON kpch.id = kp.chapter_id
      WHERE b.user_id = ?
        AND (b.is_bookmarked = 1 OR length(trim(COALESCE(b.note_markdown, ''))) > 0)
      ORDER BY b.updated_at DESC
    `)
    .all(user.id) as Array<Record<string, unknown>>;

  for (const lr of legacyRows) {
    const tType = String(lr.target_type) as 'question' | 'chapter' | 'kp';
    const tId = String(lr.target_id);
    if (materializedTargetKeys.has(`${tType}:${tId}`)) continue;
    const md = String(lr.note_markdown || '');
    let title = '';
    let chapterId: string | null = null;
    let chapterTitle = '';
    const kpIds: string[] = [];
    const kpNames: string[] = [];
    if (tType === 'question') {
      const stem = String(lr.q_stem || '').replace(/\s+/g, ' ').trim();
      title = stem ? stem.slice(0, 64) + (stem.length > 64 ? '…' : '') : `题目 ${tId.slice(0, 8)}`;
      chapterId = lr.q_chapter_id ? String(lr.q_chapter_id) : null;
      chapterTitle = String(lr.q_chapter_title || '');
    } else if (tType === 'chapter') {
      title = String(lr.ch_title || `章节 ${tId.slice(0, 8)}`);
      chapterId = tId;
      chapterTitle = title;
    } else {
      title = String(lr.kp_name || `考点 ${tId.slice(0, 8)}`);
      chapterId = lr.kp_chapter_id ? String(lr.kp_chapter_id) : null;
      chapterTitle = String(lr.kp_chapter_title || '');
      kpIds.push(tId);
      kpNames.push(title);
    }

    allSummaries.push({
      id: `legacy:${tType}:${tId}`,
      userId: user.id,
      courseId: lr.course_id ? String(lr.course_id) : null,
      courseName: String(lr.course_name || '未知课程'),
      title,
      targetType: tType,
      targetId: tId,
      chapterId,
      chapterTitle,
      kpIds,
      kpNames,
      noteKind: 'text',
      plainTextPreview: md.replace(/\s+/g, ' ').trim().slice(0, 140),
      thumbnailDataUrl: null,
      pageCount: 0,
      lastPageIndex: 0,
      isStarred: Boolean(lr.is_bookmarked),
      isExamFocus: false,
      revision: 1,
      isLegacyBookmark: true,
      createdAt: String(lr.updated_at),
      updatedAt: String(lr.updated_at),
    });
  }

  // Sort combined list newest-edited first
  allSummaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // Build filter facets
  const courseMap = new Map<string, string>();
  const chapterMap = new Map<string, { id: string; courseId: string; title: string }>();
  const kpMap = new Map<string, { id: string; courseId: string; name: string }>();
  for (const it of allSummaries) {
    if (it.courseId) courseMap.set(it.courseId, it.courseName);
    if (it.chapterId && it.chapterTitle && it.courseId) {
      chapterMap.set(it.chapterId, { id: it.chapterId, courseId: it.courseId, title: it.chapterTitle });
    }
    if (it.courseId) {
      it.kpIds.forEach((kid, idx) => {
        if (it.kpNames[idx]) kpMap.set(kid, { id: kid, courseId: it.courseId!, name: it.kpNames[idx] });
      });
    }
  }

  const kw = String(filters.keyword || '').trim().toLowerCase();
  const filtered = allSummaries.filter((it) => {
    if (filters.courseId && filters.courseId !== 'all') {
      if (filters.courseId === 'uncategorized') {
        if (it.courseId !== null) return false;
      } else if (it.courseId !== filters.courseId) {
        return false;
      }
    }
    if (filters.chapterId && filters.chapterId !== 'all' && it.chapterId !== filters.chapterId) return false;
    if (filters.kpId && filters.kpId !== 'all' && !it.kpIds.includes(filters.kpId)) return false;
    if (filters.targetType && filters.targetType !== 'all' && it.targetType !== filters.targetType) return false;
    if (filters.noteKind && filters.noteKind !== 'all' && it.noteKind !== filters.noteKind) return false;
    if (filters.starredOnly && !it.isStarred) return false;
    if (filters.examFocusOnly && !it.isExamFocus) return false;
    if (kw) {
      const hay = `${it.title} ${it.plainTextPreview} ${it.courseName} ${it.chapterTitle} ${it.kpNames.join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  return {
    summary: {
      totalNotes: allSummaries.length,
      handwritingNotes: allSummaries.filter((x) => x.noteKind === 'handwriting').length,
      hybridNotes: allSummaries.filter((x) => x.noteKind === 'hybrid').length,
      textNotes: allSummaries.filter((x) => x.noteKind === 'text').length,
      starredNotes: allSummaries.filter((x) => x.isStarred).length,
      examFocusNotes: allSummaries.filter((x) => x.isExamFocus).length,
    },
    filters: {
      courses: Array.from(courseMap.entries()).map(([id, name]) => ({ id, name })),
      chapters: Array.from(chapterMap.values()),
      kps: Array.from(kpMap.values()),
    },
    items: filtered,
  };
}
