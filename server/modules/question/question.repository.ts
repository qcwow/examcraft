import { db, safeJsonParse } from '../../db.ts';
import type { GradeOutcome, SerializedQuestion, SubQuestionDef, QuestionListFilter } from './question.types.ts';

export function getQuestionLinkedKPs(
  questionId: string
): Array<{ kpId: string; kpName: string; confidence: number; status: string }> {
  const rows = db
    .prepare(`
      SELECT qkp.kp_id, kp.name AS kp_name, qkp.confidence, qkp.status
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE qkp.question_id = ? AND qkp.status != 'rejected'
      ORDER BY CASE qkp.status WHEN 'confirmed' THEN 1 ELSE 2 END, qkp.confidence DESC
    `)
    .all(questionId) as Array<{ kp_id: string; kp_name: string; confidence: number; status: string }>;
  return rows.map((r) => ({
    kpId: r.kp_id,
    kpName: r.kp_name,
    confidence: Number(r.confidence),
    status: r.status,
  }));
}

export function serializeQuestion(row: Record<string, unknown>, includeLinks = true): SerializedQuestion {
  const id = String(row.id);
  const linkedKps = includeLinks ? getQuestionLinkedKPs(id) : [];
  const rawKps = safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []);
  const effectiveKps = linkedKps.filter((l) => l.status === 'confirmed').map((l) => l.kpName);

  return {
    id,
    courseId: String(row.course_id),
    chapterId: row.chapter_id ? String(row.chapter_id) : null,
    source: String(row.source),
    type: String(row.type),
    difficulty: String(row.difficulty),
    stem: String(row.stem),
    options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
    answer: String(row.answer),
    rubric: safeJsonParse<string[]>(String(row.rubric_json || '[]'), []),
    explanation: String(row.explanation || ''),
    knowledgePoints: effectiveKps.length > 0 ? effectiveKps : rawKps,
    linkedKps,
    tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
    verifiedStatus: String(row.verified_status || 'unverified') as SerializedQuestion['verifiedStatus'],
    verifyNote: String(row.verify_note || ''),
    scopeStatus: String(row.scope_status || 'in_scope'),
    isAiGenerated: Boolean(row.is_ai_generated) || row.source === 'generated' || row.source === 'variant',
    sourceBasis: String(row.source_basis || ''),
    commonMistake: String(row.common_mistake || ''),
    subQuestions: safeJsonParse<SubQuestionDef[]>(String(row.sub_questions_json || '[]'), []),
    referenceDiagramCode: String(row.reference_diagram_code || ''),
    codeVerificationStatus: String(row.code_verification_status || 'not_applicable'),
    specialtyTag: String(row.specialty_tag || ''),
    conciseAnswer: String(row.concise_answer || ''),
    keywords: safeJsonParse<string[]>(String(row.keywords_json || '[]'), []),
    memoryTip: String(row.memory_tip || ''),
    textbookRef: String(row.textbook_ref || ''),
    createdAt: String(row.created_at),
  };
}

export function findQuestionRowById(questionId: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as Record<string, unknown> | undefined;
}

export function findCourseNameById(courseId: string): string {
  const row = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name: string } | undefined;
  return row?.name || '期末课程';
}

