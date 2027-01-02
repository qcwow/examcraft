import type {
  AuthUser,
  HandwritingDocument,
  HandwritingSheetKind,
  HandwritingSubmissionSnapshot,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid } from '../../db.ts';
import { assertCourseAccess } from '../../services/coursePermissions.ts';
import { HttpError } from '../../services/permissions.ts';

const MAX_DOC_JSON_BYTES = 4 * 1024 * 1024; // 4 MB structured stroke safety cap
const MAX_SNAPSHOT_IMAGES = 8;

function assertValidScopeKey(scopeKey: string): string {
  const clean = String(scopeKey || '').trim();
  if (!clean || clean.length > 220) {
    throw new HttpError(400, '无效的手写文档 scopeKey', 'INVALID_SCOPE_KEY');
  }
  return clean;
}

function assertValidSheetKind(kind: unknown): HandwritingSheetKind {
  return kind === 'scratchpad' ? 'scratchpad' : 'answer';
}

export function getHandwritingDocForUser(user: AuthUser, scopeKey: string): HandwritingDocument | null {
  const cleanKey = assertValidScopeKey(scopeKey);
  const row = db
    .prepare('SELECT course_id, version, doc_json, updated_at FROM handwriting_documents WHERE user_id = ? AND scope_key = ?')
    .get(user.id, cleanKey) as
    | { course_id: string; version: number; doc_json: string; updated_at: string }
    | undefined;
  if (!row) return null;
  assertCourseAccess(user, row.course_id);
  const parsed = safeJsonParse<HandwritingDocument | null>(row.doc_json, null);
  if (!parsed) return null;
  return {
    ...parsed,
    version: Number(row.version || parsed.version || 1),
    updatedAt: row.updated_at || parsed.updatedAt,
  };
}

export function listHandwritingDocsByExamForUser(user: AuthUser, examId: string): HandwritingDocument[] {
  const rows = db
    .prepare(
      `SELECT course_id, version, doc_json, updated_at
       FROM handwriting_documents
       WHERE user_id = ? AND exam_id = ?
       ORDER BY updated_at DESC`
    )
    .all(user.id, examId) as Array<{ course_id: string; version: number; doc_json: string; updated_at: string }>;

  const result: HandwritingDocument[] = [];
  for (const r of rows) {
    const parsed = safeJsonParse<HandwritingDocument | null>(r.doc_json, null);
    if (parsed) {
      result.push({
        ...parsed,
        version: Number(r.version || parsed.version || 1),
        updatedAt: r.updated_at || parsed.updatedAt,
      });
    }
  }
  return result;
}

