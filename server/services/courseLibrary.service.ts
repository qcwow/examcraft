import crypto from 'node:crypto';
import type {
  AuthUser,
  Course,
  CoursePublishStatus,
  CourseVisibility,
  ExamBlueprint,
  ShelfStatus,
} from '../../shared/contracts/index.ts';
import { db, DEFAULT_BLUEPRINT, nowIso, runInTransaction, safeJsonParse, uid, withDbRetry } from '../db.ts';
import {
  assertCourseAccess,
  assertCourseManage,
  canAccessCourse,
  canManageCourse,
  getCourseRowById,
  getEffectiveCourseConfigForUser,
  materialVisibilitySql,
  type CourseRow,
} from './coursePermissions.ts';
import { HttpError } from './permissions.ts';

function generateInviteCode(): string {
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

export function serializeCourseForUser(row: CourseRow, user: AuthUser): Course {
  const courseId = String(row.id);
  const matVis = materialVisibilitySql('', user.id);
  const counts = db
    .prepare(`
      SELECT
        (SELECT COUNT(*) FROM materials WHERE course_id = ? AND ${matVis.clause}) AS materialCount,
        (SELECT COUNT(*) FROM chapters WHERE course_id = ?) AS chapterCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled' AND ((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?)) AS questionCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled' AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') AS publicQuestionCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled' AND owner_user_id = ?) AS privateQuestionCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled' AND source = 'extracted_past_exam' AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') AS pastExamQuestionCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled' AND (COALESCE(is_ai_generated, 0) = 1 OR source IN ('generated', 'variant')) AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') AS aiQuestionCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') IN ('human_verified', 'corrected') AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') AS humanVerifiedQuestionCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') = 'unverified' AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') AS unverifiedQuestionCount,
        (SELECT COUNT(*) FROM exam_templates WHERE course_id = ? AND verified_status != 'disabled') AS templateCount,
        (SELECT COUNT(*) FROM questions WHERE course_id = ? AND scope_status != 'out_of_scope' AND COALESCE(quality_status, 'unverified') != 'disabled' AND ((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?)) AS inScopeAccessibleCount,
        (SELECT COUNT(DISTINCT qa.question_id) FROM question_attempts qa JOIN questions q ON q.id = qa.question_id WHERE qa.user_id = ? AND qa.course_id = ? AND qa.grading_status != 'pending_grade' AND q.scope_status != 'out_of_scope' AND COALESCE(q.quality_status, 'unverified') != 'disabled') AS personalPracticedCount,
        (SELECT COUNT(*) FROM exams WHERE course_id = ? AND user_id = ? AND mode NOT IN ('type_drill', 'specialty_drill')) AS examCount,
        (SELECT COUNT(*) FROM knowledge_points WHERE course_id = ?) AS kpCount,
        (SELECT COUNT(*) FROM user_courses WHERE course_id = ? AND shelf_status = 'active') AS memberCount
    `)
    .get(
      courseId,
      ...matVis.params,
      courseId,
      courseId,
      user.id,
      courseId,
      courseId,
      user.id,
      courseId,
      courseId,
      courseId,
      courseId,
      courseId,
      courseId,
      user.id,
      user.id,
      courseId,
      courseId,
      user.id,
      courseId,
      courseId
    ) as Record<string, number>;

  const eff = getEffectiveCourseConfigForUser(user.id, row);
  const manageable = canManageCourse(user, row);
  const creatorRow = row.creator_user_id
    ? (db.prepare('SELECT display_name, username FROM users WHERE id = ?').get(row.creator_user_id) as
        | { display_name?: string; username?: string }
        | undefined)
    : undefined;

  const personalPracticedCount = Number(counts.personalPracticedCount || 0);
  const inScopeAccessibleCount = Number(counts.inScopeAccessibleCount || 0);
  const personalUnpracticedCount = Math.max(0, inScopeAccessibleCount - personalPracticedCount);

  return {
    id: courseId,
    name: String(row.name),
    description: String(row.description || ''),
    school: String(row.school || ''),
    major: String(row.major || ''),
    semester: String(row.semester || ''),
    textbookName: String(row.textbook_name || ''),
    textbookEdition: String(row.textbook_edition || ''),
    instructor: String(row.instructor || ''),
    category: String(row.category || '专业核心'),
    visibility: (row.visibility || 'public') as CourseVisibility,
    creatorUserId: row.creator_user_id || null,
    creatorName: creatorRow?.display_name || creatorRow?.username || '平台教研组',
    inviteCode: manageable ? row.invite_code || null : null,
    publishStatus: (row.publish_status || 'published') as CoursePublishStatus,
    publishReviewNote: String(row.publish_review_note || ''),
    forkedFromCourseId: row.forked_from_course_id || null,
    examDate: eff.examDate,
    courseDefaultExamDate: String(row.exam_date || ''),
    targetScore: eff.targetScore,
    examScopeSummary: eff.examScopeSummary,
    examBlueprint: eff.examBlueprint,
    shelfStatus: eff.shelfStatus || undefined,
    inShelf: eff.inShelf,
    isPinned: eff.isPinned,
    sortOrder: eff.sortOrder,
    priority: eff.priority,
    customExamDate: eff.customExamDate,
    customScopeSummary: eff.customScopeSummary,
    canManage: manageable,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    stats: {
      materialCount: Number(counts.materialCount || 0),
      chapterCount: Number(counts.chapterCount || 0),
      questionCount: Number(counts.questionCount || 0),
      publicQuestionCount: Number(counts.publicQuestionCount || 0),
      privateQuestionCount: Number(counts.privateQuestionCount || 0),
      pastExamQuestionCount: Number(counts.pastExamQuestionCount || 0),
      aiQuestionCount: Number(counts.aiQuestionCount || 0),
      humanVerifiedQuestionCount: Number(counts.humanVerifiedQuestionCount || 0),
      unverifiedQuestionCount: Number(counts.unverifiedQuestionCount || 0),
      templateCount: Number(counts.templateCount || 0),
      personalPracticedCount,
      personalUnpracticedCount,
      examCount: Number(counts.examCount || 0),
      kpCount: Number(counts.kpCount || 0),
      memberCount: Number(counts.memberCount || 0),
    },
  };
}

export function listShelfCoursesForUser(user: AuthUser, includeArchived = false, strictShelf = true): Course[] {
  const hasShelfRows = Boolean(
    db.prepare('SELECT 1 FROM user_courses WHERE user_id = ? LIMIT 1').get(user.id)
  );
  if (!strictShelf && !hasShelfRows) {
    // Legacy compatibility for API callers that do not pass shelfOnly=1 before joining a course
    const pubRows = db
      .prepare("SELECT * FROM courses WHERE visibility = 'public' ORDER BY updated_at DESC")
      .all() as unknown as CourseRow[];
    return pubRows.filter((r) => canAccessCourse(user, r)).map((r) => serializeCourseForUser(r, user));
  }

  const statusClause = includeArchived ? "uc.shelf_status IN ('active', 'archived')" : "uc.shelf_status = 'active'";
  const rows = db
    .prepare(`
      SELECT c.*
      FROM user_courses uc
      JOIN courses c ON uc.course_id = c.id
      WHERE uc.user_id = ? AND ${statusClause}
      ORDER BY CASE uc.shelf_status WHEN 'active' THEN 0 ELSE 1 END,
               uc.is_pinned DESC, uc.sort_order ASC,
               CASE WHEN COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) = '' THEN 1 ELSE 0 END,
               COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) ASC,
               c.updated_at DESC
    `)
    .all(user.id) as unknown as CourseRow[];

  return rows.filter((r) => canAccessCourse(user, r)).map((r) => serializeCourseForUser(r, user));
}

export interface LibrarySearchFilter {
  q?: string;
  school?: string;
  major?: string;
  semester?: string;
  textbook?: string;
  category?: string;
  visibility?: string;
  onlyMine?: boolean;
}

export function searchCourseLibrary(user: AuthUser, filter: LibrarySearchFilter) {
  const allRows = db.prepare('SELECT * FROM courses ORDER BY updated_at DESC').all() as unknown as CourseRow[];
  const accessible = allRows.filter((r) => canAccessCourse(user, r));

  // Build facets from all accessible courses so dropdown filters remain rich
  const schools = Array.from(new Set(accessible.map((r) => String(r.school || '').trim()).filter(Boolean))).sort();
  const majors = Array.from(new Set(accessible.map((r) => String(r.major || '').trim()).filter(Boolean))).sort();
  const semesters = Array.from(new Set(accessible.map((r) => String(r.semester || '').trim()).filter(Boolean))).sort();
  const categories = Array.from(new Set(accessible.map((r) => String(r.category || '').trim()).filter(Boolean))).sort();
  const textbooks = Array.from(
    new Set(
      accessible
        .map((r) => [r.textbook_name, r.textbook_edition].filter(Boolean).join(' ').trim())
        .filter(Boolean)
    )
  ).sort();

  const qLower = (filter.q || '').trim().toLowerCase();
  const schoolF = (filter.school || '').trim().toLowerCase();
  const majorF = (filter.major || '').trim().toLowerCase();
  const semF = (filter.semester || '').trim().toLowerCase();
  const tbF = (filter.textbook || '').trim().toLowerCase();
  const catF = (filter.category || '').trim().toLowerCase();
  const visF = (filter.visibility || '').trim().toLowerCase();

  const filtered = accessible.filter((r) => {
    if (filter.onlyMine && r.creator_user_id !== user.id) return false;
    if (schoolF && schoolF !== 'all' && String(r.school || '').toLowerCase() !== schoolF) return false;
    if (majorF && majorF !== 'all' && String(r.major || '').toLowerCase() !== majorF) return false;
    if (semF && semF !== 'all' && String(r.semester || '').toLowerCase() !== semF) return false;
    if (catF && catF !== 'all' && String(r.category || '').toLowerCase() !== catF) return false;
    if (visF && visF !== 'all' && String(r.visibility || 'public').toLowerCase() !== visF) return false;
    if (tbF && tbF !== 'all') {
      const tbText = `${r.textbook_name || ''} ${r.textbook_edition || ''}`.toLowerCase();
      if (!tbText.includes(tbF)) return false;
    }
    if (qLower) {
      const hay = [
        r.name,
        r.description,
        r.school,
        r.major,
        r.semester,
        r.textbook_name,
        r.textbook_edition,
        r.instructor,
        r.category,
        r.exam_scope_summary,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  return {
    courses: filtered.map((r) => serializeCourseForUser(r, user)),
    facets: { schools, majors, semesters, categories, textbooks },
    totalAccessible: accessible.length,
  };
}

export function getCoursePreviewForUser(user: AuthUser, courseId: string) {
  const row = assertCourseAccess(user, courseId);
  const course = serializeCourseForUser(row, user);
  const chapters = db
    .prepare('SELECT id, idx, title, start_page, CASE WHEN length(guide_markdown) > 20 THEN 1 ELSE 0 END AS has_guide FROM chapters WHERE course_id = ? ORDER BY idx ASC')
    .all(courseId) as Array<Record<string, unknown>>;
  const kps = db
    .prepare("SELECT id, name, importance, scope_status, category FROM knowledge_points WHERE course_id = ? ORDER BY CASE importance WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, name ASC LIMIT 60")
    .all(courseId) as Array<Record<string, unknown>>;
  const matVis = materialVisibilitySql('', user.id);
  const materials = db
    .prepare(`SELECT id, title, category, file_type, char_count, visibility, created_at FROM materials WHERE course_id = ? AND ${matVis.clause} ORDER BY created_at DESC LIMIT 30`)
    .all(courseId, ...matVis.params) as Array<Record<string, unknown>>;

  return {
    course,
    chapters: chapters.map((c) => ({
      id: String(c.id),
      idx: Number(c.idx),
      title: String(c.title),
      startPage: Number(c.start_page || 1),
      hasGuide: Boolean(c.has_guide),
    })),
    knowledgePoints: kps.map((k) => ({
      id: String(k.id),
      name: String(k.name),
      importance: String(k.importance || 'medium'),
      scopeStatus: String(k.scope_status || 'normal'),
      category: String(k.category || 'concept'),
    })),
    materials: materials.map((m) => ({
      id: String(m.id),
      title: String(m.title),
      category: String(m.category),
      fileType: String(m.file_type || 'text'),
      charCount: Number(m.char_count || 0),
      visibility: String(m.visibility || 'course_shared'),
      createdAt: String(m.created_at),
    })),
  };
}

export interface CreateCourseInput {
  name: string;
  description?: string;
  examDate?: string;
  targetScore?: number;
  examScopeSummary?: string;
  examBlueprint?: ExamBlueprint;
  school?: string;
  major?: string;
  semester?: string;
  textbookName?: string;
  textbookEdition?: string;
  instructor?: string;
  category?: string;
  visibility?: CourseVisibility;
}

export function createCourseForUser(user: AuthUser, input: CreateCourseInput): Course {
  const cleanName = (input.name || '').trim();
  if (!cleanName) {
    throw new HttpError(400, '请填写课程名称', 'VALIDATION_ERROR');
  }

  // Students can create private or invite courses directly; requesting public/school directly is forbidden (must submit publish review)
  const requestedVis = input.visibility;
  let visibility: CourseVisibility;
  let publishStatus: CoursePublishStatus;
  if (user.role === 'admin') {
    visibility =
      requestedVis === 'school' || requestedVis === 'private' || requestedVis === 'invite' || requestedVis === 'public'
        ? requestedVis
        : 'public';
    publishStatus = visibility === 'private' ? 'private' : 'published';
  } else {
    if (requestedVis === 'public' || requestedVis === 'school') {
      throw new HttpError(403, '普通用户不可直接创建公共或校级课程，请先创建私人课程再申请发布审核', 'FORBIDDEN');
    }
    visibility = requestedVis === 'invite' ? 'invite' : 'private';
    publishStatus = 'private';
  }

  const id = uid();
  const now = nowIso();
  const bp = input.examBlueprint || DEFAULT_BLUEPRINT;
  const inviteCode = visibility === 'invite' ? generateInviteCode() : null;
  const targetScore = typeof input.targetScore === 'number' ? Math.max(60, Math.min(100, Math.round(input.targetScore))) : 88;
  const school = (input.school ?? user.school ?? '').trim();
  const major = (input.major ?? user.major ?? '').trim();

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO courses (
        id, name, description, school, major, semester, textbook_name, textbook_edition,
        instructor, category, visibility, creator_user_id, invite_code, publish_status,
        exam_date, target_score, exam_scope_summary, exam_blueprint, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      cleanName,
      (input.description || '').trim(),
      school,
      major,
      (input.semester || '').trim(),
      (input.textbookName || '').trim(),
      (input.textbookEdition || '').trim(),
      (input.instructor || '').trim(),
      (input.category || '专业核心').trim() || '专业核心',
      visibility,
      user.id,
      inviteCode,
      publishStatus,
      (input.examDate || '').trim(),
      targetScore,
      (input.examScopeSummary || '').trim(),
      JSON.stringify(bp),
      now,
      now
    );

    db.prepare(`
      INSERT OR IGNORE INTO course_members (course_id, user_id, member_role, joined_via, created_at)
      VALUES (?, ?, 'owner', 'owner', ?)
    `).run(id, user.id, now);

    const maxOrder = (
      db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM user_courses WHERE user_id = ?').get(user.id) as { m: number }
    ).m;
    db.prepare(`
      INSERT OR REPLACE INTO user_courses
        (user_id, course_id, shelf_status, is_pinned, sort_order, custom_exam_date, target_score, priority, joined_at, updated_at)
      VALUES (?, ?, 'active', 0, ?, '', ?, 3, ?, ?)
    `).run(user.id, id, maxOrder + 1, targetScore, now, now);
  });

  const created = getCourseRowById(id)!;
  return serializeCourseForUser(created, user);
}

export function updateCourseForUser(user: AuthUser, courseId: string, body: Record<string, unknown>): Course {
  const existing = assertCourseManage(user, courseId);

  let nextVisibility = existing.visibility;
  let nextPublishStatus = existing.publish_status;
  let nextInviteCode = existing.invite_code;

  if (typeof body.visibility === 'string' && ['public', 'school', 'private', 'invite'].includes(body.visibility)) {
    const reqVis = body.visibility as CourseVisibility;
    if (user.role === 'admin') {
      nextVisibility = reqVis;
      nextPublishStatus = reqVis === 'private' ? 'private' : 'published';
    } else if (reqVis === 'private' || reqVis === 'invite') {
      nextVisibility = reqVis;
    }
  }
  if (nextVisibility === 'invite' && !nextInviteCode) {
    nextInviteCode = generateInviteCode();
  }
  if (body.regenerateInviteCode === true) {
    nextInviteCode = generateInviteCode();
  }

  db.prepare(`
    UPDATE courses
    SET name = ?, description = ?, school = ?, major = ?, semester = ?,
        textbook_name = ?, textbook_edition = ?, instructor = ?, category = ?,
        visibility = ?, invite_code = ?, publish_status = ?,
        exam_date = ?, exam_blueprint = ?, target_score = ?, exam_scope_summary = ?, updated_at = ?
    WHERE id = ?
  `).run(
    typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name,
    typeof body.description === 'string' ? body.description.trim() : existing.description,
    typeof body.school === 'string' ? body.school.trim() : existing.school,
    typeof body.major === 'string' ? body.major.trim() : existing.major,
    typeof body.semester === 'string' ? body.semester.trim() : existing.semester,
    typeof body.textbookName === 'string' ? body.textbookName.trim() : existing.textbook_name,
    typeof body.textbookEdition === 'string' ? body.textbookEdition.trim() : existing.textbook_edition,
    typeof body.instructor === 'string' ? body.instructor.trim() : existing.instructor,
    typeof body.category === 'string' && body.category.trim() ? body.category.trim() : existing.category,
    nextVisibility,
    nextInviteCode,
    nextPublishStatus,
    typeof body.examDate === 'string' ? body.examDate.trim() : existing.exam_date,
    body.examBlueprint !== undefined ? JSON.stringify(body.examBlueprint) : existing.exam_blueprint,
    typeof body.targetScore === 'number'
      ? Math.max(60, Math.min(100, Math.round(body.targetScore)))
      : Number(existing.target_score || 88),
    typeof body.examScopeSummary === 'string' ? body.examScopeSummary.trim() : existing.exam_scope_summary,
    nowIso(),
    courseId
  );

  return serializeCourseForUser(getCourseRowById(courseId)!, user);
}

export function joinCourseToShelf(user: AuthUser, courseId: string): Course {
  const course = assertCourseAccess(user, courseId);
  const now = nowIso();
  const existing = db
    .prepare('SELECT * FROM user_courses WHERE user_id = ? AND course_id = ?')
    .get(user.id, courseId) as Record<string, unknown> | undefined;

  withDbRetry(() => {
    if (existing) {
      db.prepare("UPDATE user_courses SET shelf_status = 'active', updated_at = ? WHERE user_id = ? AND course_id = ?").run(
        now,
        user.id,
        courseId
      );
    } else {
      const maxOrder = (
        db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM user_courses WHERE user_id = ?').get(user.id) as { m: number }
      ).m;
      const goal = db
        .prepare('SELECT target_score FROM user_course_goals WHERE user_id = ? AND course_id = ?')
        .get(user.id, courseId) as { target_score: number } | undefined;
      db.prepare(`
        INSERT INTO user_courses
          (user_id, course_id, shelf_status, is_pinned, sort_order, custom_exam_date, target_score, priority, joined_at, updated_at)
        VALUES (?, ?, 'active', 0, ?, '', ?, 3, ?, ?)
      `).run(user.id, courseId, maxOrder + 1, goal ? Number(goal.target_score) : null, now, now);
    }
  });

  return serializeCourseForUser(course, user);
}

export function joinCourseByInviteCode(user: AuthUser, inviteCode: string): Course {
  const clean = (inviteCode || '').trim().toUpperCase();
  if (!clean) {
    throw new HttpError(400, '请输入课程邀请码', 'VALIDATION_ERROR');
  }
  const course = db
    .prepare('SELECT * FROM courses WHERE upper(invite_code) = ?')
    .get(clean) as CourseRow | undefined;
  if (!course) {
    throw new HttpError(404, '邀请码无效或课程不存在', 'NOT_FOUND');
  }

  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      INSERT OR IGNORE INTO course_members (course_id, user_id, member_role, joined_via, created_at)
      VALUES (?, ?, 'member', 'invite_code', ?)
    `).run(course.id, user.id, now);
  });

  return joinCourseToShelf(user, course.id);
}

/**
 * Remove course from user's shelf ONLY (sets shelf_status = 'removed').
 * Preserves 100% of historical attempts, mistakes, mastery, notes, and exams!
 */
export function removeCourseFromShelf(user: AuthUser, courseId: string): { ok: true; courseId: string; shelfStatus: 'removed' } {
  const now = nowIso();
  const exists = db.prepare('SELECT 1 FROM user_courses WHERE user_id = ? AND course_id = ?').get(user.id, courseId);
  withDbRetry(() => {
    if (exists) {
      db.prepare("UPDATE user_courses SET shelf_status = 'removed', is_pinned = 0, updated_at = ? WHERE user_id = ? AND course_id = ?").run(
        now,
        user.id,
        courseId
      );
    } else {
      db.prepare(`
        INSERT INTO user_courses
          (user_id, course_id, shelf_status, is_pinned, sort_order, custom_exam_date, target_score, priority, joined_at, updated_at)
        VALUES (?, ?, 'removed', 0, 999, '', NULL, 3, ?, ?)
      `).run(user.id, courseId, now, now);
    }
  });
  return { ok: true, courseId, shelfStatus: 'removed' };
}

export function updateShelfPreference(
  user: AuthUser,
  courseId: string,
  patch: {
    shelfStatus?: ShelfStatus;
    isPinned?: boolean;
    sortOrder?: number;
    customExamDate?: string;
    targetScore?: number | null;
    priority?: number;
    customScopeSummary?: string;
    customBlueprint?: ExamBlueprint | null;
  }
): Course {
  const course = assertCourseAccess(user, courseId);
  const now = nowIso();

  // Ensure shelf row exists first
  const existing = db
    .prepare('SELECT * FROM user_courses WHERE user_id = ? AND course_id = ?')
    .get(user.id, courseId) as Record<string, unknown> | undefined;

  if (!existing) {
    joinCourseToShelf(user, courseId);
  }

  const cur = db
    .prepare('SELECT * FROM user_courses WHERE user_id = ? AND course_id = ?')
    .get(user.id, courseId) as Record<string, unknown>;

  const nextStatus: ShelfStatus =
    patch.shelfStatus === 'active' || patch.shelfStatus === 'archived' || patch.shelfStatus === 'removed'
      ? patch.shelfStatus
      : (String(cur.shelf_status || 'active') as ShelfStatus);
  const nextPinned = typeof patch.isPinned === 'boolean' ? (patch.isPinned ? 1 : 0) : Number(cur.is_pinned || 0);
  const nextSort = typeof patch.sortOrder === 'number' && Number.isFinite(patch.sortOrder) ? Math.round(patch.sortOrder) : Number(cur.sort_order || 0);
  const nextExamDate = patch.customExamDate !== undefined ? String(patch.customExamDate || '').trim() : String(cur.custom_exam_date || '');
  const nextTargetScore =
    patch.targetScore === null
      ? null
      : typeof patch.targetScore === 'number' && Number.isFinite(patch.targetScore)
        ? Math.max(60, Math.min(100, Math.round(patch.targetScore)))
        : cur.target_score === null || cur.target_score === undefined
          ? null
          : Number(cur.target_score);
  const nextPriority =
    typeof patch.priority === 'number' && Number.isFinite(patch.priority)
      ? Math.max(1, Math.min(5, Math.round(patch.priority)))
      : Number(cur.priority || 3);
  const nextScope =
    patch.customScopeSummary !== undefined ? String(patch.customScopeSummary || '').trim() : String(cur.custom_scope_summary || '');
  const nextBpJson =
    patch.customBlueprint === null
      ? ''
      : patch.customBlueprint !== undefined
        ? JSON.stringify(patch.customBlueprint)
        : String(cur.custom_blueprint_json || '');

  withDbRetry(() => {
    db.prepare(`
      UPDATE user_courses
      SET shelf_status = ?, is_pinned = ?, sort_order = ?, custom_exam_date = ?, target_score = ?,
          priority = ?, custom_scope_summary = ?, custom_blueprint_json = ?, updated_at = ?
      WHERE user_id = ? AND course_id = ?
    `).run(nextStatus, nextPinned, nextSort, nextExamDate, nextTargetScore, nextPriority, nextScope, nextBpJson, now, user.id, courseId);

    if (nextTargetScore !== null) {
      db.prepare(`
        INSERT INTO user_course_goals (user_id, course_id, target_score, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, course_id) DO UPDATE SET target_score = excluded.target_score, updated_at = excluded.updated_at
      `).run(user.id, courseId, nextTargetScore, now);
    }
  });

  return serializeCourseForUser(course, user);
}

export function reorderUserShelf(user: AuthUser, courseIds: string[]): { ok: true } {
  const now = nowIso();
  runInTransaction(() => {
    const stmt = db.prepare('UPDATE user_courses SET sort_order = ?, updated_at = ? WHERE user_id = ? AND course_id = ?');
    courseIds.forEach((cid, idx) => {
      stmt.run(idx, now, user.id, cid);
    });
  });
  return { ok: true };
}

/**
 * Copy/fork an accessible course into a new independent personal private course
 * (copies syllabus, chapters, KPs, scope rules, specialty modules & public questions; NEVER copies anyone's private materials/attempts/notes!).
 */
export function forkCourseForUser(
  user: AuthUser,
  sourceCourseId: string,
  overrides?: { name?: string; school?: string; major?: string; semester?: string; examDate?: string }
): Course {
  const src = assertCourseAccess(user, sourceCourseId);
  const newCourseId = uid();
  const now = nowIso();
  const newName = (overrides?.name || `${src.name}（个人版）`).trim();

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO courses (
        id, name, description, school, major, semester, textbook_name, textbook_edition,
        instructor, category, visibility, creator_user_id, invite_code, publish_status,
        forked_from_course_id, exam_date, target_score, exam_scope_summary, exam_blueprint, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'private', ?, NULL, 'private', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newCourseId,
      newName,
      src.description,
      (overrides?.school ?? user.school ?? src.school ?? '').trim(),
      (overrides?.major ?? user.major ?? src.major ?? '').trim(),
      (overrides?.semester ?? src.semester ?? '').trim(),
      src.textbook_name,
      src.textbook_edition,
      src.instructor,
      src.category,
      user.id,
      src.id,
      (overrides?.examDate ?? src.exam_date ?? '').trim(),
      Number(src.target_score || 88),
      src.exam_scope_summary,
      src.exam_blueprint,
      now,
      now
    );

    // Copy chapters (mapping old -> new id)
    const chMap = new Map<string, string>();
    const chapters = db.prepare('SELECT * FROM chapters WHERE course_id = ? ORDER BY idx ASC').all(src.id) as Array<Record<string, unknown>>;
    const insCh = db.prepare(`
      INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, start_page, updated_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, ?)
    `);
    for (const ch of chapters) {
      const nid = uid();
      chMap.set(String(ch.id), nid);
      insCh.run(
        nid,
        newCourseId,
        Number(ch.idx || 0),
        String(ch.title || ''),
        String(ch.content || ''),
        String(ch.summary || ''),
        String(ch.guide_markdown || ''),
        Number(ch.start_page || 1),
        now
      );
    }

    // Copy KPs (mapping old -> new id, zeroing personal progress)
    const kpMap = new Map<string, string>();
    const kps = db.prepare('SELECT * FROM knowledge_points WHERE course_id = ?').all(src.id) as Array<Record<string, unknown>>;
    const insKp = db.prepare(`
      INSERT INTO knowledge_points
        (id, course_id, chapter_id, name, importance, category, summary, formulas, aliases_json, scope_status, allowed_types_json, textbook_ref, mastery_level, mastery_status, practiced_count, wrong_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unlearned', 0, 0, ?)
    `);
    for (const kp of kps) {
      const nid = uid();
      kpMap.set(String(kp.id), nid);
      const mappedCh = kp.chapter_id ? chMap.get(String(kp.chapter_id)) || null : null;
      insKp.run(
        nid,
        newCourseId,
        mappedCh,
        String(kp.name || ''),
        String(kp.importance || 'medium'),
        String(kp.category || 'concept'),
        String(kp.summary || ''),
        String(kp.formulas || ''),
        String(kp.aliases_json || '[]'),
        String(kp.scope_status || 'normal'),
        String(kp.allowed_types_json || '[]'),
        String(kp.textbook_ref || ''),
        now
      );
    }

    // Copy scope rules
    const rules = db.prepare('SELECT * FROM exam_scope_rules WHERE course_id = ?').all(src.id) as Array<Record<string, unknown>>;
    const insRule = db.prepare(`
      INSERT INTO exam_scope_rules
        (id, course_id, target_type, target_id, target_label, scope_status, allowed_types_json, excluded_types_json, source_priority, source_label, conflict_sources_json, confirmed, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rules) {
      const tid =
        r.target_type === 'chapter' && r.target_id
          ? chMap.get(String(r.target_id)) || null
          : r.target_type === 'kp' && r.target_id
            ? kpMap.get(String(r.target_id)) || null
            : r.target_id
              ? String(r.target_id)
              : null;
      insRule.run(
        uid(),
        newCourseId,
        String(r.target_type || 'chapter'),
        tid,
        String(r.target_label || ''),
        String(r.scope_status || 'normal'),
        String(r.allowed_types_json || '[]'),
        String(r.excluded_types_json || '[]'),
        Number(r.source_priority || 5),
        String(r.source_label || '复制自课程库'),
        String(r.conflict_sources_json || '[]'),
        Number(r.confirmed ?? 1),
        String(r.notes || ''),
        now
      );
    }

    // Copy ONLY public shared questions (NEVER private questions or personal attempts!)
    const pubQs = db
      .prepare("SELECT * FROM questions WHERE course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public'")
      .all(src.id) as Array<Record<string, unknown>>;
    const insQ = db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
        explanation, knowledge_points_json, tags_json, verified_status, verify_note,
        scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
        reference_diagram_code, code_verification_status, specialty_tag, concise_answer,
        keywords_json, memory_tip, textbook_ref, stem_hash, owner_user_id, visibility, creator_user_id, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'private', ?, ?)
    `);
    const insLink = db.prepare(`
      INSERT OR IGNORE INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const q of pubQs) {
      const nqid = uid();
      const mappedCh = q.chapter_id ? chMap.get(String(q.chapter_id)) || null : null;
      insQ.run(
        nqid,
        newCourseId,
        mappedCh,
        String(q.source || 'generated'),
        String(q.type || 'single_choice'),
        String(q.difficulty || 'medium'),
        String(q.stem || ''),
        String(q.options_json || '[]'),
        String(q.answer || ''),
        String(q.rubric_json || '[]'),
        String(q.explanation || ''),
        String(q.knowledge_points_json || '[]'),
        String(q.tags_json || '[]'),
        String(q.verified_status || 'unverified'),
        String(q.verify_note || ''),
        String(q.scope_status || 'in_scope'),
        Number(q.is_ai_generated || 0),
        String(q.source_basis || ''),
        String(q.common_mistake || ''),
        String(q.sub_questions_json || '[]'),
        String(q.reference_diagram_code || ''),
        String(q.code_verification_status || 'not_applicable'),
        String(q.specialty_tag || ''),
        String(q.concise_answer || ''),
        String(q.keywords_json || '[]'),
        String(q.memory_tip || ''),
        String(q.textbook_ref || ''),
        String(q.stem_hash || ''),
        user.id,
        user.id,
        now
      );
      const qLinks = db
        .prepare("SELECT kp_id, confidence, match_method, status FROM question_knowledge_points WHERE question_id = ? AND status != 'rejected'")
        .all(String(q.id)) as Array<{ kp_id: string; confidence: number; match_method: string; status: string }>;
      for (const l of qLinks) {
        const mappedKp = kpMap.get(l.kp_id);
        if (mappedKp) {
          insLink.run(nqid, mappedKp, l.confidence, l.match_method, l.status, now, now);
        }
      }
    }

    // Copy custom specialty modules
    const specs = db.prepare('SELECT * FROM course_specialty_modules WHERE course_id = ?').all(src.id) as Array<Record<string, unknown>>;
    const insSpec = db.prepare(`
      INSERT INTO course_specialty_modules
        (id, course_id, group_name, title, badge, scope_status, allowed_types_json, kp_ids_json, match_keywords_json, core_formulas, solving_steps_json, common_mistakes_json, sort_order, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of specs) {
      const oldKpIds = safeJsonParse<string[]>(String(s.kp_ids_json || '[]'), []);
      const mappedKpIds = oldKpIds.map((id) => kpMap.get(id)).filter((x): x is string => Boolean(x));
      insSpec.run(
        uid(),
        newCourseId,
        String(s.group_name || '自定义专项'),
        String(s.title || ''),
        String(s.badge || '专项训练'),
        String(s.scope_status || 'must_exam'),
        String(s.allowed_types_json || '[]'),
        JSON.stringify(mappedKpIds),
        String(s.match_keywords_json || '[]'),
        String(s.core_formulas || ''),
        String(s.solving_steps_json || '[]'),
        String(s.common_mistakes_json || '[]'),
        Number(s.sort_order || 0),
        user.id,
        now,
        now
      );
    }

    // Add owner membership & shelf
    db.prepare(`
      INSERT OR IGNORE INTO course_members (course_id, user_id, member_role, joined_via, created_at)
      VALUES (?, ?, 'owner', 'owner', ?)
    `).run(newCourseId, user.id, now);
    const maxOrder = (
      db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM user_courses WHERE user_id = ?').get(user.id) as { m: number }
    ).m;
    db.prepare(`
      INSERT INTO user_courses
        (user_id, course_id, shelf_status, is_pinned, sort_order, custom_exam_date, target_score, priority, joined_at, updated_at)
      VALUES (?, ?, 'active', 0, ?, '', ?, 3, ?, ?)
    `).run(user.id, newCourseId, maxOrder + 1, Number(src.target_score || 88), now, now);
  });

  return serializeCourseForUser(getCourseRowById(newCourseId)!, user);
}

export function requestPublishCourseToLibrary(
  user: AuthUser,
  courseId: string,
  payload?: { school?: string; major?: string; semester?: string; textbookName?: string; textbookEdition?: string; note?: string }
) {
  const course = assertCourseManage(user, courseId);
  if (course.visibility === 'public' && course.publish_status === 'published') {
    return { ok: true, publishStatus: 'published', message: '该课程已在公共课程图书馆中' };
  }
  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      UPDATE courses
      SET school = COALESCE(NULLIF(?, ''), school),
          major = COALESCE(NULLIF(?, ''), major),
          semester = COALESCE(NULLIF(?, ''), semester),
          textbook_name = COALESCE(NULLIF(?, ''), textbook_name),
          textbook_edition = COALESCE(NULLIF(?, ''), textbook_edition),
          publish_status = 'pending_review',
          publish_review_note = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      (payload?.school || '').trim(),
      (payload?.major || '').trim(),
      (payload?.semester || '').trim(),
      (payload?.textbookName || '').trim(),
      (payload?.textbookEdition || '').trim(),
      (payload?.note || '').trim(),
      now,
      courseId
    );
  });
  return { ok: true, publishStatus: 'pending_review', message: '已提交至管理员审核，审核通过后将发布到课程图书馆' };
}

export function reviewCoursePublishRequest(
  admin: AuthUser,
  courseId: string,
  decision: 'approve' | 'reject',
  options?: { targetVisibility?: 'public' | 'school'; note?: string }
) {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅管理员可审核课程发布申请', 'FORBIDDEN');
  }
  const course = getCourseRowById(courseId);
  if (!course) throw new HttpError(404, '课程不存在', 'NOT_FOUND');

  const now = nowIso();
  if (decision === 'approve') {
    const nextVis: CourseVisibility = options?.targetVisibility === 'school' ? 'school' : 'public';
    runInTransaction(() => {
      db.prepare(`
        UPDATE courses
        SET visibility = ?, publish_status = 'published', publish_review_note = ?, updated_at = ?
        WHERE id = ?
      `).run(nextVis, (options?.note || '审核通过').trim(), now, courseId);

      // Promote creator's course materials & creator's course questions cleanly if they were private in this personal course
      db.prepare(`
        UPDATE materials SET visibility = 'course_shared', owner_user_id = NULL
        WHERE course_id = ? AND owner_user_id = ?
      `).run(courseId, course.creator_user_id || '');

      db.prepare(`
        UPDATE questions SET visibility = 'public', owner_user_id = NULL
        WHERE course_id = ? AND owner_user_id = ? AND COALESCE(is_ai_generated, 0) = 0
      `).run(courseId, course.creator_user_id || '');
    });
    return { ok: true, publishStatus: 'published', visibility: nextVis };
  }

  db.prepare(`
    UPDATE courses SET publish_status = 'rejected', publish_review_note = ?, updated_at = ? WHERE id = ?
  `).run((options?.note || '暂未通过审核').trim(), now, courseId);
  return { ok: true, publishStatus: 'rejected', visibility: course.visibility };
}

export function listCourseMembersForManager(user: AuthUser, courseId: string) {
  assertCourseManage(user, courseId);
  const rows = db
    .prepare(`
      SELECT cm.user_id, cm.member_role, cm.joined_via, cm.created_at,
             u.username, u.display_name, u.role AS user_role, COALESCE(u.school, '') AS school, COALESCE(u.major, '') AS major,
             uc.shelf_status
      FROM course_members cm
      JOIN users u ON cm.user_id = u.id
      LEFT JOIN user_courses uc ON uc.course_id = cm.course_id AND uc.user_id = cm.user_id
      WHERE cm.course_id = ?
      ORDER BY CASE cm.member_role WHEN 'owner' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END, cm.created_at ASC
    `)
    .all(courseId) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    userId: String(r.user_id),
    username: String(r.username),
    displayName: String(r.display_name),
    userRole: String(r.user_role),
    school: String(r.school || ''),
    major: String(r.major || ''),
    memberRole: String(r.member_role),
    joinedVia: String(r.joined_via),
    shelfStatus: r.shelf_status ? String(r.shelf_status) : null,
    createdAt: String(r.created_at),
  }));
}

export function addCourseMemberByManager(
  user: AuthUser,
  courseId: string,
  targetUserId: string,
  memberRole: 'member' | 'editor' = 'member'
) {
  assertCourseManage(user, courseId);
  const target = db.prepare('SELECT id FROM users WHERE id = ?').get(targetUserId);
  if (!target) throw new HttpError(404, '目标用户不存在', 'NOT_FOUND');
  const now = nowIso();
  const safeRole = memberRole === 'editor' ? 'editor' : 'member';
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO course_members (course_id, user_id, member_role, joined_via, created_at)
      VALUES (?, ?, ?, 'admin', ?)
      ON CONFLICT(course_id, user_id) DO UPDATE SET member_role = excluded.member_role
    `).run(courseId, targetUserId, safeRole, now);
  });
  return { ok: true };
}