export function listVisibleQuestions(filter: QuestionListFilter): SerializedQuestion[] {
  const conditions = ['q.course_id = ?', '(q.owner_user_id IS NULL OR q.owner_user_id = ?)'];
  const params: string[] = [filter.courseId, filter.userId];

  if (!filter.includeOutOfScope) {
    conditions.push("q.scope_status != 'out_of_scope'");
  }
  if (filter.type && filter.type !== 'all') {
    conditions.push('q.type = ?');
    params.push(filter.type);
  }
  if (filter.chapterId && filter.chapterId !== 'all') {
    conditions.push('q.chapter_id = ?');
    params.push(filter.chapterId);
  }
  if (filter.difficulty && filter.difficulty !== 'all') {
    conditions.push('q.difficulty = ?');
    params.push(filter.difficulty);
  }
  if (filter.specialtyTag && filter.specialtyTag !== 'all') {
    conditions.push('q.specialty_tag = ?');
    params.push(filter.specialtyTag);
  }

  let sql = `SELECT q.* FROM questions q WHERE ${conditions.join(' AND ')} ORDER BY q.created_at DESC`;
  if (filter.kpId && filter.kpId !== 'all') {
    sql = `
      SELECT DISTINCT q.*
      FROM questions q
      JOIN question_knowledge_points qkp ON q.id = qkp.question_id
      WHERE ${conditions.join(' AND ')} AND qkp.kp_id = ? AND qkp.status = 'confirmed'
      ORDER BY q.created_at DESC
    `;
    params.push(filter.kpId);
  }

  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  const linkRows = db
    .prepare(`
      SELECT qkp.question_id, qkp.kp_id, kp.name AS kp_name, qkp.confidence, qkp.status
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE kp.course_id = ? AND qkp.status != 'rejected'
    `)
    .all(filter.courseId) as Array<{
      question_id: string;
      kp_id: string;
      kp_name: string;
      confidence: number;
      status: string;
    }>;

  const linkMap = new Map<string, Array<{ kpId: string; kpName: string; confidence: number; status: string }>>();
  for (const lr of linkRows) {
    const arr = linkMap.get(lr.question_id) || [];
    arr.push({ kpId: lr.kp_id, kpName: lr.kp_name, confidence: Number(lr.confidence), status: lr.status });
    linkMap.set(lr.question_id, arr);
  }

  return rows.map((r) => {
    const q = serializeQuestion(r, false);
    const links = linkMap.get(q.id) || [];
    q.linkedKps = links;
    const confirmedNames = links.filter((l) => l.status === 'confirmed').map((l) => l.kpName);
    if (confirmedNames.length > 0) q.knowledgePoints = confirmedNames;
    return q;
  });
}

export interface InsertQuestionParams {
  id: string;
  courseId: string;
  chapterId: string | null;
  source: string;
  type: string;
  difficulty: string;
  stem: string;
  options: string[];
  answer: string;
  rubric: string[];
  explanation: string;
  knowledgePoints: string[];
  tags: string[];
  verifiedStatus: string;
  verifyNote: string;
  scopeStatus: string;
  isAiGenerated: boolean;
  sourceBasis: string;
  commonMistake: string;
  subQuestions?: SubQuestionDef[];
  referenceDiagramCode?: string;
  codeVerificationStatus?: string;
  specialtyTag?: string;
  conciseAnswer?: string;
  keywords?: string[];
  memoryTip?: string;
  textbookRef?: string;
  stemHash: string;
  ownerUserId: string | null;
  createdAt: string;
}

export function insertQuestionRecord(p: InsertQuestionParams): void {
  db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
      explanation, knowledge_points_json, tags_json, verified_status, verify_note,
      scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
      reference_diagram_code, code_verification_status, specialty_tag, concise_answer,
      keywords_json, memory_tip, textbook_ref, stem_hash, owner_user_id, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    p.id,
    p.courseId,
    p.chapterId,
    p.source,
    p.type,
    p.difficulty,
    p.stem,
    JSON.stringify(p.options),
    p.answer,
    JSON.stringify(p.rubric),
    p.explanation,
    JSON.stringify(p.knowledgePoints),
    JSON.stringify(p.tags),
    p.verifiedStatus,
    p.verifyNote,
    p.scopeStatus,
    p.isAiGenerated ? 1 : 0,
    p.sourceBasis,
    p.commonMistake,
    JSON.stringify(p.subQuestions || []),
    p.referenceDiagramCode || '',
    p.codeVerificationStatus || 'not_applicable',
    p.specialtyTag || '',
    p.conciseAnswer || '',
    JSON.stringify(p.keywords || []),
    p.memoryTip || '',
    p.textbookRef || '',
    p.stemHash,
    p.ownerUserId,
    p.createdAt
  );
}

export function updateQuestionFields(
  questionId: string,
  fields: Record<string, unknown>
): Record<string, unknown> | undefined {
  const { type, scopeStatus, difficulty, answer, explanation, chapterId, specialtyTag, codeVerificationStatus } = fields;
  db.prepare(`
    UPDATE questions
    SET type = COALESCE(?, type),
        scope_status = COALESCE(?, scope_status),
        difficulty = COALESCE(?, difficulty),
        answer = COALESCE(?, answer),
        explanation = COALESCE(?, explanation),
        chapter_id = CASE WHEN ? IS NOT NULL THEN ? ELSE chapter_id END,
        specialty_tag = COALESCE(?, specialty_tag),
        code_verification_status = COALESCE(?, code_verification_status)
    WHERE id = ?
  `).run(
    typeof type === 'string' ? type : null,
    typeof scopeStatus === 'string' ? scopeStatus : null,
    typeof difficulty === 'string' ? difficulty : null,
    typeof answer === 'string' ? answer : null,
    typeof explanation === 'string' ? explanation : null,
    chapterId !== undefined ? 1 : null,
    typeof chapterId === 'string' ? chapterId : null,
    typeof specialtyTag === 'string' ? specialtyTag : null,
    typeof codeVerificationStatus === 'string' ? codeVerificationStatus : null,
    questionId
  );
  return findQuestionRowById(questionId);
}