export function saveHandwritingDocForUser(
  user: AuthUser,
  doc: HandwritingDocument,
  options?: { expectedVersion?: number; force?: boolean; createConflictCopy?: boolean }
):
  | { ok: true; doc: HandwritingDocument; conflictCopy?: HandwritingDocument }
  | { ok: false; conflict: true; serverDoc: HandwritingDocument } {
  const scopeKey = assertValidScopeKey(doc?.scopeKey || '');
  const courseId = String(doc?.courseId || '').trim();
  if (!courseId) throw new HttpError(400, '缺少 courseId', 'BAD_REQUEST');
  assertCourseAccess(user, courseId);

  const sheetKind = assertValidSheetKind(doc.sheetKind);
  if (!Array.isArray(doc.pages) || doc.pages.length === 0) {
    throw new HttpError(400, '手写文档至少需要包含 1 页纸张', 'BAD_REQUEST');
  }
  if (doc.pages.length > 30) {
    throw new HttpError(400, '单题/单草稿本最多支持 30 页手写纸', 'TOO_MANY_PAGES');
  }

  return runInTransaction(() => {
    const now = nowIso();
    const existing = db
      .prepare('SELECT id, version, doc_json, updated_at FROM handwriting_documents WHERE user_id = ? AND scope_key = ?')
      .get(user.id, scopeKey) as
      | { id: string; version: number; doc_json: string; updated_at: string }
      | undefined;

    const existingServerDoc: HandwritingDocument | null = existing
      ? (() => {
          const parsed = safeJsonParse<HandwritingDocument | null>(existing.doc_json, null);
          return parsed ? { ...parsed, version: Number(existing.version), updatedAt: existing.updated_at } : null;
        })()
      : null;

    const hasVersionMismatch =
      Boolean(existing) &&
      !options?.force &&
      (typeof options?.expectedVersion !== 'number' || options.expectedVersion !== Number(existing!.version));

    if (hasVersionMismatch && existingServerDoc) {
      if (options?.createConflictCopy) {
        const copyScopeKey = `${scopeKey}:conflict:${Date.now().toString(36)}_${uid().slice(0, 6)}`.slice(0, 220);
        const copyDoc: HandwritingDocument = {
          scopeKey: copyScopeKey,
          courseId,
          questionId: doc.questionId ? String(doc.questionId) : null,
          examId: doc.examId ? String(doc.examId) : null,
          examItemId: doc.examItemId ? String(doc.examItemId) : null,
          sheetKind,
          version: 1,
          pages: doc.pages,
          activePageId: doc.activePageId || doc.pages[0].id,
          updatedAt: now,
        };
        const copySerialized = JSON.stringify(copyDoc);
        if (Buffer.byteLength(copySerialized, 'utf8') > MAX_DOC_JSON_BYTES) {
          throw new HttpError(413, '手写冲突副本数据体积超出上限 (4MB)', 'PAYLOAD_TOO_LARGE');
        }
        db.prepare(
          `INSERT INTO handwriting_documents (
            id, user_id, scope_key, course_id, question_id, exam_id, exam_item_id,
            sheet_kind, version, doc_json, updated_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        ).run(
          uid(),
          user.id,
          copyScopeKey,
          courseId,
          copyDoc.questionId ?? null,
          copyDoc.examId ?? null,
          copyDoc.examItemId ?? null,
          sheetKind,
          copySerialized,
          now,
          now
        );
        return { ok: true as const, doc: existingServerDoc, conflictCopy: copyDoc };
      }

      return {
        ok: false as const,
        conflict: true as const,
        serverDoc: existingServerDoc,
      };
    }

    const nextVersion = existing ? Number(existing.version) + 1 : Math.max(1, Number(doc.version || 1));
    const normalizedDoc: HandwritingDocument = {
      scopeKey,
      courseId,
      questionId: doc.questionId ? String(doc.questionId) : null,
      examId: doc.examId ? String(doc.examId) : null,
      examItemId: doc.examItemId ? String(doc.examItemId) : null,
      sheetKind,
      version: nextVersion,
      pages: doc.pages,
      activePageId: doc.activePageId || doc.pages[0].id,
      updatedAt: now,
    };

    const serialized = JSON.stringify(normalizedDoc);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_DOC_JSON_BYTES) {
      throw new HttpError(413, '手写笔迹数据体积超出单文档上限 (4MB)，请清理空白或冗余笔迹', 'PAYLOAD_TOO_LARGE');
    }

    if (existing) {
      // Atomic conditional update guarded by version unless caller explicitly passed force=true
      const res = options?.force
        ? db
            .prepare(
              `UPDATE handwriting_documents
               SET course_id = ?, question_id = ?, exam_id = ?, exam_item_id = ?, sheet_kind = ?,
                   version = version + 1, doc_json = ?, updated_at = ?
               WHERE id = ? AND user_id = ?`
            )
            .run(
              courseId,
              normalizedDoc.questionId ?? null,
              normalizedDoc.examId ?? null,
              normalizedDoc.examItemId ?? null,
              sheetKind,
              serialized,
              now,
              existing.id,
              user.id
            )
        : db
            .prepare(
              `UPDATE handwriting_documents
               SET course_id = ?, question_id = ?, exam_id = ?, exam_item_id = ?, sheet_kind = ?,
                   version = version + 1, doc_json = ?, updated_at = ?
               WHERE id = ? AND user_id = ? AND version = ?`
            )
            .run(
              courseId,
              normalizedDoc.questionId ?? null,
              normalizedDoc.examId ?? null,
              normalizedDoc.examItemId ?? null,
              sheetKind,
              serialized,
              now,
              existing.id,
              user.id,
              Number(existing.version)
            );

      if (Number(res.changes || 0) === 0) {
        const latest = db
          .prepare('SELECT version, doc_json, updated_at FROM handwriting_documents WHERE id = ? AND user_id = ?')
          .get(existing.id, user.id) as { version: number; doc_json: string; updated_at: string } | undefined;
        const latestDoc = latest ? safeJsonParse<HandwritingDocument | null>(latest.doc_json, null) : null;
        if (latest && latestDoc) {
          return {
            ok: false as const,
            conflict: true as const,
            serverDoc: { ...latestDoc, version: Number(latest.version), updatedAt: latest.updated_at },
          };
        }
      }
    } else {
      db.prepare(
        `INSERT INTO handwriting_documents (
          id, user_id, scope_key, course_id, question_id, exam_id, exam_item_id,
          sheet_kind, version, doc_json, updated_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        uid(),
        user.id,
        scopeKey,
        courseId,
        normalizedDoc.questionId ?? null,
        normalizedDoc.examId ?? null,
        normalizedDoc.examItemId ?? null,
        sheetKind,
        nextVersion,
        serialized,
        now,
        now
      );
    }

    return { ok: true as const, doc: normalizedDoc };
  });
}

export function listHandwritingConflictCopiesForUser(user: AuthUser, baseScopeKey: string): HandwritingDocument[] {
  const clean = assertValidScopeKey(baseScopeKey);
  const rows = db
    .prepare(
      `SELECT version, doc_json, updated_at
       FROM handwriting_documents
       WHERE user_id = ? AND scope_key LIKE ?
       ORDER BY updated_at DESC
       LIMIT 20`
    )
    .all(user.id, `${clean}:conflict:%`) as Array<{ version: number; doc_json: string; updated_at: string }>;
  const out: HandwritingDocument[] = [];
  for (const r of rows) {
    const parsed = safeJsonParse<HandwritingDocument | null>(r.doc_json, null);
    if (parsed) {
      out.push({ ...parsed, version: Number(r.version || 1), updatedAt: r.updated_at || parsed.updatedAt });
    }
  }
  return out;
}

export function deleteHandwritingDocForUser(user: AuthUser, scopeKey: string): { ok: true } {
  const cleanKey = assertValidScopeKey(scopeKey);
  db.prepare('DELETE FROM handwriting_documents WHERE user_id = ? AND scope_key = ?').run(user.id, cleanKey);
  return { ok: true };
}

export function createHandwritingSnapshotForUser(
  user: AuthUser,
  params: {
    courseId: string;
    questionId: string;
    examId?: string | null;
    examItemId?: string | null;
    answerDoc?: HandwritingDocument | null;
    scratchpadDoc?: HandwritingDocument | null;
    exportedImages?: string[];
  }
): HandwritingSubmissionSnapshot {
  const courseId = String(params.courseId || '').trim();
  const questionId = String(params.questionId || '').trim();
  if (!courseId || !questionId) {
    throw new HttpError(400, '保存手写提交快照缺少 courseId 或 questionId', 'BAD_REQUEST');
  }
  assertCourseAccess(user, courseId);

  const safeImages = Array.isArray(params.exportedImages)
    ? params.exportedImages
        .filter((img) => typeof img === 'string' && /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(img))
        .slice(0, MAX_SNAPSHOT_IMAGES)
    : [];

  const id = uid();
  const now = nowIso();
  const answerJson = params.answerDoc ? JSON.stringify(params.answerDoc) : null;
  const scratchJson = params.scratchpadDoc ? JSON.stringify(params.scratchpadDoc) : null;

  db.prepare(
    `INSERT INTO handwriting_snapshots (
      id, user_id, course_id, question_id, exam_id, exam_item_id,
      answer_doc_json, scratchpad_doc_json, exported_images_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    user.id,
    courseId,
    questionId,
    params.examId ? String(params.examId) : null,
    params.examItemId ? String(params.examItemId) : null,
    answerJson,
    scratchJson,
    JSON.stringify(safeImages),
    now
  );

  return {
    id,
    userId: user.id,
    courseId,
    questionId,
    examId: params.examId ? String(params.examId) : null,
    examItemId: params.examItemId ? String(params.examItemId) : null,
    answerDoc: params.answerDoc || null,
    scratchpadDoc: params.scratchpadDoc || null,
    exportedImages: safeImages,
    createdAt: now,
  };
}

export function listHandwritingSnapshotsForUser(
  user: AuthUser,
  filter: { questionId?: string; examId?: string; examItemId?: string; limit?: number }
): HandwritingSubmissionSnapshot[] {
  const clauses: string[] = ['user_id = ?'];
  const params: Array<string | number> = [user.id];

  if (filter.questionId) {
    clauses.push('question_id = ?');
    params.push(filter.questionId);
  }
  if (filter.examId) {
    clauses.push('exam_id = ?');
    params.push(filter.examId);
  }
  if (filter.examItemId) {
    clauses.push('exam_item_id = ?');
    params.push(filter.examItemId);
  }

  const limit = Math.max(1, Math.min(30, Number(filter.limit || 10)));
  const rows = db
    .prepare(
      `SELECT * FROM handwriting_snapshots
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(...params, limit) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    courseId: String(r.course_id),
    questionId: String(r.question_id),
    examId: r.exam_id ? String(r.exam_id) : null,
    examItemId: r.exam_item_id ? String(r.exam_item_id) : null,
    answerDoc: r.answer_doc_json ? safeJsonParse<HandwritingDocument | null>(String(r.answer_doc_json), null) : null,
    scratchpadDoc: r.scratchpad_doc_json
      ? safeJsonParse<HandwritingDocument | null>(String(r.scratchpad_doc_json), null)
      : null,
    exportedImages: safeJsonParse<string[]>(String(r.exported_images_json || '[]'), []),
    createdAt: String(r.created_at),
  }));
}
