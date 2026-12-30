import type { AuthUser, CourseVisibility, ExamBlueprint, ShelfStatus } from '../../shared/contracts/index.ts';
import { db, DEFAULT_BLUEPRINT, safeJsonParse } from '../db.ts';
import { HttpError } from './permissions.ts';

export interface CourseRow {
  id: string;
  name: string;
  description: string;
  school: string;
  major: string;
  semester: string;
  textbook_name: string;
  textbook_edition: string;
  instructor: string;
  category: string;
  visibility: CourseVisibility;
  creator_user_id: string | null;
  invite_code: string | null;
  publish_status: string;
  publish_review_note: string;
  forked_from_course_id: string | null;
  exam_date: string;
  target_score: number;
  exam_scope_summary: string;
  exam_blueprint: string;
  created_at: string;
  updated_at: string;
}

export interface UserCourseRow {
  user_id: string;
  course_id: string;
  shelf_status: ShelfStatus;
  is_pinned: number;
  sort_order: number;
  custom_exam_date: string;
  target_score: number | null;
  priority: number;
  custom_scope_summary: string;
  custom_blueprint_json: string;
  joined_at: string;
  updated_at: string;
}

export function getCourseRowById(courseId: string): CourseRow | undefined {
  return db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId) as CourseRow | undefined;
}

export function getUserSchool(user: AuthUser): string {
  if (typeof user.school === 'string' && user.school.trim()) return user.school.trim();
  const row = db.prepare('SELECT school FROM users WHERE id = ?').get(user.id) as { school?: string } | undefined;
  return String(row?.school || '').trim();
}

export function getCourseMemberRole(courseId: string, userId: string): 'owner' | 'editor' | 'member' | null {
  const row = db
    .prepare('SELECT member_role FROM course_members WHERE course_id = ? AND user_id = ?')
    .get(courseId, userId) as { member_role?: string } | undefined;
  if (!row?.member_role) return null;
  if (row.member_role === 'owner' || row.member_role === 'editor' || row.member_role === 'member') {
    return row.member_role;
  }
  return null;
}

/**
 * Pure server-side course access check — decoupled from shelf display status (`user_courses`).
 * 1. public: all authenticated users
 * 2. school: same school OR explicit course_members OR creator OR admin
 * 3. invite: explicit course_members OR creator OR admin
 * 4. private: ONLY creator OR admin
 */
export function canAccessCourse(user: AuthUser, courseOrId: string | CourseRow): boolean {
  const course = typeof courseOrId === 'string' ? getCourseRowById(courseOrId) : courseOrId;
  if (!course) return false;
  if (user.role === 'admin') return true;
  if (course.creator_user_id && course.creator_user_id === user.id) return true;

  const vis = (course.visibility || 'public') as CourseVisibility;
  if (vis === 'public') return true;

  const memberRole = getCourseMemberRole(course.id, user.id);
  if (memberRole) return true;

  if (vis === 'school') {
    const courseSchool = String(course.school || '').trim().toLowerCase();
    const userSchool = getUserSchool(user).toLowerCase();
    return Boolean(courseSchool && userSchool && courseSchool === userSchool);
  }

  return false;
}

/**
 * Whether user can modify course structure, shared materials, public questions, KPs, or scope rules.
 * Ordinary joiners of a public/school/invite course CANNOT edit shared content.
 */
export function canManageCourse(user: AuthUser, courseOrId: string | CourseRow): boolean {
  const course = typeof courseOrId === 'string' ? getCourseRowById(courseOrId) : courseOrId;
  if (!course) return false;
  if (user.role === 'admin') return true;
  if (course.creator_user_id && course.creator_user_id === user.id) return true;
  const memberRole = getCourseMemberRole(course.id, user.id);
  return memberRole === 'owner' || memberRole === 'editor';
}

export function assertCourseAccess(user: AuthUser, courseId: string): CourseRow {
  const course = getCourseRowById(courseId);
  if (!course) {
    throw new HttpError(404, '课程不存在', 'NOT_FOUND');
  }
  if (!canAccessCourse(user, course)) {
    throw new HttpError(403, '无权访问该课程（请确认课程可见范围或使用邀请码加入）', 'COURSE_FORBIDDEN');
  }
  return course;
}

export function assertCourseManage(user: AuthUser, courseId: string): CourseRow {
  const course = assertCourseAccess(user, courseId);
  if (!canManageCourse(user, course)) {
    throw new HttpError(403, '仅课程创建者或管理员可修改该课程的共享内容与配置', 'COURSE_MANAGE_FORBIDDEN');
  }
  return course;
}