export function removeCourseMemberByManager(user: AuthUser, courseId: string, targetUserId: string) {
  const course = assertCourseManage(user, courseId);
  if (course.creator_user_id === targetUserId) {
    throw new HttpError(400, '不能移除课程创建者', 'VALIDATION_ERROR');
  }
  withDbRetry(() => {
    db.prepare('DELETE FROM course_members WHERE course_id = ? AND user_id = ?').run(courseId, targetUserId);
  });
  return { ok: true };
}

export function getAdminCoursesOverview(admin: AuthUser) {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可访问全站课程后台', 'FORBIDDEN');

  const courses = db.prepare('SELECT * FROM courses ORDER BY updated_at DESC').all() as unknown as CourseRow[];

  const aiByCourseRows = db
    .prepare(`
      SELECT course_id,
             COUNT(*) AS calls,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN currency = 'CNY' THEN estimated_cost ELSE 0 END), 0) AS cost_cny,
             COALESCE(SUM(CASE WHEN currency = 'USD' THEN estimated_cost ELSE 0 END), 0) AS cost_usd
      FROM ai_usage_logs
      WHERE course_id IS NOT NULL AND course_id != ''
      GROUP BY course_id
    `)
    .all() as Array<Record<string, unknown>>;
  const aiByCourse = new Map(
    aiByCourseRows.map((r) => [
      String(r.course_id),
      {
        calls: Number(r.calls || 0),
        totalTokens: Number(r.total_tokens || 0),
        costCny: Number(r.cost_cny || 0),
        costUsd: Number(r.cost_usd || 0),
      },
    ])
  );

  const aiByUserRows = db
    .prepare(`
      SELECT u.id AS user_id, u.username, u.display_name, COALESCE(u.school, '') AS school, u.role,
             COUNT(l.id) AS calls,
             COALESCE(SUM(l.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN l.currency = 'CNY' THEN l.estimated_cost ELSE 0 END), 0) AS cost_cny,
             COALESCE(SUM(CASE WHEN l.currency = 'USD' THEN l.estimated_cost ELSE 0 END), 0) AS cost_usd,
             (SELECT COUNT(*) FROM user_courses uc WHERE uc.user_id = u.id AND uc.shelf_status = 'active') AS active_course_count
      FROM users u
      LEFT JOIN ai_usage_logs l ON l.user_id = u.id
      GROUP BY u.id
      ORDER BY total_tokens DESC, u.created_at ASC
    `)
    .all() as Array<Record<string, unknown>>;

  const courseRows = courses.map((c) => {
    const serialized = serializeCourseForUser(c, admin);
    const ai = aiByCourse.get(c.id) || { calls: 0, totalTokens: 0, costCny: 0, costUsd: 0 };
    return {
      ...serialized,
      aiUsage: ai,
    };
  });

  const pendingPublishCourses = courseRows.filter((c) => c.publishStatus === 'pending_review');

  const pendingShareRows = db
    .prepare(`
      SELECT q.id, q.course_id, c.name AS course_name, q.type, q.difficulty, q.stem, q.options_json,
             q.answer, q.explanation, q.source, q.source_basis, q.generation_model, q.is_ai_generated,
             q.creator_user_id, u.username AS creator_username, u.display_name AS creator_name,
             q.share_submitted_at, q.created_at, q.stem_hash
      FROM questions q
      JOIN courses c ON q.course_id = c.id
      LEFT JOIN users u ON q.creator_user_id = u.id
      WHERE q.share_status = 'pending_review' OR q.visibility = 'pending_review'
      ORDER BY COALESCE(q.share_submitted_at, q.created_at) DESC
    `)
    .all() as Array<Record<string, unknown>>;

  const schoolsMap = new Map<string, number>();
  const categoriesMap = new Map<string, number>();
  for (const c of courseRows) {
    const sc = c.school || '未指定学校';
    schoolsMap.set(sc, (schoolsMap.get(sc) || 0) + 1);
    const cat = c.category || '专业核心';
    categoriesMap.set(cat, (categoriesMap.get(cat) || 0) + 1);
  }

  return {
    courses: courseRows,
    pendingPublishCourses,
    pendingShareQuestions: pendingShareRows.map((r) => {
      const dup = r.stem_hash
        ? Boolean(
            db
              .prepare("SELECT 1 FROM questions WHERE course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public' AND stem_hash = ? AND id != ? LIMIT 1")
              .get(String(r.course_id), String(r.stem_hash), String(r.id))
          )
        : false;
      return {
        id: String(r.id),
        courseId: String(r.course_id),
        courseName: String(r.course_name),
        type: String(r.type),
        difficulty: String(r.difficulty),
        stem: String(r.stem),
        options: safeJsonParse<string[]>(String(r.options_json || '[]'), []),
        answer: String(r.answer || ''),
        explanation: String(r.explanation || ''),
        source: String(r.source || ''),
        sourceBasis: String(r.source_basis || ''),
        generationModel: String(r.generation_model || ''),
        isAiGenerated: Boolean(r.is_ai_generated),
        creatorUserId: r.creator_user_id ? String(r.creator_user_id) : null,
        creatorName: String(r.creator_name || r.creator_username || '未知'),
        shareSubmittedAt: String(r.share_submitted_at || r.created_at),
        hasDuplicateInPublic: dup,
      };
    }),
    schoolsSummary: Array.from(schoolsMap.entries()).map(([school, count]) => ({ school, count })),
    categoriesSummary: Array.from(categoriesMap.entries()).map(([category, count]) => ({ category, count })),
    userAiSummary: aiByUserRows.map((r) => ({
      userId: String(r.user_id),
      username: String(r.username),
      displayName: String(r.display_name),
      school: String(r.school || ''),
      role: String(r.role),
      activeCourseCount: Number(r.active_course_count || 0),
      calls: Number(r.calls || 0),
      totalTokens: Number(r.total_tokens || 0),
      costCny: Number(r.cost_cny || 0),
      costUsd: Number(r.cost_usd || 0),
    })),
  };
}