export function updateHumanVerification(
  questionId: string,
  answer: string,
  explanation: string,
  verifyNote: string
): Record<string, unknown> | undefined {
  db.prepare(`
    UPDATE questions
    SET answer = ?, explanation = ?, verified_status = 'human_verified', verify_note = ?,
        code_verification_status = CASE WHEN type IN ('code_reading','code_fill','programming') THEN 'verified' ELSE code_verification_status END
    WHERE id = ?
  `).run(answer, explanation, verifyNote, questionId);
  return findQuestionRowById(questionId);
}

export function updateCrossCheckStatus(
  questionId: string,
  verifiedStatus: string,
  verifyNote: string
): Record<string, unknown> | undefined {
  db.prepare('UPDATE questions SET verified_status = ?, verify_note = ? WHERE id = ?').run(
    verifiedStatus,
    verifyNote,
    questionId
  );
  return findQuestionRowById(questionId);
}

export function deleteQuestionById(questionId: string): void {
  db.prepare('DELETE FROM questions WHERE id = ?').run(questionId);
}

export function updateDrillExamItemRow(params: {
  examItemId: string;
  serializedAnswer: string;
  result: GradeOutcome;
  userImageData: string;
  userDiagramCode: string;
}): void {
  db.prepare(`
    UPDATE exam_items
    SET user_answer = ?, is_correct = ?, earned_score = ?,
        ai_feedback_markdown = ?, rubric_breakdown_json = ?, knowledge_review_markdown = ?,
        grading_status = ?, grading_error = ?, sub_scores_json = ?,
        user_image_data = ?, user_diagram_code = ?
    WHERE id = ?
  `).run(
    params.serializedAnswer,
    params.result.isCorrect === null ? null : params.result.isCorrect ? 1 : 0,
    params.result.earnedScore,
    params.result.aiFeedbackMarkdown,
    JSON.stringify(params.result.rubricBreakdown),
    params.result.knowledgeReviewMarkdown,
    params.result.gradingStatus,
    params.result.gradingError || '',
    JSON.stringify(params.result.subScores || []),
    params.userImageData,
    params.userDiagramCode,
    params.examItemId
  );
}

export function insertDrillExamAndItem(params: {
  examId: string;
  examItemId: string;
  userId: string;
  courseId: string;
  questionId: string;
  title: string;
  mode: string;
  maxScore: number;
  examStatus: string;
  serializedAnswer: string;
  result: GradeOutcome;
  userImageData: string;
  userDiagramCode: string;
  now: string;
}): void {
  db.prepare(`
    INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at)
    VALUES (?, ?, ?, ?, ?, '{}', 0, ?, ?, ?, '', ?, ?)
  `).run(
    params.examId,
    params.userId,
    params.courseId,
    params.title,
    params.mode,
    params.maxScore,
    params.result.earnedScore,
    params.examStatus,
    params.now,
    params.now
  );

  db.prepare(`
    INSERT INTO exam_items (
      id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score,
      ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown,
      flagged, mastered_mistake, grading_status, grading_error, sub_scores_json, user_image_data, user_diagram_code
    )
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)
  `).run(
    params.examItemId,
    params.examId,
    params.questionId,
    params.maxScore,
    params.serializedAnswer,
    params.result.isCorrect === null ? null : params.result.isCorrect ? 1 : 0,
    params.result.earnedScore,
    params.result.aiFeedbackMarkdown,
    JSON.stringify(params.result.rubricBreakdown),
    params.result.knowledgeReviewMarkdown,
    params.result.gradingStatus,
    params.result.gradingError || '',
    JSON.stringify(params.result.subScores || []),
    params.userImageData,
    params.userDiagramCode
  );
}