export function getUserCourseShelfRow(userId: string, courseId: string): UserCourseRow | undefined {
  return db
    .prepare('SELECT * FROM user_courses WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as UserCourseRow | undefined;
}

export interface EffectiveCourseConfig {
  examDate: string;
  targetScore: number;
  examScopeSummary: string;
  examBlueprint: ExamBlueprint;
  priority: number;
  isPinned: boolean;
  sortOrder: number;
  shelfStatus: ShelfStatus | null;
  inShelf: boolean;
  customExamDate: string;
  customScopeSummary: string;
}

export function getEffectiveCourseConfigForUser(userId: string, course: CourseRow): EffectiveCourseConfig {
  const shelf = getUserCourseShelfRow(userId, course.id);
  const goalRow = db
    .prepare('SELECT target_score FROM user_course_goals WHERE user_id = ? AND course_id = ?')
    .get(userId, course.id) as { target_score: number } | undefined;

  const customExamDate = String(shelf?.custom_exam_date || '').trim();
  const examDate = customExamDate || String(course.exam_date || '');
  const targetScore =
    shelf && shelf.target_score !== null && shelf.target_score !== undefined
      ? Number(shelf.target_score)
      : goalRow
        ? Number(goalRow.target_score)
        : Number(course.target_score || 88);

  const customScopeSummary = String(shelf?.custom_scope_summary || '').trim();
  const examScopeSummary = customScopeSummary || String(course.exam_scope_summary || '');

  const courseBp = safeJsonParse<ExamBlueprint>(String(course.exam_blueprint || ''), DEFAULT_BLUEPRINT);
  const customBp =
    shelf?.custom_blueprint_json && shelf.custom_blueprint_json.trim()
      ? safeJsonParse<ExamBlueprint>(shelf.custom_blueprint_json, courseBp)
      : courseBp;

  return {
    examDate,
    targetScore,
    examScopeSummary,
    examBlueprint: customBp,
    priority: shelf ? Number(shelf.priority || 3) : 3,
    isPinned: Boolean(shelf?.is_pinned),
    sortOrder: shelf ? Number(shelf.sort_order || 0) : 9999,
    shelfStatus: shelf ? (shelf.shelf_status as ShelfStatus) : null,
    inShelf: shelf?.shelf_status === 'active',
    customExamDate,
    customScopeSummary,
  };
}

/**
 * Return courses currently active on the user's personal study shelf (respecting access permissions),
 * sorted by pinned -> manual sort_order -> effective exam date.
 */
export function listUserActiveShelfCourses(user: AuthUser): Array<{
  course: CourseRow;
  effective: EffectiveCourseConfig;
}> {
  const rows = db
    .prepare(`
      SELECT c.*, uc.shelf_status, uc.is_pinned, uc.sort_order, uc.custom_exam_date, uc.target_score AS uc_target_score,
             uc.priority, uc.custom_scope_summary, uc.custom_blueprint_json
      FROM user_courses uc
      JOIN courses c ON uc.course_id = c.id
      WHERE uc.user_id = ? AND uc.shelf_status = 'active'
      ORDER BY uc.is_pinned DESC, uc.sort_order ASC,
               CASE WHEN COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) = '' THEN 1 ELSE 0 END,
               COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) ASC,
               c.updated_at DESC
    `)
    .all(user.id) as unknown as Array<CourseRow>;

  const out: Array<{ course: CourseRow; effective: EffectiveCourseConfig }> = [];
  for (const row of rows) {
    if (!canAccessCourse(user, row)) continue;
    out.push({
      course: row,
      effective: getEffectiveCourseConfigForUser(user.id, row),
    });
  }
  return out;
}

export function getEffectiveExamDateForUser(userId: string, courseId: string): string {
  const shelf = db
    .prepare('SELECT custom_exam_date FROM user_courses WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as { custom_exam_date?: string } | undefined;
  if (shelf?.custom_exam_date && shelf.custom_exam_date.trim()) {
    return shelf.custom_exam_date.trim();
  }
  const course = db.prepare('SELECT exam_date FROM courses WHERE id = ?').get(courseId) as { exam_date?: string } | undefined;
  return String(course?.exam_date || '');
}

/**
 * Material visibility SQL filter: course shared materials + current user's own private uploads.
 */
export function materialVisibilitySql(alias: string, userId: string): { clause: string; params: [string] } {
  const p = alias ? `${alias}.` : '';
  return {
    clause: `(${p}owner_user_id IS NULL OR ${p}visibility = 'course_shared' OR ${p}owner_user_id = ?)`,
    params: [userId],
  };
}

export function assertMaterialAccessible(materialId: string, user: AuthUser): Record<string, unknown> {
  const row = db.prepare('SELECT * FROM materials WHERE id = ?').get(materialId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new HttpError(404, '资料不存在', 'NOT_FOUND');
  }
  assertCourseAccess(user, String(row.course_id));
  const owner = row.owner_user_id ? String(row.owner_user_id) : null;
  const vis = String(row.visibility || 'course_shared');
  if (vis === 'private' && owner && owner !== user.id && user.role !== 'admin') {
    throw new HttpError(403, '无权访问其他用户的私人学习资料', 'MATERIAL_FORBIDDEN');
  }
  return row;
}

export function assertMaterialManageable(materialId: string, user: AuthUser): Record<string, unknown> {
  const row = assertMaterialAccessible(materialId, user);
  const owner = row.owner_user_id ? String(row.owner_user_id) : null;
  const vis = String(row.visibility || 'course_shared');
  if (vis === 'private') {
    if (owner !== user.id && user.role !== 'admin') {
      throw new HttpError(403, '无权修改或删除其他用户的私人资料', 'MATERIAL_FORBIDDEN');
    }
    return row;
  }
  assertCourseManage(user, String(row.course_id));
  return row;
}
