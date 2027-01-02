import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ADMIN_ID, getInitialAdminPassword, hashPassword } from './services/password.ts';
import { getShanghaiDate } from './services/time.ts';

export interface MigrationResult {
  backupPath: string | null;
  appliedMigrations: string[];
  alreadyApplied: string[];
  tableCounts: Record<string, number>;
}

function getColumnNames(db: DatabaseSync, table: string): Set<string> {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

export function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): boolean {
  const cols = getColumnNames(db, table);
  if (!cols.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }
  return false;
}

/**
 * Create a consistent SQLite snapshot using VACUUM INTO before schema migrations.
 */
export function createConsistentBackup(db: DatabaseSync, dbPath: string, reason = 'auto'): string | null {
  try {
    const dir = path.join(path.dirname(dbPath), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFile = path.join(dir, `review-${reason}-${stamp}.db`);
    // Escape single quotes in path
    const safePath = backupFile.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${safePath}'`);
    return backupFile;
  } catch (err) {
    console.warn('[Backup] VACUUM INTO failed, trying file copy fallback:', (err as Error).message);
    try {
      if (!fs.existsSync(dbPath)) return null;
      const dir = path.join(path.dirname(dbPath), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupFile = path.join(dir, `review-${reason}-${stamp}.db`);
      fs.copyFileSync(dbPath, backupFile);
      return backupFile;
    } catch {
      return null;
    }
  }
}

interface MigrationDef {
  version: string;
  description: string;
  up: (db: DatabaseSync) => void;
}

const MIGRATIONS: MigrationDef[] = [
  {
    version: '20261229_001_expand_question_and_exam_constraints',
    description: 'Expand questions.type CHECK (modeling, material_analysis, code_reading, code_fill) and exams.status/mode CHECK safely',
    up: (db) => {
      const qSchemaRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'questions'")
        .get() as { sql?: string } | undefined;

      if (qSchemaRow?.sql && !qSchemaRow.sql.includes("'modeling'")) {
        const existingCols = Array.from(getColumnNames(db, 'questions'));
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          BEGIN TRANSACTION;
          CREATE TABLE questions_v2 (
            id TEXT PRIMARY KEY,
            course_id TEXT NOT NULL,
            chapter_id TEXT,
            source TEXT NOT NULL DEFAULT 'generated',
            type TEXT NOT NULL CHECK(type IN (
              'single_choice', 'multiple_choice', 'true_false', 'fill_blank',
              'short_answer', 'calculation', 'programming', 'analysis',
              'modeling', 'material_analysis', 'code_reading', 'code_fill'
            )),
            difficulty TEXT NOT NULL DEFAULT 'medium' CHECK(difficulty IN ('easy', 'medium', 'hard')),
            stem TEXT NOT NULL,
            options_json TEXT DEFAULT '[]',
            answer TEXT NOT NULL,
            rubric_json TEXT DEFAULT '[]',
            explanation TEXT DEFAULT '',
            knowledge_points_json TEXT DEFAULT '[]',
            tags_json TEXT DEFAULT '[]',
            verified_status TEXT NOT NULL DEFAULT 'unverified',
            verify_note TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
            FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE SET NULL
          );
        `);

        const baseCols = [
          'id', 'course_id', 'chapter_id', 'source', 'type', 'difficulty', 'stem',
          'options_json', 'answer', 'rubric_json', 'explanation', 'knowledge_points_json',
          'tags_json', 'verified_status', 'verify_note', 'created_at',
        ].filter((c) => existingCols.includes(c));

        const colCsv = baseCols.join(', ');
        db.exec(`INSERT INTO questions_v2 (${colCsv}) SELECT ${colCsv} FROM questions;`);
        db.exec(`
          DROP TABLE questions;
          ALTER TABLE questions_v2 RENAME TO questions;
          CREATE INDEX IF NOT EXISTS idx_questions_course ON questions(course_id, type);
          COMMIT;
        `);
        db.exec('PRAGMA foreign_keys = ON;');
      }

      const eSchemaRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'exams'")
        .get() as { sql?: string } | undefined;

      if (eSchemaRow?.sql && !eSchemaRow.sql.includes("'partially_graded'")) {
        const existingCols = Array.from(getColumnNames(db, 'exams'));
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          BEGIN TRANSACTION;
          CREATE TABLE exams_v2 (
            id TEXT PRIMARY KEY,
            course_id TEXT NOT NULL,
            title TEXT NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('mock_exam', 'type_drill', 'weakness_drill', 'specialty_drill', 'retest_drill')),
            config_json TEXT DEFAULT '{}',
            duration_minutes INTEGER NOT NULL DEFAULT 120,
            total_score REAL NOT NULL DEFAULT 100,
            earned_score REAL,
            status TEXT NOT NULL DEFAULT 'in_progress' CHECK(status IN ('in_progress', 'submitted', 'partially_graded', 'graded')),
            ai_summary_markdown TEXT DEFAULT '',
            started_at TEXT NOT NULL,
            submitted_at TEXT,
            FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
          );
        `);

        const baseCols = [
          'id', 'course_id', 'title', 'mode', 'config_json', 'duration_minutes',
          'total_score', 'earned_score', 'status', 'ai_summary_markdown', 'started_at', 'submitted_at',
        ].filter((c) => existingCols.includes(c));
        const colCsv = baseCols.join(', ');
        db.exec(`INSERT INTO exams_v2 (${colCsv}) SELECT ${colCsv} FROM exams;`);
        db.exec(`
          DROP TABLE exams;
          ALTER TABLE exams_v2 RENAME TO exams;
          CREATE INDEX IF NOT EXISTS idx_exams_course ON exams(course_id);
          COMMIT;
        `);
        db.exec('PRAGMA foreign_keys = ON;');
      }
    },
  },
  {
    version: '20261229_002_add_upgrade_columns',
    description: 'Add scope, mastery, metadata, and grading status columns to core tables',
    up: (db) => {
      // courses
      ensureColumn(db, 'courses', 'target_score', 'INTEGER NOT NULL DEFAULT 88');
      ensureColumn(db, 'courses', 'course_code', "TEXT DEFAULT ''");
      ensureColumn(db, 'courses', 'exam_scope_summary', "TEXT DEFAULT ''");

      // chapters
      ensureColumn(db, 'chapters', 'scope_status', "TEXT NOT NULL DEFAULT 'normal'");
      ensureColumn(db, 'chapters', 'allowed_types_json', "TEXT DEFAULT '[]'");
      ensureColumn(db, 'chapters', 'last_studied_at', "TEXT DEFAULT ''");

      // knowledge_points
      ensureColumn(db, 'knowledge_points', 'kp_code', "TEXT DEFAULT ''");
      ensureColumn(db, 'knowledge_points', 'aliases_json', "TEXT DEFAULT '[]'");
      ensureColumn(db, 'knowledge_points', 'scope_status', "TEXT NOT NULL DEFAULT 'normal'");
      ensureColumn(db, 'knowledge_points', 'scope_source', "TEXT DEFAULT ''");
      ensureColumn(db, 'knowledge_points', 'allowed_types_json', "TEXT DEFAULT '[]'");
      ensureColumn(db, 'knowledge_points', 'mastery_status', "TEXT NOT NULL DEFAULT 'unlearned'");
      ensureColumn(db, 'knowledge_points', 'mastery_detail_json', "TEXT DEFAULT '{}'");
      ensureColumn(db, 'knowledge_points', 'coverage_rate', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'knowledge_points', 'accuracy_rate', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'knowledge_points', 'last_practiced_at', "TEXT DEFAULT ''");
      ensureColumn(db, 'knowledge_points', 'next_review_at', "TEXT DEFAULT ''");
      ensureColumn(db, 'knowledge_points', 'consecutive_correct', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'knowledge_points', 'distinct_questions_practiced', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'knowledge_points', 'total_effective_attempts', 'REAL NOT NULL DEFAULT 0');
      ensureColumn(db, 'knowledge_points', 'textbook_ref', "TEXT DEFAULT ''");

      // questions
      ensureColumn(db, 'questions', 'scope_status', "TEXT NOT NULL DEFAULT 'in_scope'");
      ensureColumn(db, 'questions', 'is_ai_generated', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'questions', 'source_basis', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'common_mistake', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'sub_questions_json', "TEXT DEFAULT '[]'");
      ensureColumn(db, 'questions', 'reference_diagram_code', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'code_verification_status', "TEXT NOT NULL DEFAULT 'not_applicable'");
      ensureColumn(db, 'questions', 'specialty_tag', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'concise_answer', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'keywords_json', "TEXT DEFAULT '[]'");
      ensureColumn(db, 'questions', 'memory_tip', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'textbook_ref', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'stem_hash', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'needs_image', 'INTEGER NOT NULL DEFAULT 0');

      // exam_items
      ensureColumn(db, 'exam_items', 'grading_status', "TEXT NOT NULL DEFAULT 'not_graded'");
      ensureColumn(db, 'exam_items', 'grading_error', "TEXT DEFAULT ''");
      ensureColumn(db, 'exam_items', 'sub_scores_json', "TEXT DEFAULT '[]'");
      ensureColumn(db, 'exam_items', 'user_image_data', "TEXT DEFAULT ''");
      ensureColumn(db, 'exam_items', 'user_diagram_code', "TEXT DEFAULT ''");
      ensureColumn(db, 'exam_items', 'manual_graded_at', "TEXT DEFAULT ''");

      // Backfill is_ai_generated for existing AI-generated questions
      db.exec(`
        UPDATE questions
        SET is_ai_generated = 1
        WHERE source IN ('generated', 'variant') AND is_ai_generated = 0;
      `);

      // Backfill grading_status for already graded exam_items
      db.exec(`
        UPDATE exam_items
        SET grading_status = 'graded'
        WHERE grading_status = 'not_graded' AND earned_score IS NOT NULL;
      `);
    },
  },
  {
    version: '20261229_003_create_v2_tables',
    description: 'Create question_knowledge_points, question_attempts, exam_scope_rules, mistake_records, flashcards, study_plans, batch_jobs tables',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS question_knowledge_points (
          question_id TEXT NOT NULL,
          kp_id TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 1.0,
          match_method TEXT NOT NULL DEFAULT 'exact',
          status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed', 'pending_review', 'rejected')),
          matched_term TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (question_id, kp_id),
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE,
          FOREIGN KEY (kp_id) REFERENCES knowledge_points(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_attempts (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          exam_id TEXT,
          exam_item_id TEXT UNIQUE,
          source_mode TEXT NOT NULL DEFAULT 'drill',
          score_ratio REAL NOT NULL DEFAULT 0,
          earned_score REAL,
          max_score REAL,
          is_correct INTEGER,
          difficulty TEXT NOT NULL DEFAULT 'medium',
          grading_status TEXT NOT NULL DEFAULT 'graded' CHECK(grading_status IN ('graded', 'pending_grade', 'manual_graded')),
          attempted_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS exam_scope_rules (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          target_type TEXT NOT NULL CHECK(target_type IN ('chapter', 'kp', 'question_type', 'question')),
          target_id TEXT NOT NULL DEFAULT '',
          target_label TEXT NOT NULL DEFAULT '',
          scope_status TEXT NOT NULL DEFAULT 'normal' CHECK(scope_status IN (
            'must_exam', 'high_freq', 'normal', 'objective_only',
            'subjective_only', 'know_only', 'excluded', 'pending_confirm'
          )),
          allowed_types_json TEXT DEFAULT '[]',
          excluded_types_json TEXT DEFAULT '[]',
          source_priority INTEGER NOT NULL DEFAULT 5,
          source_label TEXT DEFAULT '',
          conflict_info_json TEXT DEFAULT '[]',
          confirmed_by_user INTEGER NOT NULL DEFAULT 0,
          notes TEXT DEFAULT '',
          updated_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS mistake_records (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          question_id TEXT NOT NULL UNIQUE,
          first_wrong_at TEXT NOT NULL,
          last_wrong_at TEXT NOT NULL,
          last_attempt_at TEXT NOT NULL,
          wrong_count INTEGER NOT NULL DEFAULT 1,
          retest_pass_count INTEGER NOT NULL DEFAULT 0,
          consecutive_correct INTEGER NOT NULL DEFAULT 0,
          error_category TEXT NOT NULL DEFAULT 'unclassified',
          error_reason TEXT DEFAULT '',
          textbook_ref TEXT DEFAULT '',
          next_retest_at TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'reviewing', 'graduated')),
          last_exam_item_id TEXT,
          history_json TEXT DEFAULT '[]',
          updated_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS flashcards (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          chapter_id TEXT,
          kp_id TEXT,
          question_id TEXT,
          card_type TEXT NOT NULL DEFAULT 'concept',
          front TEXT NOT NULL,
          back_full TEXT NOT NULL,
          back_concise TEXT DEFAULT '',
          keywords_json TEXT DEFAULT '[]',
          rubric_json TEXT DEFAULT '[]',
          memory_tip TEXT DEFAULT '',
          common_mistake TEXT DEFAULT '',
          textbook_ref TEXT DEFAULT '',
          is_favorite INTEGER NOT NULL DEFAULT 0,
          ease_factor REAL NOT NULL DEFAULT 2.5,
          interval_days REAL NOT NULL DEFAULT 0,
          repetitions INTEGER NOT NULL DEFAULT 0,
          mastery_state TEXT NOT NULL DEFAULT 'new' CHECK(mastery_state IN ('new', 'learning', 'review', 'mastered')),
          last_reviewed_at TEXT,
          next_review_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE SET NULL,
          FOREIGN KEY (kp_id) REFERENCES knowledge_points(id) ON DELETE SET NULL,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS flashcard_reviews (
          id TEXT PRIMARY KEY,
          card_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'flip',
          rating INTEGER NOT NULL,
          user_input TEXT DEFAULT '',
          matched_keywords_json TEXT DEFAULT '[]',
          missing_keywords_json TEXT DEFAULT '[]',
          ai_feedback TEXT DEFAULT '',
          reviewed_at TEXT NOT NULL,
          FOREIGN KEY (card_id) REFERENCES flashcards(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS study_plans (
          id TEXT PRIMARY KEY,
          plan_date TEXT NOT NULL UNIQUE,
          available_hours REAL NOT NULL DEFAULT 4,
          priority_course_id TEXT DEFAULT '',
          target_scores_json TEXT DEFAULT '{}',
          notes TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS study_plan_tasks (
          id TEXT PRIMARY KEY,
          plan_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          task_type TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT DEFAULT '',
          estimated_minutes INTEGER NOT NULL DEFAULT 30,
          target_tab TEXT NOT NULL DEFAULT 'drill',
          target_params_json TEXT DEFAULT '{}',
          priority_score REAL NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'completed', 'rescheduled', 'skipped')),
          completed_at TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (plan_id) REFERENCES study_plans(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS batch_jobs (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          job_type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'paused', 'completed', 'failed', 'cancelled')),
          total_items INTEGER NOT NULL DEFAULT 0,
          completed_items INTEGER NOT NULL DEFAULT 0,
          failed_items INTEGER NOT NULL DEFAULT 0,
          estimated_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_cost_cny REAL NOT NULL DEFAULT 0,
          config_json TEXT DEFAULT '{}',
          progress_json TEXT DEFAULT '{}',
          error_message TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_qkp_kp ON question_knowledge_points(kp_id, status);
        CREATE INDEX IF NOT EXISTS idx_qkp_q ON question_knowledge_points(question_id, status);
        CREATE INDEX IF NOT EXISTS idx_attempts_course_q ON question_attempts(course_id, question_id, attempted_at);
        CREATE INDEX IF NOT EXISTS idx_scope_course ON exam_scope_rules(course_id, target_type);
        CREATE INDEX IF NOT EXISTS idx_mistakes_course ON mistake_records(course_id, status, next_retest_at);
        CREATE INDEX IF NOT EXISTS idx_flashcards_course ON flashcards(course_id, mastery_state, next_review_at);
        CREATE INDEX IF NOT EXISTS idx_plan_tasks_plan ON study_plan_tasks(plan_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_batch_jobs_course ON batch_jobs(course_id, status);
      `);
    },
  },
  {
    version: '20261229_004_backfill_attempts_and_mistakes',
    description: 'Idempotently backfill question_attempts and mistake_records from historical exam_items',
    up: (db) => {
      // Backfill question_attempts from graded exam_items (unique exam_item_id guarantees zero duplication)
      const items = db
        .prepare(`
          SELECT ei.id AS exam_item_id, ei.exam_id, ei.question_id, ei.max_score, ei.earned_score,
                 ei.is_correct, ei.grading_status, ei.mastered_mistake,
                 e.course_id, e.mode, COALESCE(e.submitted_at, e.started_at) AS ts,
                 q.difficulty
          FROM exam_items ei
          JOIN exams e ON ei.exam_id = e.id
          JOIN questions q ON ei.question_id = q.id
          WHERE ei.earned_score IS NOT NULL AND ei.is_correct IS NOT NULL
          ORDER BY ts ASC
        `)
        .all() as Array<{
          exam_item_id: string;
          exam_id: string;
          question_id: string;
          max_score: number;
          earned_score: number;
          is_correct: number;
          grading_status: string;
          mastered_mistake: number;
          course_id: string;
          mode: string;
          ts: string;
          difficulty: string;
        }>;

      const insertAttempt = db.prepare(`
        INSERT OR IGNORE INTO question_attempts
          (id, course_id, question_id, exam_id, exam_item_id, source_mode, score_ratio, earned_score, max_score, is_correct, difficulty, grading_status, attempted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const wrongMap = new Map<string, {
        courseId: string;
        questionId: string;
        firstWrongAt: string;
        lastWrongAt: string;
        lastAttemptAt: string;
        wrongCount: number;
        retestPassCount: number;
        consecutiveCorrect: number;
        lastExamItemId: string;
        masteredFlag: boolean;
        history: Array<{ at: string; isCorrect: boolean; scoreRatio: number; examItemId: string }>;
      }>();

      for (const it of items) {
        const maxS = Math.max(0.5, Number(it.max_score) || 1);
        const ratio = Math.max(0, Math.min(1, Number(it.earned_score) / maxS));
        const gStatus = it.grading_status === 'manual_graded' ? 'manual_graded' : 'graded';
        insertAttempt.run(
          `att-${it.exam_item_id}`,
          it.course_id,
          it.question_id,
          it.exam_id,
          it.exam_item_id,
          it.mode || 'drill',
          ratio,
          it.earned_score,
          maxS,
          it.is_correct ? 1 : 0,
          it.difficulty || 'medium',
          gStatus,
          it.ts
        );

        const existing = wrongMap.get(it.question_id);
        if (!it.is_correct) {
          if (!existing) {
            wrongMap.set(it.question_id, {
              courseId: it.course_id,
              questionId: it.question_id,
              firstWrongAt: it.ts,
              lastWrongAt: it.ts,
              lastAttemptAt: it.ts,
              wrongCount: 1,
              retestPassCount: 0,
              consecutiveCorrect: 0,
              lastExamItemId: it.exam_item_id,
              masteredFlag: Boolean(it.mastered_mistake),
              history: [{ at: it.ts, isCorrect: false, scoreRatio: ratio, examItemId: it.exam_item_id }],
            });
          } else {
            existing.lastWrongAt = it.ts;
            existing.lastAttemptAt = it.ts;
            existing.wrongCount += 1;
            existing.consecutiveCorrect = 0;
            existing.lastExamItemId = it.exam_item_id;
            existing.masteredFlag = Boolean(it.mastered_mistake);
            existing.history.push({ at: it.ts, isCorrect: false, scoreRatio: ratio, examItemId: it.exam_item_id });
          }
        } else if (existing) {
          existing.lastAttemptAt = it.ts;
          existing.retestPassCount += 1;
          existing.consecutiveCorrect += 1;
          existing.history.push({ at: it.ts, isCorrect: true, scoreRatio: ratio, examItemId: it.exam_item_id });
        }
      }

      const upsertMistake = db.prepare(`
        INSERT OR IGNORE INTO mistake_records
          (id, course_id, question_id, first_wrong_at, last_wrong_at, last_attempt_at, wrong_count, retest_pass_count, consecutive_correct, error_category, error_reason, textbook_ref, next_retest_at, status, last_exam_item_id, history_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unclassified', '', '', ?, ?, ?, ?, ?)
      `);

      const now = new Date().toISOString();
      for (const m of wrongMap.values()) {
        const status = m.masteredFlag && m.consecutiveCorrect >= 2
          ? 'graduated'
          : m.consecutiveCorrect >= 1
            ? 'reviewing'
            : 'active';
        const nextDays = m.consecutiveCorrect === 0 ? 1 : m.consecutiveCorrect === 1 ? 3 : 7;
        const nextRetest = new Date(new Date(m.lastAttemptAt).getTime() + nextDays * 86400000).toISOString();
        upsertMistake.run(
          `mst-${m.questionId}`,
          m.courseId,
          m.questionId,
          m.firstWrongAt,
          m.lastWrongAt,
          m.lastAttemptAt,
          m.wrongCount,
          m.retestPassCount,
          m.consecutiveCorrect,
          nextRetest,
          status,
          m.lastExamItemId,
          JSON.stringify(m.history.slice(-20)),
          now
        );
      }
    },
  },
  {
    version: '20261229_005_multi_user_isolation',
    description: 'Add users, sessions, per-user isolation tables (mastery, notes, bookmarks, study time, chapter progress) and migrate historical personal records to admin',
    up: (db) => {
      const now = new Date().toISOString();

      // 1. Users, sessions, and shared AI response cache
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('admin', 'student')),
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_login_at TEXT DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS user_sessions (
          token TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          device_info TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_kp_mastery (
          user_id TEXT NOT NULL,
          kp_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          mastery_level INTEGER NOT NULL DEFAULT 0,
          mastery_status TEXT NOT NULL DEFAULT 'unlearned',
          mastery_detail_json TEXT DEFAULT '{}',
          coverage_rate INTEGER NOT NULL DEFAULT 0,
          accuracy_rate INTEGER NOT NULL DEFAULT 0,
          practiced_count INTEGER NOT NULL DEFAULT 0,
          wrong_count INTEGER NOT NULL DEFAULT 0,
          consecutive_correct INTEGER NOT NULL DEFAULT 0,
          distinct_questions_practiced INTEGER NOT NULL DEFAULT 0,
          total_effective_attempts REAL NOT NULL DEFAULT 0,
          last_practiced_at TEXT DEFAULT '',
          next_review_at TEXT DEFAULT '',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, kp_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (kp_id) REFERENCES knowledge_points(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_chapter_progress (
          user_id TEXT NOT NULL,
          chapter_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          mastery_score INTEGER NOT NULL DEFAULT 0,
          study_seconds INTEGER NOT NULL DEFAULT 0,
          last_studied_at TEXT NOT NULL,
          PRIMARY KEY (user_id, chapter_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_course_goals (
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          target_score INTEGER NOT NULL DEFAULT 88,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, course_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_notes_bookmarks (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          target_type TEXT NOT NULL CHECK(target_type IN ('chapter', 'question', 'kp')),
          target_id TEXT NOT NULL,
          is_bookmarked INTEGER NOT NULL DEFAULT 0,
          note_markdown TEXT DEFAULT '',
          updated_at TEXT NOT NULL,
          UNIQUE (user_id, target_type, target_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_study_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          study_date TEXT NOT NULL,
          duration_seconds INTEGER NOT NULL DEFAULT 0,
          questions_practiced INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          UNIQUE (user_id, course_id, study_date),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS ai_response_cache (
          cache_key TEXT PRIMARY KEY,
          purpose TEXT NOT NULL DEFAULT 'general',
          content TEXT NOT NULL,
          hit_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);

      // 2. Ensure default admin user exists (uses ADMIN_PASSWORD || ACCESS_PASSWORD || 'admin123456')
      const existingAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get() as
        | { id: string }
        | undefined;
      const adminId = existingAdmin?.id || DEFAULT_ADMIN_ID;
      if (!existingAdmin) {
        db.prepare(`
          INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
          VALUES (?, 'admin', '管理员', ?, 'admin', 1, ?, ?, '')
        `).run(adminId, hashPassword(getInitialAdminPassword()), now, now);
      }

      // 3. Add user_id column to existing personal tables (migrating all historical records to adminId)
      ensureColumn(db, 'exams', 'user_id', `TEXT NOT NULL DEFAULT '${adminId}'`);
      ensureColumn(db, 'question_attempts', 'user_id', `TEXT NOT NULL DEFAULT '${adminId}'`);
      ensureColumn(db, 'tutor_messages', 'user_id', `TEXT NOT NULL DEFAULT '${adminId}'`);
      ensureColumn(db, 'flashcards', 'user_id', `TEXT NOT NULL DEFAULT '${adminId}'`);
      ensureColumn(db, 'flashcard_reviews', 'user_id', `TEXT NOT NULL DEFAULT '${adminId}'`);

      // 4. Rebuild mistake_records so UNIQUE is (user_id, question_id) instead of global UNIQUE(question_id)
      const mrSchema = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mistake_records'")
        .get() as { sql?: string } | undefined;
      if (mrSchema?.sql && !mrSchema.sql.includes('user_id')) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          BEGIN TRANSACTION;
          CREATE TABLE mistake_records_v2 (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL DEFAULT '${adminId}',
            course_id TEXT NOT NULL,
            question_id TEXT NOT NULL,
            first_wrong_at TEXT NOT NULL,
            last_wrong_at TEXT NOT NULL,
            last_attempt_at TEXT NOT NULL,
            wrong_count INTEGER NOT NULL DEFAULT 1,
            retest_pass_count INTEGER NOT NULL DEFAULT 0,
            consecutive_correct INTEGER NOT NULL DEFAULT 0,
            error_category TEXT NOT NULL DEFAULT 'unclassified',
            error_reason TEXT DEFAULT '',
            textbook_ref TEXT DEFAULT '',
            next_retest_at TEXT,
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'reviewing', 'graduated')),
            last_exam_item_id TEXT,
            history_json TEXT DEFAULT '[]',
            updated_at TEXT NOT NULL,
            UNIQUE (user_id, question_id),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
            FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
          );
          INSERT INTO mistake_records_v2
            (id, user_id, course_id, question_id, first_wrong_at, last_wrong_at, last_attempt_at, wrong_count, retest_pass_count, consecutive_correct, error_category, error_reason, textbook_ref, next_retest_at, status, last_exam_item_id, history_json, updated_at)
          SELECT id, '${adminId}', course_id, question_id, first_wrong_at, last_wrong_at, last_attempt_at, wrong_count, retest_pass_count, consecutive_correct, error_category, error_reason, textbook_ref, next_retest_at, status, last_exam_item_id, history_json, updated_at
          FROM mistake_records;
          DROP TABLE mistake_records;
          ALTER TABLE mistake_records_v2 RENAME TO mistake_records;
          COMMIT;
        `);
        db.exec('PRAGMA foreign_keys = ON;');
      }

      // 5. Rebuild study_plans so UNIQUE is (user_id, plan_date) instead of global UNIQUE(plan_date)
      const spSchema = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'study_plans'")
        .get() as { sql?: string } | undefined;
      if (spSchema?.sql && !spSchema.sql.includes('user_id')) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          BEGIN TRANSACTION;
          CREATE TABLE study_plans_v2 (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL DEFAULT '${adminId}',
            plan_date TEXT NOT NULL,
            available_hours REAL NOT NULL DEFAULT 4,
            priority_course_id TEXT DEFAULT '',
            target_scores_json TEXT DEFAULT '{}',
            notes TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (user_id, plan_date),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
          );
          INSERT INTO study_plans_v2
            (id, user_id, plan_date, available_hours, priority_course_id, target_scores_json, notes, created_at, updated_at)
          SELECT id, '${adminId}', plan_date, available_hours, priority_course_id, target_scores_json, notes, created_at, updated_at
          FROM study_plans;
          DROP TABLE study_plans;
          ALTER TABLE study_plans_v2 RENAME TO study_plans;
          COMMIT;
        `);
        db.exec('PRAGMA foreign_keys = ON;');
      }

      // 6. Backfill historical KP mastery & studied chapters into admin user's per-user tables
      db.prepare(`
        INSERT OR IGNORE INTO user_kp_mastery
          (user_id, kp_id, course_id, mastery_level, mastery_status, mastery_detail_json, coverage_rate, accuracy_rate, practiced_count, wrong_count, consecutive_correct, distinct_questions_practiced, total_effective_attempts, last_practiced_at, next_review_at, updated_at)
        SELECT ?, id, course_id, mastery_level, mastery_status, mastery_detail_json, coverage_rate, accuracy_rate, practiced_count, wrong_count, consecutive_correct, distinct_questions_practiced, total_effective_attempts, last_practiced_at, next_review_at, ?
        FROM knowledge_points
        WHERE practiced_count > 0 OR mastery_level > 0 OR mastery_status != 'unlearned'
      `).run(adminId, now);

      db.prepare(`
        INSERT OR IGNORE INTO user_chapter_progress (user_id, chapter_id, course_id, mastery_score, study_seconds, last_studied_at)
        SELECT ?, id, course_id, mastery_score, 0, COALESCE(NULLIF(last_studied_at, ''), ?)
        FROM chapters
        WHERE mastery_score > 0 OR (last_studied_at IS NOT NULL AND last_studied_at != '')
      `).run(adminId, now);

      // 7. Create performance indexes for multi-user queries
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id, expires_at);
        CREATE INDEX IF NOT EXISTS idx_exams_user_course ON exams(user_id, course_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_attempts_user_course ON question_attempts(user_id, course_id, question_id, attempted_at);
        CREATE INDEX IF NOT EXISTS idx_mistakes_user_course ON mistake_records(user_id, course_id, status, next_retest_at);
        CREATE INDEX IF NOT EXISTS idx_tutor_user_scope ON tutor_messages(user_id, course_id, chapter_id);
        CREATE INDEX IF NOT EXISTS idx_flashcards_user_course ON flashcards(user_id, course_id, mastery_state);
        CREATE INDEX IF NOT EXISTS idx_user_kp_mastery_course ON user_kp_mastery(user_id, course_id);
        CREATE INDEX IF NOT EXISTS idx_user_notes_user_course ON user_notes_bookmarks(user_id, course_id, target_type);
        CREATE INDEX IF NOT EXISTS idx_user_study_user_date ON user_study_sessions(user_id, study_date);
      `);
    },
  },
  {
    version: '20261229_006_ai_metering_and_question_tutor',
    description:
      'Add persistent AI Token metering logs, configurable model pricing, per-user AI quotas, and per-user per-question AI tutor conversations & messages',
    up: (db) => {
      const now = new Date().toISOString();

      // 1. Configurable model pricing (admin-editable; snapshotted onto each usage log)
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_model_pricing (
          id TEXT PRIMARY KEY,
          model_pattern TEXT NOT NULL UNIQUE,
          provider TEXT NOT NULL DEFAULT 'deepseek',
          currency TEXT NOT NULL DEFAULT 'CNY',
          cache_hit_per_1m REAL NOT NULL DEFAULT 0.2,
          cache_miss_per_1m REAL NOT NULL DEFAULT 2.0,
          output_per_1m REAL NOT NULL DEFAULT 3.0,
          is_high_cost INTEGER NOT NULL DEFAULT 0,
          effective_from TEXT NOT NULL,
          notes TEXT DEFAULT '',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_user_quotas (
          user_id TEXT PRIMARY KEY,
          daily_token_limit INTEGER DEFAULT NULL,
          monthly_token_limit INTEGER DEFAULT NULL,
          daily_cost_limit REAL DEFAULT NULL,
          monthly_cost_limit REAL DEFAULT NULL,
          allow_batch_generate INTEGER NOT NULL DEFAULT 1,
          allow_full_mock_ai INTEGER NOT NULL DEFAULT 1,
          allow_high_cost_model INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS ai_usage_logs (
          id TEXT PRIMARY KEY,
          user_id TEXT DEFAULT NULL,
          provider TEXT NOT NULL DEFAULT 'deepseek',
          model TEXT NOT NULL,
          feature TEXT NOT NULL,
          course_id TEXT DEFAULT NULL,
          question_id TEXT DEFAULT NULL,
          request_id TEXT NOT NULL UNIQUE,
          provider_request_id TEXT DEFAULT '',
          job_id TEXT DEFAULT NULL,
          is_stream INTEGER NOT NULL DEFAULT 0,
          attempt_no INTEGER NOT NULL DEFAULT 1,
          prompt_tokens INTEGER DEFAULT NULL,
          completion_tokens INTEGER DEFAULT NULL,
          total_tokens INTEGER DEFAULT NULL,
          cache_hit_tokens INTEGER DEFAULT NULL,
          cache_miss_tokens INTEGER DEFAULT NULL,
          reasoning_tokens INTEGER DEFAULT NULL,
          estimated_cost REAL DEFAULT NULL,
          currency TEXT NOT NULL DEFAULT 'CNY',
          pricing_snapshot TEXT DEFAULT '{}',
          usage_source TEXT NOT NULL DEFAULT 'unknown',
          status TEXT NOT NULL DEFAULT 'success',
          error_message TEXT DEFAULT '',
          duration_ms INTEGER NOT NULL DEFAULT 0,
          shanghai_date TEXT NOT NULL,
          shanghai_month TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS question_ai_conversations (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '新对话',
          mode TEXT NOT NULL DEFAULT 'hint',
          summary_memory TEXT DEFAULT '',
          compressed_until_seq INTEGER NOT NULL DEFAULT 0,
          message_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_ai_messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          seq INTEGER NOT NULL DEFAULT 0,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
          content TEXT NOT NULL,
          quoted_text TEXT DEFAULT '',
          mode TEXT DEFAULT 'detailed',
          is_bookmarked INTEGER NOT NULL DEFAULT 0,
          added_to_note INTEGER NOT NULL DEFAULT 0,
          usage_log_id TEXT DEFAULT NULL,
          prompt_tokens INTEGER DEFAULT NULL,
          completion_tokens INTEGER DEFAULT NULL,
          total_tokens INTEGER DEFAULT NULL,
          estimated_cost REAL DEFAULT NULL,
          currency TEXT DEFAULT 'CNY',
          usage_source TEXT DEFAULT 'unknown',
          status TEXT NOT NULL DEFAULT 'completed',
          created_at TEXT NOT NULL,
          FOREIGN KEY (conversation_id) REFERENCES question_ai_conversations(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
      `);

      // 2. Ensure batch_jobs tracks triggering user_id for accurate background attribution
      ensureColumn(db, 'batch_jobs', 'user_id', "TEXT DEFAULT 'admin-default'");

      // 3. Seed default DeepSeek official CNY pricing (admin can customize anytime)
      const seedPrice = db.prepare(`
        INSERT OR IGNORE INTO ai_model_pricing
          (id, model_pattern, provider, currency, cache_hit_per_1m, cache_miss_per_1m, output_per_1m, is_high_cost, effective_from, notes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      seedPrice.run(
        'price-deepseek-chat',
        'deepseek-chat',
        'deepseek',
        'CNY',
        0.2,
        2.0,
        3.0,
        0,
        now,
        'DeepSeek-V3/V3.2 默认参考价（可在后台按实际渠道成本修改）',
        now
      );
      seedPrice.run(
        'price-deepseek-reasoner',
        'deepseek-reasoner',
        'deepseek',
        'CNY',
        0.2,
        2.0,
        3.0,
        1,
        now,
        'DeepSeek-R1/Reasoner 推理模型默认参考价（标记为高成本模型）',
        now
      );

      // 4. Create indexes for fast analytics & per-user isolation
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_ai_usage_user_date ON ai_usage_logs(user_id, shanghai_date);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_user_month ON ai_usage_logs(user_id, shanghai_month);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_date ON ai_usage_logs(shanghai_date);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_month ON ai_usage_logs(shanghai_month);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_feature ON ai_usage_logs(feature, shanghai_date);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_course ON ai_usage_logs(course_id, shanghai_date);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_model ON ai_usage_logs(model, shanghai_date);
        CREATE INDEX IF NOT EXISTS idx_q_ai_conv_user_q ON question_ai_conversations(user_id, question_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_q_ai_msg_conv_seq ON question_ai_messages(conversation_id, seq ASC);
        CREATE INDEX IF NOT EXISTS idx_q_ai_msg_user_bm ON question_ai_messages(user_id, is_bookmarked);
      `);
    },
  },
  {
    version: '20261230_007_isolation_and_exam_lifecycle',
    description:
      'Add private question ownership (owner_user_id), exam lifecycle timing/draft versioning, Asia/Shanghai attempt date, legacy ownership audit flags, and multi-user indexes',
    up: (db) => {
      // 1. Separate public shared bank (owner_user_id IS NULL) from student-generated private questions
      ensureColumn(db, 'questions', 'owner_user_id', 'TEXT DEFAULT NULL');

      // 2. Mock exam persistent timing & optimistic draft versioning
      ensureColumn(db, 'exams', 'timing_mode', "TEXT NOT NULL DEFAULT 'timed'");
      ensureColumn(db, 'exams', 'paused_seconds', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'exams', 'paused_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exams', 'expires_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exams', 'draft_version', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'exams', 'draft_updated_at', "TEXT DEFAULT ''");

      // Backfill expires_at for existing in-progress timed mock exams
      const inProgressExams = db
        .prepare("SELECT id, duration_minutes, started_at, paused_seconds FROM exams WHERE status = 'in_progress' AND duration_minutes > 0 AND (expires_at IS NULL OR expires_at = '')")
        .all() as Array<{ id: string; duration_minutes: number; started_at: string; paused_seconds: number }>;
      const updExp = db.prepare('UPDATE exams SET expires_at = ? WHERE id = ?');
      for (const ex of inProgressExams) {
        const startMs = new Date(ex.started_at).getTime();
        if (!Number.isNaN(startMs)) {
          const expIso = new Date(startMs + (ex.duration_minutes * 60 + (ex.paused_seconds || 0)) * 1000).toISOString();
          updExp.run(expIso, ex.id);
        }
      }

      // 3. Asia/Shanghai learning date on question_attempts + backfill
      ensureColumn(db, 'question_attempts', 'shanghai_date', "TEXT DEFAULT ''");
      const missingDates = db
        .prepare("SELECT id, attempted_at FROM question_attempts WHERE shanghai_date IS NULL OR shanghai_date = ''")
        .all() as Array<{ id: string; attempted_at: string }>;
      const updAttemptDate = db.prepare('UPDATE question_attempts SET shanghai_date = ? WHERE id = ?');
      for (const row of missingDates) {
        updAttemptDate.run(getShanghaiDate(row.attempted_at), row.id);
      }

      // 4. Legacy ownership audit flags (keep verified rows intact; mark ambiguous/orphan rows without copying to new users)
      ensureColumn(db, 'exams', 'ownership_status', "TEXT NOT NULL DEFAULT 'verified'");
      ensureColumn(db, 'question_attempts', 'ownership_status', "TEXT NOT NULL DEFAULT 'verified'");
      ensureColumn(db, 'mistake_records', 'ownership_status', "TEXT NOT NULL DEFAULT 'verified'");
      ensureColumn(db, 'flashcards', 'ownership_status', "TEXT NOT NULL DEFAULT 'verified'");
      ensureColumn(db, 'study_plans', 'ownership_status', "TEXT NOT NULL DEFAULT 'verified'");

      // Mark any personal record whose user_id does not match an existing user as 'pending_confirm' (never deleted or duplicated)
      for (const tbl of ['exams', 'question_attempts', 'mistake_records', 'flashcards', 'study_plans']) {
        db.exec(`
          UPDATE ${tbl}
          SET ownership_status = 'pending_confirm'
          WHERE user_id IS NULL OR user_id = '' OR user_id NOT IN (SELECT id FROM users);
        `);
      }

      // 5. Indexes for multi-user stats, visibility filtering, and exam deletion cleanup
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_questions_owner ON questions(course_id, owner_user_id, type);
        CREATE INDEX IF NOT EXISTS idx_attempts_user_shanghai ON question_attempts(user_id, shanghai_date);
        CREATE INDEX IF NOT EXISTS idx_attempts_exam_user ON question_attempts(exam_id, user_id);
        CREATE INDEX IF NOT EXISTS idx_exam_items_question ON exam_items(question_id);
      `);
    },
  },
  {
    version: '20261230_008_multi_provider_and_global_tutor',
    description:
      'Add multi-provider (DeepSeek + Gemini) secure config, per-provider user quotas & preferences, multi-currency pricing keys, and unified global AI teacher conversations & messages',
    up: (db) => {
      const now = new Date().toISOString();

      // 1. Secure backend-only multi-provider config table
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_providers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          provider_type TEXT NOT NULL CHECK(provider_type IN ('openai_compatible', 'gemini')),
          enabled INTEGER NOT NULL DEFAULT 0,
          api_base_url TEXT NOT NULL DEFAULT '',
          api_key TEXT NOT NULL DEFAULT '',
          default_model TEXT NOT NULL DEFAULT '',
          available_models_json TEXT NOT NULL DEFAULT '[]',
          student_allowed_models_json TEXT NOT NULL DEFAULT '[]',
          supports_vision INTEGER NOT NULL DEFAULT 0,
          supports_tools INTEGER NOT NULL DEFAULT 1,
          notes TEXT DEFAULT '',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_conversations (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT DEFAULT NULL,
          question_id TEXT DEFAULT NULL,
          chapter_id TEXT DEFAULT NULL,
          scope_type TEXT NOT NULL DEFAULT 'global',
          provider_id TEXT NOT NULL DEFAULT 'deepseek',
          model_name TEXT NOT NULL DEFAULT '',
          teaching_mode TEXT NOT NULL DEFAULT 'auto',
          title TEXT NOT NULL DEFAULT '新对话',
          is_pinned INTEGER NOT NULL DEFAULT 0,
          summary_memory TEXT DEFAULT '',
          compressed_until_seq INTEGER NOT NULL DEFAULT 0,
          message_count INTEGER NOT NULL DEFAULT 0,
          context_snapshot_json TEXT DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS ai_messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          seq INTEGER NOT NULL DEFAULT 0,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool')),
          content TEXT NOT NULL,
          provider_id TEXT DEFAULT '',
          model_name TEXT DEFAULT '',
          quoted_text TEXT DEFAULT '',
          context_snapshot_json TEXT DEFAULT '{}',
          attachments_json TEXT DEFAULT '[]',
          tool_calls_json TEXT DEFAULT '[]',
          ui_actions_json TEXT DEFAULT '[]',
          pending_confirmation_json TEXT DEFAULT NULL,
          is_bookmarked INTEGER NOT NULL DEFAULT 0,
          added_to_note INTEGER NOT NULL DEFAULT 0,
          usage_log_id TEXT DEFAULT NULL,
          prompt_tokens INTEGER DEFAULT NULL,
          completion_tokens INTEGER DEFAULT NULL,
          total_tokens INTEGER DEFAULT NULL,
          cache_hit_tokens INTEGER DEFAULT NULL,
          reasoning_tokens INTEGER DEFAULT NULL,
          estimated_cost REAL DEFAULT NULL,
          currency TEXT DEFAULT 'CNY',
          usage_source TEXT DEFAULT 'unknown',
          duration_ms INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'completed',
          created_at TEXT NOT NULL,
          FOREIGN KEY (conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
      `);

      // 2. Extend ai_usage_logs with conversation_id, raw_usage_json, modality_tokens_json
      ensureColumn(db, 'ai_usage_logs', 'conversation_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'ai_usage_logs', 'raw_usage_json', "TEXT DEFAULT '{}'");
      ensureColumn(db, 'ai_usage_logs', 'modality_tokens_json', "TEXT DEFAULT '{}'");

      // 3. Extend ai_user_quotas with teacher preferences & per-provider permissions/limits
      ensureColumn(db, 'ai_user_quotas', 'preferred_provider', "TEXT DEFAULT ''");
      ensureColumn(db, 'ai_user_quotas', 'preferred_model', "TEXT DEFAULT ''");
      ensureColumn(db, 'ai_user_quotas', 'allow_deepseek', 'INTEGER NOT NULL DEFAULT 1');
      ensureColumn(db, 'ai_user_quotas', 'allow_gemini', 'INTEGER NOT NULL DEFAULT 1');
      ensureColumn(db, 'ai_user_quotas', 'allowed_models_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'ai_user_quotas', 'deepseek_daily_token_limit', 'INTEGER DEFAULT NULL');
      ensureColumn(db, 'ai_user_quotas', 'deepseek_monthly_token_limit', 'INTEGER DEFAULT NULL');
      ensureColumn(db, 'ai_user_quotas', 'gemini_daily_token_limit', 'INTEGER DEFAULT NULL');
      ensureColumn(db, 'ai_user_quotas', 'gemini_monthly_token_limit', 'INTEGER DEFAULT NULL');

      // 4. Rebuild ai_model_pricing so UNIQUE is (provider, model_pattern) instead of model_pattern alone
      const pricingSqlRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_model_pricing'")
        .get() as { sql?: string } | undefined;
      if (pricingSqlRow?.sql && !pricingSqlRow.sql.includes('UNIQUE (provider, model_pattern)')) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          BEGIN;
          CREATE TABLE ai_model_pricing_v2 (
            id TEXT PRIMARY KEY,
            model_pattern TEXT NOT NULL,
            provider TEXT NOT NULL DEFAULT 'deepseek',
            currency TEXT NOT NULL DEFAULT 'CNY',
            cache_hit_per_1m REAL NOT NULL DEFAULT 0.2,
            cache_miss_per_1m REAL NOT NULL DEFAULT 2.0,
            output_per_1m REAL NOT NULL DEFAULT 3.0,
            is_high_cost INTEGER NOT NULL DEFAULT 0,
            effective_from TEXT NOT NULL,
            notes TEXT DEFAULT '',
            updated_at TEXT NOT NULL,
            UNIQUE (provider, model_pattern)
          );
          INSERT OR IGNORE INTO ai_model_pricing_v2
            (id, model_pattern, provider, currency, cache_hit_per_1m, cache_miss_per_1m, output_per_1m, is_high_cost, effective_from, notes, updated_at)
          SELECT id, model_pattern, COALESCE(NULLIF(provider, ''), 'deepseek'), currency, cache_hit_per_1m, cache_miss_per_1m, output_per_1m, is_high_cost, effective_from, notes, updated_at
          FROM ai_model_pricing;
          DROP TABLE ai_model_pricing;
          ALTER TABLE ai_model_pricing_v2 RENAME TO ai_model_pricing;
          COMMIT;
        `);
        db.exec('PRAGMA foreign_keys = ON;');
      }

      // 5. Migrate legacy settings (apiBaseUrl / apiKey / modelName) into ai_providers('deepseek') + seed Gemini
      const hasSettingsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()
      );
      const readLegacy = (key: string, fallback = '') => {
        if (!hasSettingsTable) return fallback;
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
        return row?.value ?? fallback;
      };
      const legacyBase = readLegacy('apiBaseUrl', 'https://api.deepseek.com/v1').trim() || 'https://api.deepseek.com/v1';
      const legacyKey = readLegacy('apiKey', '').trim();
      const legacyModel = readLegacy('modelName', 'deepseek-chat').trim() || 'deepseek-chat';
      const dsModels = Array.from(new Set([legacyModel, 'deepseek-chat', 'deepseek-reasoner']));

      const insProvider = db.prepare(`
        INSERT OR IGNORE INTO ai_providers
          (id, name, provider_type, enabled, api_base_url, api_key, default_model, available_models_json, student_allowed_models_json, supports_vision, supports_tools, notes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insProvider.run(
        'deepseek',
        'DeepSeek 老师',
        'openai_compatible',
        1,
        legacyBase,
        legacyKey,
        legacyModel,
        JSON.stringify(dsModels),
        JSON.stringify(dsModels),
        0,
        1,
        '兼容 DeepSeek 官方及 OpenAI 协议接口，适合理工科推导、刷题解析与中文精讲',
        now
      );
      insProvider.run(
        'gemini',
        'Gemini 老师',
        'gemini',
        0,
        'https://generativelanguage.googleapis.com/v1beta',
        '',
        'gemini-2.5-flash',
        JSON.stringify(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite']),
        JSON.stringify(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite']),
        1,
        1,
        'Google Gemini 官方接口，原生支持多模态看图识题、长上下文与工具调用（模型列表可动态拉取）',
        now
      );

      // 6. Seed editable Gemini USD reference pricing (admin can modify anytime; historical snapshots never mutate)
      const seedPrice = db.prepare(`
        INSERT OR IGNORE INTO ai_model_pricing
          (id, model_pattern, provider, currency, cache_hit_per_1m, cache_miss_per_1m, output_per_1m, is_high_cost, effective_from, notes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      seedPrice.run(
        'price-gemini-2.5-flash',
        'gemini-2.5-flash',
        'gemini',
        'USD',
        0.075,
        0.3,
        2.5,
        0,
        now,
        'Gemini 2.5 Flash 参考单价（USD/1M，可在后台按实际计费修改）',
        now
      );
      seedPrice.run(
        'price-gemini-2.5-flash-lite',
        'gemini-2.5-flash-lite',
        'gemini',
        'USD',
        0.025,
        0.1,
        0.4,
        0,
        now,
        'Gemini 2.5 Flash-Lite 参考单价（USD/1M，可在后台修改）',
        now
      );
      seedPrice.run(
        'price-gemini-2.5-pro',
        'gemini-2.5-pro',
        'gemini',
        'USD',
        0.3125,
        1.25,
        10.0,
        1,
        now,
        'Gemini 2.5 Pro 参考单价（USD/1M，标记为高成本模型，可在后台修改）',
        now
      );

      // 7. Indexes for global AI teacher & multi-provider usage analytics
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_ai_conv_user_updated ON ai_conversations(user_id, is_pinned DESC, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ai_conv_user_question ON ai_conversations(user_id, question_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ai_msg_conv_seq ON ai_messages(conversation_id, seq ASC);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_provider_date ON ai_usage_logs(provider, shanghai_date);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_conv ON ai_usage_logs(conversation_id);
      `);
    },
  },
  {
    version: '20261230_009_drill_progress_persistence',
    description: 'Create per-user per-course drill_sessions and drill_drafts tables for durable drill progress persistence and historical recovery',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS drill_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          round_no INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
          filters_json TEXT NOT NULL DEFAULT '{}',
          question_ids_json TEXT NOT NULL DEFAULT '[]',
          current_question_id TEXT DEFAULT NULL,
          nav_page INTEGER NOT NULL DEFAULT 0,
          version INTEGER NOT NULL DEFAULT 1,
          archived_summary_json TEXT DEFAULT '{}',
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS drill_drafts (
          session_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          user_answer TEXT DEFAULT '',
          user_image_data TEXT DEFAULT '',
          user_diagram_code TEXT DEFAULT '',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (session_id, question_id),
          FOREIGN KEY (session_id) REFERENCES drill_sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_drill_sessions_user_course ON drill_sessions(user_id, course_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_drill_drafts_user_course ON drill_drafts(user_id, course_id);
        CREATE INDEX IF NOT EXISTS idx_exams_user_course_mode ON exams(user_id, course_id, mode, submitted_at DESC);
      `);
    },
  },
  {
    version: '20261230_010_provider_gateway_token',
    description: 'Add optional gateway_token column on ai_providers for Cloudflare AI Gateway (cf-aig-authorization) authentication',
    up: (db) => {
      ensureColumn(db, 'ai_providers', 'gateway_token', "TEXT DEFAULT ''");
    },
  },
  {
    version: '20261230_011_gemini4_pricing_defaults',
    description: 'Seed editable USD reference pricing for Gemini 4 (neon/carbon/hydrogen) and Gemini 3.5 models',
    up: (db) => {
      const now = new Date().toISOString();
      const seedPrice = db.prepare(`
        INSERT OR IGNORE INTO ai_model_pricing
          (id, model_pattern, provider, currency, cache_hit_per_1m, cache_miss_per_1m, output_per_1m, is_high_cost, effective_from, notes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      seedPrice.run('price-gemini-4-neon', 'gemini-4-neon', 'gemini', 'USD', 0.75, 3.0, 15.0, 1, now, 'Gemini 4 Neon 参考单价（USD/1M，可在后台按实际账单修改）', now);
      seedPrice.run('price-gemini-4-carbon', 'gemini-4-carbon', 'gemini', 'USD', 1.0, 4.0, 20.0, 1, now, 'Gemini 4 Carbon 旗舰深度推理参考单价（USD/1M）', now);
      seedPrice.run('price-gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini', 'USD', 0.375, 1.5, 7.5, 0, now, 'Gemini 4 Hydrogen 日常高频参考单价（USD/1M）', now);
      seedPrice.run('price-gemini-3.5-flash', 'gemini-3.5-flash', 'gemini', 'USD', 0.075, 0.3, 2.5, 0, now, 'Gemini 3.5 Flash 参考单价（USD/1M）', now);
      seedPrice.run('price-gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini', 'USD', 0.025, 0.1, 0.4, 0, now, 'Gemini 3.5 Flash-Lite 参考单价（USD/1M）', now);
    },
  },
  {
    version: '20261230_012_exam_grading_recovery',
    description: 'Add durable exam grading job status, heartbeat, retry count, and error fields for crash/restart recovery',
    up: (db) => {
      ensureColumn(db, 'exams', 'grading_job_status', "TEXT NOT NULL DEFAULT 'idle'");
      ensureColumn(db, 'exams', 'grading_started_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exams', 'grading_heartbeat_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exams', 'grading_retry_count', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'exams', 'grading_last_error', "TEXT DEFAULT ''");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_exams_submitted_recovery
        ON exams(status, grading_heartbeat_at);
      `);
    },
  },
  {
    version: '20261230_013_multi_school_library_shelf_and_bank',
    description:
      'Add multi-school course metadata, visibility & publish workflow, personal user_courses shelf, course_members authorization, material privacy, question bank visibility/sharing metadata, and custom course_specialty_modules',
    up: (db) => {
      const now = new Date().toISOString();

      // 1. User school & major metadata
      ensureColumn(db, 'users', 'school', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'users', 'major', "TEXT NOT NULL DEFAULT ''");

      // 2. Course library metadata, visibility & publish workflow
      ensureColumn(db, 'courses', 'school', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'courses', 'major', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'courses', 'semester', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'courses', 'textbook_name', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'courses', 'textbook_edition', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'courses', 'instructor', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'courses', 'category', "TEXT NOT NULL DEFAULT '专业核心'");
      ensureColumn(db, 'courses', 'visibility', "TEXT NOT NULL DEFAULT 'public'");
      ensureColumn(db, 'courses', 'creator_user_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'courses', 'invite_code', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'courses', 'publish_status', "TEXT NOT NULL DEFAULT 'published'");
      ensureColumn(db, 'courses', 'publish_review_note', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'courses', 'forked_from_course_id', 'TEXT DEFAULT NULL');

      const existingAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1").get() as
        | { id: string }
        | undefined;
      const adminId = existingAdmin?.id || DEFAULT_ADMIN_ID;

      db.prepare("UPDATE courses SET creator_user_id = ? WHERE creator_user_id IS NULL").run(adminId);

      // 3. Personal study shelf (decoupled from course access permissions)
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_courses (
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          shelf_status TEXT NOT NULL DEFAULT 'active' CHECK(shelf_status IN ('active', 'archived', 'removed')),
          is_pinned INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          custom_exam_date TEXT NOT NULL DEFAULT '',
          target_score INTEGER DEFAULT NULL,
          priority INTEGER NOT NULL DEFAULT 3,
          custom_scope_summary TEXT NOT NULL DEFAULT '',
          custom_blueprint_json TEXT NOT NULL DEFAULT '',
          joined_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, course_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS course_members (
          course_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          member_role TEXT NOT NULL DEFAULT 'member' CHECK(member_role IN ('owner', 'editor', 'member')),
          joined_via TEXT NOT NULL DEFAULT 'direct',
          created_at TEXT NOT NULL,
          PRIMARY KEY (course_id, user_id),
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS course_specialty_modules (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          group_name TEXT NOT NULL DEFAULT '自定义专项',
          title TEXT NOT NULL,
          badge TEXT NOT NULL DEFAULT '专项训练',
          scope_status TEXT NOT NULL DEFAULT 'must_exam',
          allowed_types_json TEXT NOT NULL DEFAULT '[]',
          kp_ids_json TEXT NOT NULL DEFAULT '[]',
          match_keywords_json TEXT NOT NULL DEFAULT '[]',
          core_formulas TEXT NOT NULL DEFAULT '',
          solving_steps_json TEXT NOT NULL DEFAULT '[]',
          common_mistakes_json TEXT NOT NULL DEFAULT '[]',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_by TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );
      `);

      // Backfill existing users into existing public courses so migration preserves their visible shelf
      const existingUsers = db.prepare('SELECT id FROM users').all() as Array<{ id: string }>;
      const existingPublicCourses = db
        .prepare("SELECT id, creator_user_id FROM courses WHERE visibility = 'public' ORDER BY CASE WHEN exam_date = '' THEN 1 ELSE 0 END, exam_date ASC, created_at ASC")
        .all() as Array<{ id: string; creator_user_id: string | null }>;

      const insShelf = db.prepare(`
        INSERT OR IGNORE INTO user_courses
          (user_id, course_id, shelf_status, is_pinned, sort_order, custom_exam_date, target_score, priority, joined_at, updated_at)
        VALUES (?, ?, 'active', 0, ?, '', ?, 3, ?, ?)
      `);
      for (const u of existingUsers) {
        existingPublicCourses.forEach((c, idx) => {
          const goal = db
            .prepare('SELECT target_score FROM user_course_goals WHERE user_id = ? AND course_id = ?')
            .get(u.id, c.id) as { target_score: number } | undefined;
          insShelf.run(u.id, c.id, idx, goal ? Number(goal.target_score) : null, now, now);
        });
      }

      // Backfill course owners in course_members
      const allCourses = db.prepare('SELECT id, creator_user_id FROM courses').all() as Array<{
        id: string;
        creator_user_id: string | null;
      }>;
      const insMember = db.prepare(`
        INSERT OR IGNORE INTO course_members (course_id, user_id, member_role, joined_via, created_at)
        VALUES (?, ?, 'owner', 'owner', ?)
      `);
      for (const c of allCourses) {
        const ownerId = c.creator_user_id || adminId;
        const userExists = db.prepare('SELECT id FROM users WHERE id = ?').get(ownerId);
        if (userExists) {
          insMember.run(c.id, ownerId, now);
        }
      }

      // 4. Material privacy (personal uploads default private; course creator/admin shared materials remain course_shared)
      ensureColumn(db, 'materials', 'owner_user_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'materials', 'visibility', "TEXT NOT NULL DEFAULT 'course_shared'");
      ensureColumn(db, 'materials', 'uploaded_by_user_id', 'TEXT DEFAULT NULL');
      db.prepare("UPDATE materials SET uploaded_by_user_id = ? WHERE uploaded_by_user_id IS NULL").run(adminId);

      // 5. Question bank visibility, provenance & sharing workflow (100% compatible with owner_user_id)
      ensureColumn(db, 'questions', 'visibility', "TEXT NOT NULL DEFAULT 'public'");
      ensureColumn(db, 'questions', 'creator_user_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'questions', 'generation_model', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'questions', 'origin_exam_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'questions', 'origin_question_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'questions', 'share_status', "TEXT NOT NULL DEFAULT 'none'");
      ensureColumn(db, 'questions', 'share_submitted_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'questions', 'share_reviewed_by', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'questions', 'share_review_note', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'questions', 'shared_from_question_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'questions', 'usage_count', 'INTEGER NOT NULL DEFAULT 0');

      db.prepare("UPDATE questions SET visibility = 'private', creator_user_id = COALESCE(creator_user_id, owner_user_id) WHERE owner_user_id IS NOT NULL").run();
      db.prepare("UPDATE questions SET visibility = 'public', creator_user_id = COALESCE(creator_user_id, ?) WHERE owner_user_id IS NULL").run(adminId);

      // Backfill question usage_count from historical attempts (idempotent)
      db.exec(`
        UPDATE questions
        SET usage_count = COALESCE((
          SELECT COUNT(*) FROM question_attempts qa WHERE qa.question_id = questions.id
        ), 0)
        WHERE usage_count = 0;
      `);

      // 6. Indexes for library filtering, personal shelf, members, and question bank
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_courses_visibility_school ON courses(visibility, publish_status, school, major, semester);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_courses_invite_code ON courses(invite_code) WHERE invite_code IS NOT NULL AND invite_code != '';
        CREATE INDEX IF NOT EXISTS idx_user_courses_user_status ON user_courses(user_id, shelf_status, is_pinned DESC, sort_order ASC);
        CREATE INDEX IF NOT EXISTS idx_course_members_user ON course_members(user_id, course_id);
        CREATE INDEX IF NOT EXISTS idx_materials_course_vis ON materials(course_id, visibility, owner_user_id);
        CREATE INDEX IF NOT EXISTS idx_questions_visibility_share ON questions(course_id, visibility, share_status, owner_user_id);
        CREATE INDEX IF NOT EXISTS idx_questions_creator ON questions(creator_user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_course_specialty_course ON course_specialty_modules(course_id, sort_order ASC);
      `);
    },
  },
  {
    version: '20261230_014_security_hardening',
    description:
      'Add security_audit_logs table, hashed session token storage, idle/reauth session metadata, and admin TOTP 2FA columns',
    up: (db) => {
      // 1. Dedicated security audit log table (strictly redacted payloads)
      db.exec(`
        CREATE TABLE IF NOT EXISTS security_audit_logs (
          id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          actor_user_id TEXT DEFAULT NULL,
          actor_username TEXT NOT NULL DEFAULT '',
          target_user_id TEXT DEFAULT NULL,
          ip_address TEXT NOT NULL DEFAULT '',
          user_agent TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'success' CHECK(status IN ('success', 'failure', 'denied')),
          detail_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_security_audit_created ON security_audit_logs(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_security_audit_event ON security_audit_logs(event_type, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_security_audit_actor ON security_audit_logs(actor_user_id, created_at DESC);
      `);

      // 2. Admin TOTP 2FA & password metadata on users
      ensureColumn(db, 'users', 'totp_secret_enc', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'users', 'totp_recovery_hashes_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'users', 'password_changed_at', "TEXT NOT NULL DEFAULT ''");

      // 3. Session hardening columns on user_sessions (hashed token storage + opaque session_id + idle/reauth tracking)
      ensureColumn(db, 'user_sessions', 'session_id', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'user_sessions', 'token_hash', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'user_sessions', 'ip_address', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'user_sessions', 'idle_expires_at', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'user_sessions', 'reauthenticated_at', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'user_sessions', 'revoked_at', 'TEXT DEFAULT NULL');

      // Migrate any legacy plaintext tokens in user_sessions -> SHA-256 hash so ZERO plaintext tokens remain at rest
      const existingSessions = db
        .prepare('SELECT token, user_id, created_at, last_seen_at, session_id, token_hash FROM user_sessions')
        .all() as Array<{
        token: string;
        user_id: string;
        created_at: string;
        last_seen_at: string;
        session_id: string;
        token_hash: string;
      }>;

      const updateSessionStmt = db.prepare(`
        UPDATE user_sessions
        SET token = ?, session_id = ?, token_hash = ?, reauthenticated_at = COALESCE(NULLIF(reauthenticated_at, ''), ?)
        WHERE token = ?
      `);

      for (const s of existingSessions) {
        const alreadyHashed = s.token.startsWith('h:') && s.token_hash.length === 64;
        const nextHash = s.token_hash.length === 64
          ? s.token_hash
          : crypto.createHash('sha256').update(s.token).digest('hex');
        const nextTokenKey = alreadyHashed ? s.token : `h:${nextHash}`;
        const nextSessionId = s.session_id || crypto.randomBytes(10).toString('hex');
        if (!alreadyHashed || !s.session_id || !s.token_hash) {
          updateSessionStmt.run(nextTokenKey, nextSessionId, nextHash, s.created_at || new Date().toISOString(), s.token);
        }
      }

      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_user_sessions_token_hash ON user_sessions(token_hash) WHERE token_hash != '';
        CREATE INDEX IF NOT EXISTS idx_user_sessions_session_id ON user_sessions(session_id);
      `);
    },
  },
  {
    version: '20261230_015_multi_currency_quotas',
    description: 'Add independent USD daily/monthly cost limits to ai_user_quotas for strict multi-currency quota isolation',
    up: (db) => {
      ensureColumn(db, 'ai_user_quotas', 'daily_cost_limit_usd', 'REAL DEFAULT NULL');
      ensureColumn(db, 'ai_user_quotas', 'monthly_cost_limit_usd', 'REAL DEFAULT NULL');
    },
  },
  {
    version: '20261230_016_add_proof_question_type',
    description: 'Expand questions.type CHECK constraint to support mathematical proof questions (proof) while preserving all columns and indexes',
    up: (db) => {
      const qSchemaRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'questions'")
        .get() as { sql?: string } | undefined;

      if (qSchemaRow?.sql && !qSchemaRow.sql.includes("'proof'")) {
        const savedIndexes = (
          db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'questions' AND sql IS NOT NULL")
            .all() as Array<{ sql: string }>
        ).map((r) => r.sql);

        const existingCols = Array.from(getColumnNames(db, 'questions'));
        const colCsv = existingCols.map((c) => `"${c}"`).join(', ');

        let createV2Sql = qSchemaRow.sql.replace(
          /^CREATE\s+TABLE\s+(?:"?questions"?)/i,
          'CREATE TABLE "questions_proof_v2"'
        );
        if (createV2Sql.includes("'code_fill'")) {
          createV2Sql = createV2Sql.replace("'code_fill'", "'code_fill', 'proof'");
        } else {
          createV2Sql = createV2Sql.replace("'analysis'", "'analysis', 'modeling', 'material_analysis', 'code_reading', 'code_fill', 'proof'");
        }

        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec('BEGIN TRANSACTION;');
        try {
          db.exec(createV2Sql);
          db.exec(`INSERT INTO "questions_proof_v2" (${colCsv}) SELECT ${colCsv} FROM "questions";`);
          db.exec('DROP TABLE "questions";');
          db.exec('ALTER TABLE "questions_proof_v2" RENAME TO "questions";');
          for (const idxSql of savedIndexes) {
            db.exec(idxSql);
          }
          db.exec('CREATE INDEX IF NOT EXISTS idx_questions_course ON questions(course_id, type);');
          db.exec('COMMIT;');
        } catch (err) {
          try {
            db.exec('ROLLBACK;');
          } catch {
            // ignore
          }
          throw err;
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
      }
    },
  },
  {
    version: '20261230_017_shared_ai_bank_and_paper_library',
    description:
      'Add 6-state question quality_status, stem+options fingerprint, shared candidate metadata, question_feedbacks moderation table, shared exam_templates paper library, and mock exam reuse/token telemetry',
    up: (db) => {
      // 1. Additive quality & sharing columns on questions (NEVER auto-publishes existing private questions!)
      ensureColumn(db, 'questions', 'quality_status', "TEXT NOT NULL DEFAULT 'unverified'");
      ensureColumn(db, 'questions', 'normalized_fingerprint', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'questions', 'generation_scope', "TEXT NOT NULL DEFAULT 'course_shared'");
      ensureColumn(db, 'questions', 'is_shared_candidate', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'questions', 'feedback_count', 'INTEGER NOT NULL DEFAULT 0');

      // Backfill quality_status idempotently from verified_status
      db.exec(`
        UPDATE questions
        SET quality_status = CASE verified_status
          WHEN 'human_verified' THEN 'human_verified'
          WHEN 'ai_consistent' THEN 'ai_reviewed'
          WHEN 'ai_conflict' THEN 'disputed'
          ELSE 'unverified'
        END
        WHERE quality_status = 'unverified' AND verified_status != 'unverified';
      `);

      // Keep existing private questions strictly private & marked private_custom; existing public AI questions marked as shared candidates
      db.exec(`
        UPDATE questions
        SET generation_scope = 'private_custom', is_shared_candidate = 0
        WHERE owner_user_id IS NOT NULL;

        UPDATE questions
        SET is_shared_candidate = 1
        WHERE owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public' AND COALESCE(is_ai_generated, 0) = 1;
      `);

      // 2. User question error feedback & admin review table
      db.exec(`
        CREATE TABLE IF NOT EXISTS question_feedbacks (
          id TEXT PRIMARY KEY,
          question_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          issue_type TEXT NOT NULL DEFAULT 'wrong_answer',
          description TEXT NOT NULL,
          suggested_answer TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved', 'dismissed')),
          admin_note TEXT NOT NULL DEFAULT '',
          reviewed_by TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          resolved_at TEXT DEFAULT NULL,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
      `);

      // 3. Shared Mock Exam Paper Library (templates decoupled from personal exam attempts!)
      db.exec(`
        CREATE TABLE IF NOT EXISTS exam_templates (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          question_items_json TEXT NOT NULL,
          blueprint_json TEXT NOT NULL DEFAULT '{}',
          duration_minutes INTEGER NOT NULL DEFAULT 120,
          total_score REAL NOT NULL DEFAULT 100,
          difficulty_label TEXT NOT NULL DEFAULT 'medium',
          scope_coverage_json TEXT NOT NULL DEFAULT '{}',
          source_mode TEXT NOT NULL DEFAULT 'hybrid',
          verified_status TEXT NOT NULL DEFAULT 'unverified' CHECK(verified_status IN ('unverified', 'ai_reviewed', 'human_verified', 'disputed', 'disabled')),
          creator_user_id TEXT NOT NULL,
          origin_exam_id TEXT DEFAULT NULL,
          usage_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (creator_user_id) REFERENCES users(id) ON DELETE CASCADE
        );
      `);

      // 4. Mock exam assembly telemetry & template reference columns on personal exams
      ensureColumn(db, 'exams', 'template_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exams', 'reused_question_count', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'exams', 'generated_question_count', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'exams', 'generation_tokens', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'exams', 'generation_cost', 'REAL DEFAULT NULL');
      ensureColumn(db, 'exams', 'generation_currency', "TEXT NOT NULL DEFAULT 'CNY'");

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_questions_quality_fp ON questions(course_id, quality_status, normalized_fingerprint);
        CREATE INDEX IF NOT EXISTS idx_q_feedback_course_status ON question_feedbacks(course_id, status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_q_feedback_question ON question_feedbacks(question_id, status);
        CREATE INDEX IF NOT EXISTS idx_exam_templates_course ON exam_templates(course_id, verified_status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_exams_template ON exams(template_id, user_id);
      `);
    },
  },
  {
    version: '20261230_018_question_media_and_assets',
    description:
      'Add persistent question_media and material_media asset tables, missing-image audit metadata columns, and media access indexes',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS material_media (
          id TEXT PRIMARY KEY,
          material_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          page_number INTEGER DEFAULT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          original_ref TEXT DEFAULT '',
          caption TEXT DEFAULT '',
          context_text TEXT DEFAULT '',
          storage_path TEXT NOT NULL,
          mime_type TEXT NOT NULL DEFAULT 'image/png',
          file_size INTEGER NOT NULL DEFAULT 0,
          width INTEGER DEFAULT NULL,
          height INTEGER DEFAULT NULL,
          extraction_method TEXT NOT NULL DEFAULT 'unknown',
          bbox_json TEXT DEFAULT NULL,
          visibility TEXT NOT NULL DEFAULT 'public',
          owner_user_id TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (material_id) REFERENCES materials(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_media (
          id TEXT PRIMARY KEY,
          question_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('stem', 'option', 'sub_question', 'explanation', 'reference_answer')),
          option_key TEXT DEFAULT '',
          sub_question_id TEXT DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          caption TEXT DEFAULT '',
          alt_text TEXT DEFAULT '',
          storage_path TEXT NOT NULL,
          mime_type TEXT NOT NULL DEFAULT 'image/png',
          file_size INTEGER NOT NULL DEFAULT 0,
          width INTEGER DEFAULT NULL,
          height INTEGER DEFAULT NULL,
          source_material_id TEXT DEFAULT NULL,
          source_page INTEGER DEFAULT NULL,
          source_question_no TEXT DEFAULT '',
          extraction_method TEXT NOT NULL DEFAULT 'manual_upload',
          bbox_json TEXT DEFAULT NULL,
          visibility TEXT NOT NULL DEFAULT 'public',
          owner_user_id TEXT DEFAULT NULL,
          uploaded_by_user_id TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );
      `);

      ensureColumn(db, 'questions', 'needs_image', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'questions', 'missing_image_reason', "TEXT DEFAULT ''");
      ensureColumn(db, 'questions', 'image_review_status', "TEXT NOT NULL DEFAULT 'none'");
      ensureColumn(db, 'questions', 'source_material_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'questions', 'source_page', 'INTEGER DEFAULT NULL');
      ensureColumn(db, 'questions', 'source_question_no', "TEXT DEFAULT ''");

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_question_media_q_role ON question_media(question_id, role, sort_order ASC);
        CREATE INDEX IF NOT EXISTS idx_question_media_course ON question_media(course_id, visibility, owner_user_id);
        CREATE INDEX IF NOT EXISTS idx_material_media_mat_page ON material_media(material_id, page_number, sort_order ASC);
        CREATE INDEX IF NOT EXISTS idx_material_media_course ON material_media(course_id, visibility, owner_user_id);
        CREATE INDEX IF NOT EXISTS idx_questions_needs_image ON questions(course_id, needs_image, image_review_status);
      `);
    },
  },
  {
    version: '20261230_019_kp_link_management_and_jobs',
    description: 'Add KP link status metadata (no_match / suggested KP), link review metadata, and multi-currency batch job metering columns',
    up: (db) => {
      ensureColumn(db, 'questions', 'kp_link_state', "TEXT NOT NULL DEFAULT 'unassessed'");
      ensureColumn(db, 'questions', 'suggested_kp_name', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'question_knowledge_points', 'reviewed_by_user_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'question_knowledge_points', 'reviewed_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'batch_jobs', 'estimated_cost_usd', 'REAL NOT NULL DEFAULT 0');
      ensureColumn(db, 'batch_jobs', 'currency', "TEXT NOT NULL DEFAULT 'CNY'");
      ensureColumn(db, 'batch_jobs', 'actual_tokens', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'batch_jobs', 'actual_cost', 'REAL NOT NULL DEFAULT 0');
      ensureColumn(db, 'batch_jobs', 'provider', "TEXT NOT NULL DEFAULT ''");

      // Backfill kp_link_state cleanly from existing confirmed/pending links without altering any link rows
      db.exec(`
        UPDATE questions
        SET kp_link_state = 'linked'
        WHERE kp_link_state = 'unassessed'
          AND EXISTS (SELECT 1 FROM question_knowledge_points qkp WHERE qkp.question_id = questions.id AND qkp.status = 'confirmed');
        UPDATE questions
        SET kp_link_state = 'pending_review'
        WHERE kp_link_state = 'unassessed'
          AND EXISTS (SELECT 1 FROM question_knowledge_points qkp WHERE qkp.question_id = questions.id AND qkp.status = 'pending_review');
        CREATE INDEX IF NOT EXISTS idx_questions_kp_link_state ON questions(course_id, owner_user_id, kp_link_state);
        CREATE INDEX IF NOT EXISTS idx_qkp_status_conf ON question_knowledge_points(status, confidence DESC);
        CREATE INDEX IF NOT EXISTS idx_batch_jobs_course_type ON batch_jobs(course_id, job_type, created_at DESC);
      `);
    },
  },
  {
    version: '20261231_020_skim_drill_mode',
    description:
      'Add independent skim_rounds, skim_records, and permission-scoped question_hint_cache tables for Quick-Review (Skim) drill mode',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS skim_rounds (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          round_no INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
          current_question_id TEXT DEFAULT NULL,
          filter_mode TEXT NOT NULL DEFAULT 'all',
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS skim_records (
          id TEXT PRIMARY KEY,
          round_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          viewed INTEGER NOT NULL DEFAULT 1,
          max_hint_level INTEGER NOT NULL DEFAULT 0,
          answer_revealed INTEGER NOT NULL DEFAULT 0,
          has_idea INTEGER NOT NULL DEFAULT 0,
          is_important INTEGER NOT NULL DEFAULT 0,
          view_count INTEGER NOT NULL DEFAULT 1,
          thinking_seconds INTEGER NOT NULL DEFAULT 0,
          last_viewed_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(round_id, question_id),
          FOREIGN KEY (round_id) REFERENCES skim_rounds(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_hint_cache (
          id TEXT PRIMARY KEY,
          question_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          hint_level INTEGER NOT NULL CHECK(hint_level IN (1, 2)),
          question_version TEXT NOT NULL,
          context_hash TEXT NOT NULL,
          scope_owner_key TEXT NOT NULL DEFAULT 'public',
          payload_json TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'local',
          model TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(question_id, hint_level, question_version, context_hash, scope_owner_key),
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_skim_rounds_user_course ON skim_rounds(user_id, course_id, status, round_no DESC);
        CREATE INDEX IF NOT EXISTS idx_skim_records_round ON skim_records(round_id, last_viewed_at DESC);
        CREATE INDEX IF NOT EXISTS idx_skim_records_user_course ON skim_records(user_id, course_id, question_id);
        CREATE INDEX IF NOT EXISTS idx_hint_cache_lookup ON question_hint_cache(question_id, hint_level, scope_owner_key);
      `);
    },
  },
  {
    version: '20261231_021_batch_fill_hardening',
    description:
      'Expand batch_jobs status CHECK (pausing, partial_completed), add atomic lock/heartbeat columns, and track source_job_id on questions',
    up: (db) => {
      ensureColumn(db, 'questions', 'source_job_id', 'TEXT DEFAULT NULL');

      const tableSql =
        (
          db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'")
            .get() as { sql?: string } | undefined
        )?.sql || '';

      if (tableSql && !tableSql.includes('partial_completed')) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          BEGIN;
          CREATE TABLE batch_jobs_v2 (
            id TEXT PRIMARY KEY,
            course_id TEXT NOT NULL,
            user_id TEXT DEFAULT 'admin-default',
            job_type TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'pausing', 'paused', 'partial_completed', 'completed', 'failed', 'cancelled')),
            total_items INTEGER NOT NULL DEFAULT 0,
            completed_items INTEGER NOT NULL DEFAULT 0,
            failed_items INTEGER NOT NULL DEFAULT 0,
            estimated_tokens INTEGER NOT NULL DEFAULT 0,
            estimated_cost_cny REAL NOT NULL DEFAULT 0,
            estimated_cost_usd REAL NOT NULL DEFAULT 0,
            actual_tokens INTEGER NOT NULL DEFAULT 0,
            actual_cost REAL NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'CNY',
            provider TEXT NOT NULL DEFAULT '',
            lock_token TEXT DEFAULT NULL,
            heartbeat_at TEXT DEFAULT NULL,
            config_json TEXT DEFAULT '{}',
            progress_json TEXT DEFAULT '{}',
            error_message TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
          );
          INSERT INTO batch_jobs_v2 (
            id, course_id, user_id, job_type, status, total_items, completed_items, failed_items,
            estimated_tokens, estimated_cost_cny, estimated_cost_usd, actual_tokens, actual_cost,
            currency, provider, config_json, progress_json, error_message, created_at, updated_at
          )
          SELECT
            id, course_id, COALESCE(user_id, 'admin-default'), job_type, status, total_items, completed_items, failed_items,
            estimated_tokens, estimated_cost_cny, COALESCE(estimated_cost_usd, 0), COALESCE(actual_tokens, 0), COALESCE(actual_cost, 0),
            COALESCE(NULLIF(currency, ''), 'CNY'), COALESCE(provider, ''), config_json, progress_json, error_message, created_at, updated_at
          FROM batch_jobs;
          DROP TABLE batch_jobs;
          ALTER TABLE batch_jobs_v2 RENAME TO batch_jobs;
          COMMIT;
        `);
        db.exec('PRAGMA foreign_keys = ON;');
      } else {
        ensureColumn(db, 'batch_jobs', 'lock_token', 'TEXT DEFAULT NULL');
        ensureColumn(db, 'batch_jobs', 'heartbeat_at', 'TEXT DEFAULT NULL');
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_batch_jobs_course ON batch_jobs(course_id, status);
        CREATE INDEX IF NOT EXISTS idx_batch_jobs_course_type ON batch_jobs(course_id, job_type, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_questions_course_stem_hash ON questions(course_id, stem_hash);
        CREATE INDEX IF NOT EXISTS idx_questions_source_job ON questions(source_job_id);
      `);
    },
  },
  {
    version: '20261231_022_knowledge_graph_and_lighting',
    description:
      'Add shared kp_relations graph table, per-user user_kp_learning_events auto-lighting log, and per-user user_kp_graph_prefs layout/viewport persistence',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS kp_relations (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          source_kp_id TEXT NOT NULL,
          target_kp_id TEXT NOT NULL,
          relation_type TEXT NOT NULL CHECK(relation_type IN ('prerequisite', 'followup', 'related', 'confusable', 'cross_chapter')),
          strength REAL NOT NULL DEFAULT 0.7,
          source_basis TEXT NOT NULL DEFAULT 'taxonomy',
          confidence REAL NOT NULL DEFAULT 0.85,
          review_status TEXT NOT NULL DEFAULT 'confirmed' CHECK(review_status IN ('confirmed', 'pending', 'rejected')),
          description TEXT NOT NULL DEFAULT '',
          created_by_user_id TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(course_id, source_kp_id, target_kp_id, relation_type),
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (source_kp_id) REFERENCES knowledge_points(id) ON DELETE CASCADE,
          FOREIGN KEY (target_kp_id) REFERENCES knowledge_points(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_kp_learning_events (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          kp_id TEXT NOT NULL,
          event_type TEXT NOT NULL CHECK(event_type IN ('guide_read', 'skim_view', 'skim_hint', 'drill_attempt', 'mistake_retest', 'mock_graded', 'memorize_review')),
          source_ref_id TEXT NOT NULL DEFAULT '',
          shanghai_date TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (kp_id) REFERENCES knowledge_points(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_kp_graph_prefs (
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          preferred_subtab TEXT NOT NULL DEFAULT 'constellation',
          graph_mode TEXT NOT NULL DEFAULT 'all',
          viewport_json TEXT NOT NULL DEFAULT '{}',
          collapsed_chapters_json TEXT NOT NULL DEFAULT '[]',
          node_positions_json TEXT NOT NULL DEFAULT '{}',
          last_seen_lit_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, course_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_kp_relations_course_status ON kp_relations(course_id, review_status);
        CREATE INDEX IF NOT EXISTS idx_kp_relations_endpoints ON kp_relations(source_kp_id, target_kp_id);
        CREATE INDEX IF NOT EXISTS idx_kp_events_user_course_kp ON user_kp_learning_events(user_id, course_id, kp_id, event_type);
        CREATE INDEX IF NOT EXISTS idx_kp_events_user_date ON user_kp_learning_events(user_id, course_id, shanghai_date);
      `);
    },
  },
  {
    version: '20261231_023_kp_cluster_labels',
    description: 'Add kp_cluster_labels table so admins can rename auto-detected VOSviewer/CiteSpace knowledge communities',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS kp_cluster_labels (
          course_id TEXT NOT NULL,
          cluster_key TEXT NOT NULL,
          custom_label TEXT NOT NULL,
          updated_by_user_id TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (course_id, cluster_key),
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    version: '20270101_024_question_import_center',
    description: 'Create question_import_jobs, question_import_files, question_import_items staging tables, question_source_records multi-year provenance, and question_versions audit history',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS question_import_jobs (
          id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          contributor_user_id TEXT NOT NULL,
          entry_mode TEXT NOT NULL DEFAULT 'file' CHECK(entry_mode IN ('file', 'image', 'text', 'manual', 'material')),
          source_type TEXT NOT NULL DEFAULT 'past_exam',
          exam_year TEXT DEFAULT '',
          semester TEXT DEFAULT '',
          paper_name TEXT DEFAULT '',
          paper_variant TEXT DEFAULT '',
          has_answer INTEGER NOT NULL DEFAULT 1,
          has_separate_answer_file INTEGER NOT NULL DEFAULT 0,
          ai_complete_explanation INTEGER NOT NULL DEFAULT 1,
          enable_dual_verify INTEGER NOT NULL DEFAULT 0,
          page_range TEXT DEFAULT '',
          publish_mode TEXT NOT NULL DEFAULT 'bank_only' CHECK(publish_mode IN ('bank_only', 'paper_only', 'bank_and_paper')),
          status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN (
            'draft', 'queued', 'parsing', 'pausing', 'paused', 'review_ready',
            'submitted', 'approved', 'partially_published', 'published', 'rejected', 'failed', 'cancelled'
          )),
          progress_json TEXT NOT NULL DEFAULT '{}',
          stats_json TEXT NOT NULL DEFAULT '{}',
          cost_estimate_json TEXT DEFAULT '{}',
          source_material_id TEXT DEFAULT '',
          raw_pasted_text TEXT DEFAULT '',
          raw_answer_text TEXT DEFAULT '',
          excel_mapping_json TEXT DEFAULT '{}',
          error_message TEXT DEFAULT '',
          reviewer_user_id TEXT,
          review_note TEXT DEFAULT '',
          published_template_id TEXT,
          heartbeat_at TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
          FOREIGN KEY (contributor_user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_import_files (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'paper' CHECK(role IN ('paper', 'answer', 'image', 'material')),
          original_name TEXT NOT NULL,
          file_ext TEXT DEFAULT '',
          mime_type TEXT DEFAULT '',
          file_size INTEGER NOT NULL DEFAULT 0,
          file_hash TEXT DEFAULT '',
          storage_path TEXT DEFAULT '',
          page_count INTEGER NOT NULL DEFAULT 1,
          sort_order INTEGER NOT NULL DEFAULT 0,
          parse_status TEXT NOT NULL DEFAULT 'pending' CHECK(parse_status IN ('pending', 'parsed', 'needs_vision', 'failed')),
          parse_engine TEXT DEFAULT '',
          extracted_text TEXT DEFAULT '',
          pages_json TEXT NOT NULL DEFAULT '[]',
          media_ids_json TEXT NOT NULL DEFAULT '[]',
          error_message TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          FOREIGN KEY (job_id) REFERENCES question_import_jobs(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_import_items (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          contributor_user_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending_contributor' CHECK(status IN (
            'draft', 'parsing', 'pending_contributor', 'pending_admin', 'needs_revision',
            'disputed', 'approved', 'published', 'rejected', 'disabled'
          )),
          section_title TEXT DEFAULT '',
          raw_number TEXT DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          type TEXT NOT NULL DEFAULT 'single_choice',
          custom_type_label TEXT DEFAULT '',
          stem TEXT NOT NULL DEFAULT '',
          options_json TEXT NOT NULL DEFAULT '[]',
          answer TEXT NOT NULL DEFAULT '',
          answer_source TEXT NOT NULL DEFAULT 'missing',
          original_answer TEXT DEFAULT '',
          explanation TEXT NOT NULL DEFAULT '',
          scoring_rubric_json TEXT NOT NULL DEFAULT '[]',
          sub_questions_json TEXT NOT NULL DEFAULT '[]',
          shared_material TEXT DEFAULT '',
          difficulty TEXT NOT NULL DEFAULT 'medium',
          chapter_id TEXT,
          recommended_kps_json TEXT NOT NULL DEFAULT '[]',
          suggested_new_kps_json TEXT NOT NULL DEFAULT '[]',
          media_items_json TEXT NOT NULL DEFAULT '[]',
          answer_media_items_json TEXT NOT NULL DEFAULT '[]',
          source_file_id TEXT,
          source_page INTEGER,
          exam_year TEXT DEFAULT '',
          paper_name TEXT DEFAULT '',
          paper_score REAL,
          needs_image INTEGER NOT NULL DEFAULT 0,
          image_issue_note TEXT DEFAULT '',
          ai_model TEXT DEFAULT '',
          ai_verify_json TEXT NOT NULL DEFAULT '{}',
          duplicate_json TEXT NOT NULL DEFAULT '{}',
          issues_json TEXT NOT NULL DEFAULT '[]',
          review_note TEXT DEFAULT '',
          reviewer_user_id TEXT,
          published_question_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (job_id) REFERENCES question_import_jobs(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_source_records (
          id TEXT PRIMARY KEY,
          question_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          import_job_id TEXT,
          source_type TEXT NOT NULL DEFAULT 'past_exam',
          exam_year TEXT DEFAULT '',
          semester TEXT DEFAULT '',
          paper_name TEXT DEFAULT '',
          paper_variant TEXT DEFAULT '',
          raw_number TEXT DEFAULT '',
          paper_score REAL,
          file_hash TEXT DEFAULT '',
          contributor_user_id TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS question_versions (
          id TEXT PRIMARY KEY,
          question_id TEXT NOT NULL,
          version_no INTEGER NOT NULL DEFAULT 1,
          snapshot_json TEXT NOT NULL,
          change_reason TEXT DEFAULT '',
          changed_by_user_id TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_qimport_jobs_user_course ON question_import_jobs(contributor_user_id, course_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_qimport_jobs_status ON question_import_jobs(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_qimport_files_job_hash ON question_import_files(job_id, file_hash);
        CREATE INDEX IF NOT EXISTS idx_qimport_files_course_hash ON question_import_files(course_id, file_hash);
        CREATE INDEX IF NOT EXISTS idx_qimport_items_job_sort ON question_import_items(job_id, sort_order ASC);
        CREATE INDEX IF NOT EXISTS idx_qimport_items_status ON question_import_items(course_id, status);
        CREATE INDEX IF NOT EXISTS idx_qsource_question ON question_source_records(question_id, exam_year);
        CREATE INDEX IF NOT EXISTS idx_qversions_question ON question_versions(question_id, version_no DESC);
      `);
    },
  },
  {
    version: '20270101_025_import_vision_metadata',
    description: 'Add extraction_meta_json to question_import_items for multimodal bbox, cleaning evidence, type confidence and recognition telemetry',
    up: (db) => {
      ensureColumn(db, 'question_import_items', 'extraction_meta_json', "TEXT NOT NULL DEFAULT '{}'");
    },
  },
  {
    version: '20270101_026_past_paper_templates_and_recovery',
    description: 'Add structured past-exam metadata, completeness audit, original file linkage, and paper_kind classification columns to exam_templates',
    up: (db) => {
      ensureColumn(db, 'exam_templates', 'paper_kind', "TEXT NOT NULL DEFAULT 'hybrid'");
      ensureColumn(db, 'exam_templates', 'exam_year', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'exam_templates', 'semester', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'exam_templates', 'school_name', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'exam_templates', 'paper_variant', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'exam_templates', 'original_total_score', 'REAL DEFAULT NULL');
      ensureColumn(db, 'exam_templates', 'original_duration_minutes', 'INTEGER DEFAULT NULL');
      ensureColumn(db, 'exam_templates', 'expected_question_count', 'INTEGER DEFAULT NULL');
      ensureColumn(db, 'exam_templates', 'source_material_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exam_templates', 'import_job_id', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exam_templates', 'original_file_contains_answers', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'exam_templates', 'completeness_status', "TEXT NOT NULL DEFAULT 'complete'");
      ensureColumn(db, 'exam_templates', 'paper_meta_json', "TEXT NOT NULL DEFAULT '{}'");

      // Safely classify existing exam_templates without losing any legacy records
      const rows = db
        .prepare('SELECT id, title, source_mode, scope_coverage_json FROM exam_templates')
        .all() as Array<{ id: string; title: string; source_mode: string; scope_coverage_json: string }>;

      for (const r of rows) {
        let cov: Record<string, unknown> = {};
        try {
          cov = JSON.parse(r.scope_coverage_json || '{}') as Record<string, unknown>;
        } catch {
          cov = {};
        }
        const hasPastProvenance =
          Boolean(cov.importJobId) ||
          Boolean(cov.sourceMaterialId) ||
          Boolean(cov.examYear) ||
          Boolean(cov.paperVariant) ||
          r.source_mode === 'past_exam' ||
          r.source_mode === 'past_exam_import';
        const paperKind = hasPastProvenance
          ? 'past_exam'
          : r.source_mode === 'ai_fresh'
            ? 'ai_fresh'
            : r.source_mode === 'bank_only'
              ? 'bank_only'
              : r.source_mode === 'shared_bank'
                ? 'user_shared'
                : 'hybrid';
        const examYear = typeof cov.examYear === 'string' ? cov.examYear : '';
        const paperVariant = cov.paperVariant === 'A' || cov.paperVariant === 'B' ? cov.paperVariant : '';
        const importJobId = typeof cov.importJobId === 'string' && cov.importJobId ? cov.importJobId : null;
        const expectedCnt = typeof cov.expectedCount === 'number' ? cov.expectedCount : null;
        const missingCnt = typeof cov.missingCount === 'number' ? cov.missingCount : 0;
        const compStatus = missingCnt > 0 ? 'partial' : 'complete';

        db.prepare(`
          UPDATE exam_templates
          SET paper_kind = ?,
              exam_year = CASE WHEN exam_year = '' THEN ? ELSE exam_year END,
              paper_variant = CASE WHEN paper_variant = '' THEN ? ELSE paper_variant END,
              import_job_id = COALESCE(import_job_id, ?),
              expected_question_count = COALESCE(expected_question_count, ?),
              completeness_status = ?
          WHERE id = ?
        `).run(paperKind, examYear, paperVariant, importJobId, expectedCnt, compStatus, r.id);
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_exam_templates_kind ON exam_templates(course_id, paper_kind, exam_year DESC);
        CREATE INDEX IF NOT EXISTS idx_exam_templates_material ON exam_templates(source_material_id);
        CREATE INDEX IF NOT EXISTS idx_exam_templates_import_job ON exam_templates(import_job_id);
      `);
    },
  },
  {
    version: '20270101_027_paper_source_category',
    description: 'Add paper_source_category column to exam_templates to distinguish past_exam, textbook_paper, teacher_paper, and practice_set',
    up: (db) => {
      ensureColumn(db, 'exam_templates', 'paper_source_category', "TEXT NOT NULL DEFAULT 'past_exam'");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_exam_templates_source_category
        ON exam_templates(course_id, paper_kind, paper_source_category);
      `);
    },
  },
  {
    version: '20270101_028_past_paper_review_and_perf_cache',
    description: 'Add past paper review status, edition, expected_count_source, confirmed skips, public audit cache, review logs, AI pre-review jobs, student feedbacks, and query performance indexes',
    up: (db) => {
      ensureColumn(db, 'exam_templates', 'review_status', "TEXT NOT NULL DEFAULT 'pending_review'");
      ensureColumn(db, 'exam_templates', 'paper_edition', "TEXT NOT NULL DEFAULT 'full_original'");
      ensureColumn(db, 'exam_templates', 'expected_count_source', "TEXT NOT NULL DEFAULT 'unknown'");
      ensureColumn(db, 'exam_templates', 'confirmed_normal_skips_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'exam_templates', 'reviewed_by', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exam_templates', 'reviewed_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'exam_templates', 'review_note', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'exam_templates', 'legacy_review_unconfirmed', 'INTEGER NOT NULL DEFAULT 0');

      // Non-destructively classify legacy templates without real reviewer evidence
      const rows = db
        .prepare(
          `SELECT id, verified_status, expected_question_count, import_job_id, reviewed_by, completeness_status
           FROM exam_templates`
        )
        .all() as Array<{
        id: string;
        verified_status: string;
        expected_question_count: number | null;
        import_job_id: string | null;
        reviewed_by: string | null;
        completeness_status: string | null;
      }>;

      for (const r of rows) {
        const legacyUnconfirmed = r.verified_status === 'human_verified' && !r.reviewed_by ? 1 : 0;
        const reviewStatus =
          r.verified_status === 'human_verified' && r.reviewed_by
            ? 'human_verified'
            : r.verified_status === 'ai_reviewed'
              ? 'ai_prereviewed'
              : 'pending_review';
        const expectedCountSource =
          r.expected_question_count !== null && r.expected_question_count !== undefined
            ? r.import_job_id
              ? 'original_paper'
              : 'inferred'
            : 'unknown';
        const paperEdition =
          r.completeness_status === 'partial' ? 'partial_original' : 'full_original';

        db.prepare(`
          UPDATE exam_templates
          SET review_status = ?,
              paper_edition = ?,
              expected_count_source = ?,
              legacy_review_unconfirmed = ?
          WHERE id = ?
        `).run(reviewStatus, paperEdition, expectedCountSource, legacyUnconfirmed, r.id);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS past_paper_audit_cache (
          template_id TEXT PRIMARY KEY,
          course_id TEXT NOT NULL,
          audit_json TEXT NOT NULL,
          original_file_json TEXT NOT NULL,
          question_count INTEGER NOT NULL DEFAULT 0,
          cache_version INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (template_id) REFERENCES exam_templates(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS past_paper_review_logs (
          id TEXT PRIMARY KEY,
          template_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          actor_user_id TEXT NOT NULL,
          action TEXT NOT NULL,
          prev_review_status TEXT DEFAULT '',
          next_review_status TEXT DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          diff_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          FOREIGN KEY (template_id) REFERENCES exam_templates(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS past_paper_ai_review_jobs (
          id TEXT PRIMARY KEY,
          template_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          total_pages INTEGER NOT NULL DEFAULT 0,
          processed_pages INTEGER NOT NULL DEFAULT 0,
          estimated_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_cost REAL DEFAULT NULL,
          actual_tokens INTEGER NOT NULL DEFAULT 0,
          actual_cost REAL DEFAULT NULL,
          currency TEXT NOT NULL DEFAULT 'CNY',
          model_used TEXT NOT NULL DEFAULT '',
          result_json TEXT NOT NULL DEFAULT '{}',
          error_message TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (template_id) REFERENCES exam_templates(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS past_paper_feedbacks (
          id TEXT PRIMARY KEY,
          template_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          question_id TEXT DEFAULT NULL,
          raw_number TEXT NOT NULL DEFAULT '',
          user_id TEXT NOT NULL,
          feedback_type TEXT NOT NULL DEFAULT 'other',
          detail TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open',
          resolved_by TEXT DEFAULT NULL,
          resolved_note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (template_id) REFERENCES exam_templates(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_exams_user_template_status
          ON exams(user_id, template_id, status, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_exams_course_user_template
          ON exams(course_id, user_id, template_id);
        CREATE INDEX IF NOT EXISTS idx_past_paper_audit_cache_course
          ON past_paper_audit_cache(course_id, template_id);
        CREATE INDEX IF NOT EXISTS idx_past_paper_review_logs_tpl
          ON past_paper_review_logs(template_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_past_paper_ai_review_jobs_tpl
          ON past_paper_ai_review_jobs(template_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_past_paper_feedbacks_tpl
          ON past_paper_feedbacks(template_id, status, created_at DESC);
      `);
    },
  },
  {
    version: '20270101_029_handwriting_and_scratchpad',
    description: 'Create per-user isolated handwriting_documents (formal answer sheets & scratchpads) and immutable handwriting_snapshots tables',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS handwriting_documents (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          course_id TEXT NOT NULL,
          question_id TEXT DEFAULT NULL,
          exam_id TEXT DEFAULT NULL,
          exam_item_id TEXT DEFAULT NULL,
          sheet_kind TEXT NOT NULL DEFAULT 'answer' CHECK(sheet_kind IN ('answer', 'scratchpad')),
          version INTEGER NOT NULL DEFAULT 1,
          doc_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(user_id, scope_key),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS handwriting_snapshots (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          exam_id TEXT DEFAULT NULL,
          exam_item_id TEXT DEFAULT NULL,
          answer_doc_json TEXT DEFAULT NULL,
          scratchpad_doc_json TEXT DEFAULT NULL,
          exported_images_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_hw_docs_user_course ON handwriting_documents(user_id, course_id, sheet_kind, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_hw_docs_user_exam ON handwriting_documents(user_id, exam_id, sheet_kind);
        CREATE INDEX IF NOT EXISTS idx_hw_snaps_user_q ON handwriting_snapshots(user_id, question_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_hw_snaps_user_exam ON handwriting_snapshots(user_id, exam_id, exam_item_id);
      `);
    },
  },
  {
    version: '20270102_030_personal_handwriting_notes',
    description:
      'Create durable per-user personal_notes table supporting text, multi-page vector handwriting, hybrid blocks, thumbnails, optimistic revision sync, and idempotent scratchpad transfers',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS personal_notes (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT DEFAULT NULL,
          title TEXT NOT NULL DEFAULT '',
          target_type TEXT NOT NULL DEFAULT 'standalone' CHECK(target_type IN ('question', 'chapter', 'kp', 'standalone')),
          target_id TEXT DEFAULT NULL,
          chapter_id TEXT DEFAULT NULL,
          kp_ids_json TEXT NOT NULL DEFAULT '[]',
          note_kind TEXT NOT NULL DEFAULT 'text' CHECK(note_kind IN ('text', 'handwriting', 'hybrid')),
          content_blocks_json TEXT NOT NULL DEFAULT '[]',
          plain_text TEXT NOT NULL DEFAULT '',
          handwriting_doc_json TEXT DEFAULT NULL,
          thumbnail_data_url TEXT DEFAULT NULL,
          page_count INTEGER NOT NULL DEFAULT 0,
          last_page_index INTEGER NOT NULL DEFAULT 0,
          is_starred INTEGER NOT NULL DEFAULT 0,
          is_exam_focus INTEGER NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 1,
          last_transfer_key TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE SET NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_pnotes_user_target
          ON personal_notes(user_id, target_type, target_id)
          WHERE target_type != 'standalone' AND target_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_pnotes_user_updated
          ON personal_notes(user_id, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_pnotes_user_course_kind
          ON personal_notes(user_id, course_id, note_kind, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_pnotes_user_focus
          ON personal_notes(user_id, is_starred, is_exam_focus, updated_at DESC);
      `);
    },
  },
  {
    version: '20270102_031_handwriting_grading_traces',
    description:
      'Create per-user handwriting_grading_traces audit table and ai_vision_capabilities real vision capability registry',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS handwriting_grading_traces (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL DEFAULT '',
          question_id TEXT NOT NULL DEFAULT '',
          exam_id TEXT DEFAULT NULL,
          exam_item_id TEXT DEFAULT NULL,
          attempt_id TEXT DEFAULT NULL,
          provider TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '',
          stage1_provider TEXT NOT NULL DEFAULT '',
          stage1_model TEXT NOT NULL DEFAULT '',
          stage2_provider TEXT NOT NULL DEFAULT '',
          stage2_model TEXT NOT NULL DEFAULT '',
          image_count INTEGER NOT NULL DEFAULT 0,
          image_resolutions_json TEXT NOT NULL DEFAULT '[]',
          thinking_config_json TEXT NOT NULL DEFAULT '{}',
          prompt_tokens INTEGER DEFAULT NULL,
          completion_tokens INTEGER DEFAULT NULL,
          image_tokens INTEGER DEFAULT NULL,
          thinking_tokens INTEGER DEFAULT NULL,
          total_tokens INTEGER DEFAULT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          stage1_duration_ms INTEGER NOT NULL DEFAULT 0,
          stage2_duration_ms INTEGER NOT NULL DEFAULT 0,
          estimated_cost REAL DEFAULT NULL,
          currency TEXT NOT NULL DEFAULT 'CNY',
          recognition_status TEXT NOT NULL DEFAULT 'skipped',
          grading_status TEXT NOT NULL DEFAULT 'pending_grade',
          legibility TEXT NOT NULL DEFAULT 'unknown',
          error_code TEXT NOT NULL DEFAULT '',
          error_message TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_hw_grade_traces_user_created
          ON handwriting_grading_traces(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_hw_grade_traces_user_item
          ON handwriting_grading_traces(user_id, exam_item_id);
        CREATE INDEX IF NOT EXISTS idx_hw_grade_traces_user_q
          ON handwriting_grading_traces(user_id, question_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS ai_vision_capabilities (
          provider_id TEXT NOT NULL,
          model_name TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('verified', 'unsupported', 'error')),
          detail TEXT NOT NULL DEFAULT '',
          last_checked_at TEXT NOT NULL,
          PRIMARY KEY (provider_id, model_name)
        );
      `);
    },
  },
  {
    version: '20270102_032_complex_tables_and_batch_media',
    description:
      'Add structured_tables_json & paper_section_label to questions and import items, expand question_media roles to include shared_material, and add source_file/content_hash/batch_key/display_position for idempotent batch media imports',
    up: (db) => {
      // 1. Additive columns on questions & question_import_items
      ensureColumn(db, 'questions', 'structured_tables_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'questions', 'paper_section_label', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'question_import_items', 'structured_tables_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'question_import_items', 'paper_section_label', "TEXT NOT NULL DEFAULT ''");

      // 2. Expand question_media CHECK constraint to allow 'shared_material' while preserving 100% of existing rows
      const qmSchemaRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'question_media'")
        .get() as { sql?: string } | undefined;

      if (qmSchemaRow?.sql && !qmSchemaRow.sql.includes("'shared_material'")) {
        const savedIndexes = (
          db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'question_media' AND sql IS NOT NULL")
            .all() as Array<{ sql: string }>
        ).map((r) => r.sql);

        const existingCols = Array.from(getColumnNames(db, 'question_media'));
        const colCsv = existingCols.map((c) => `"${c}"`).join(', ');

        let createV2Sql = qmSchemaRow.sql.replace(
          /^CREATE\s+TABLE\s+(?:"?question_media"?)/i,
          'CREATE TABLE "question_media_v2"'
        );
        createV2Sql = createV2Sql.replace(
          "'sub_question'",
          "'sub_question', 'shared_material'"
        );

        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec('BEGIN TRANSACTION;');
        try {
          db.exec(createV2Sql);
          db.exec(`INSERT INTO "question_media_v2" (${colCsv}) SELECT ${colCsv} FROM "question_media";`);
          db.exec('DROP TABLE "question_media";');
          db.exec('ALTER TABLE "question_media_v2" RENAME TO "question_media";');
          for (const idxSql of savedIndexes) {
            db.exec(idxSql);
          }
          db.exec('COMMIT;');
        } catch (err) {
          try {
            db.exec('ROLLBACK;');
          } catch {
            // ignore
          }
          throw err;
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
      }

      // 3. Add provenance, idempotency & display-position columns on question_media
      ensureColumn(db, 'question_media', 'source_file', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'question_media', 'content_hash', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'question_media', 'batch_key', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'question_media', 'display_position', "TEXT NOT NULL DEFAULT 'below_stem'");

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_question_media_dedupe
          ON question_media(question_id, role, content_hash);
        CREATE INDEX IF NOT EXISTS idx_question_media_batch
          ON question_media(batch_key);
      `);
    },
  },
  {
    version: '20270102_033_tiered_grading_and_blind_appeals',
    description:
      'Add tiered grading telemetry on exam_items, decoupled diagnostic summary & live stage progress on exams, and user-isolated blind AI grade_appeals table',
    up: (db) => {
      // 1. Per-item grading tier, duration, basis & appeal revision audit on exam_items
      ensureColumn(db, 'exam_items', 'grading_tier', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'exam_items', 'grading_duration_ms', 'INTEGER DEFAULT NULL');
      ensureColumn(db, 'exam_items', 'grading_basis_json', "TEXT NOT NULL DEFAULT '{}'");
      ensureColumn(db, 'exam_items', 'original_earned_score', 'REAL DEFAULT NULL');
      ensureColumn(db, 'exam_items', 'appeal_revision_count', 'INTEGER NOT NULL DEFAULT 0');

      // 2. Decoupled diagnostic report status & live per-stage progress snapshot on exams
      ensureColumn(db, 'exams', 'summary_status', "TEXT NOT NULL DEFAULT 'idle'");
      ensureColumn(db, 'exams', 'summary_error', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'exams', 'grading_progress_json', "TEXT NOT NULL DEFAULT '{}'");

      // Backfill summary_status for already graded exams that have ai_summary_markdown
      db.exec(`
        UPDATE exams
        SET summary_status = 'completed'
        WHERE status IN ('graded', 'partially_graded')
          AND TRIM(COALESCE(ai_summary_markdown, '')) != ''
          AND summary_status = 'idle';
      `);

      // 3. Independent Blind AI Grade Appeals table (strictly user-isolated)
      db.exec(`
        CREATE TABLE IF NOT EXISTS grade_appeals (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          course_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          exam_id TEXT DEFAULT NULL,
          exam_item_id TEXT DEFAULT NULL,
          appeal_type TEXT NOT NULL CHECK(appeal_type IN ('verify_reference_answer', 'review_my_score')),
          status TEXT NOT NULL DEFAULT 'completed',
          original_score REAL DEFAULT NULL,
          max_score REAL NOT NULL DEFAULT 10,
          suggested_score REAL DEFAULT NULL,
          original_answer TEXT NOT NULL DEFAULT '',
          independent_answer TEXT NOT NULL DEFAULT '',
          verdict TEXT NOT NULL DEFAULT 'consistent',
          discrepancy_reason TEXT NOT NULL DEFAULT '',
          rubric_breakdown_json TEXT NOT NULL DEFAULT '[]',
          derivation_markdown TEXT NOT NULL DEFAULT '',
          verifier_provider TEXT NOT NULL DEFAULT '',
          verifier_model TEXT NOT NULL DEFAULT '',
          applied_revision INTEGER NOT NULL DEFAULT 0,
          applied_at TEXT DEFAULT NULL,
          public_feedback_id TEXT DEFAULT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_grade_appeals_user_item
          ON grade_appeals(user_id, exam_item_id, appeal_type);
        CREATE INDEX IF NOT EXISTS idx_grade_appeals_user_question
          ON grade_appeals(user_id, question_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_grade_appeals_exam
          ON grade_appeals(exam_id);
      `);
    },
  },
  {
    version: '20270102_034_profiles_comments_and_notifications',
    description:
      'Add user avatar and comment mute fields plus public comments, comment_attachments, comment_likes, comment_reports, notifications, and discussion_subscriptions tables',
    up: (db) => {
      // 1. User profile avatar & comment moderation columns (stable users.id remains the sole identity key)
      ensureColumn(db, 'users', 'avatar_url', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'users', 'avatar_updated_at', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'users', 'comment_muted_until', 'TEXT DEFAULT NULL');
      ensureColumn(db, 'users', 'comment_mute_reason', "TEXT NOT NULL DEFAULT ''");

      // 2. Public comments (question & shared paper discussions, 2-level thread metadata)
      db.exec(`
        CREATE TABLE IF NOT EXISTS comments (
          id TEXT PRIMARY KEY,
          target_type TEXT NOT NULL CHECK(target_type IN ('question', 'paper')),
          target_id TEXT NOT NULL,
          course_id TEXT DEFAULT NULL,
          author_user_id TEXT NOT NULL,
          root_comment_id TEXT DEFAULT NULL,
          parent_comment_id TEXT DEFAULT NULL,
          reply_to_user_id TEXT DEFAULT NULL,
          content TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'deleted', 'hidden')),
          like_count INTEGER NOT NULL DEFAULT 0,
          reply_count INTEGER NOT NULL DEFAULT 0,
          is_pinned INTEGER NOT NULL DEFAULT 0,
          idempotency_key TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT DEFAULT NULL,
          FOREIGN KEY (author_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE SET NULL
        );

        -- Disk-backed comment images (NEVER store large base64 blobs inside comments rows!)
        CREATE TABLE IF NOT EXISTS comment_attachments (
          id TEXT PRIMARY KEY,
          comment_id TEXT DEFAULT NULL,
          uploader_user_id TEXT NOT NULL,
          target_type TEXT NOT NULL CHECK(target_type IN ('question', 'paper')),
          target_id TEXT NOT NULL,
          file_path TEXT NOT NULL,
          thumb_path TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          width INTEGER DEFAULT NULL,
          height INTEGER DEFAULT NULL,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'temp' CHECK(status IN ('temp', 'attached', 'deleted')),
          created_at TEXT NOT NULL,
          FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE,
          FOREIGN KEY (uploader_user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        -- Strict 1-like-per-user-per-comment uniqueness
        CREATE TABLE IF NOT EXISTS comment_likes (
          comment_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (comment_id, user_id),
          FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        -- User reports & admin moderation queue
        CREATE TABLE IF NOT EXISTS comment_reports (
          id TEXT PRIMARY KEY,
          comment_id TEXT NOT NULL,
          reporter_user_id TEXT NOT NULL,
          reason TEXT NOT NULL CHECK(reason IN ('spam', 'harassment', 'irrelevant', 'inappropriate_image', 'privacy_leak', 'other')),
          detail TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved_hidden', 'resolved_dismissed')),
          handled_by_user_id TEXT DEFAULT NULL,
          handle_note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          handled_at TEXT DEFAULT NULL,
          FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE,
          FOREIGN KEY (reporter_user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        -- Persistent per-user interaction notifications
        CREATE TABLE IF NOT EXISTS notifications (
          id TEXT PRIMARY KEY,
          recipient_user_id TEXT NOT NULL,
          actor_user_id TEXT DEFAULT NULL,
          notification_type TEXT NOT NULL CHECK(notification_type IN ('comment_reply', 'reply_to_reply', 'comment_like', 'reply_like', 'report_handled', 'followed_new_comment')),
          target_type TEXT NOT NULL CHECK(target_type IN ('question', 'paper')),
          target_id TEXT NOT NULL,
          course_id TEXT DEFAULT NULL,
          comment_id TEXT DEFAULT NULL,
          related_comment_id TEXT DEFAULT NULL,
          snippet TEXT NOT NULL DEFAULT '',
          dedupe_key TEXT DEFAULT NULL,
          read_at TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
        );

        -- Optional discussion subscriptions (follow question/paper threads)
        CREATE TABLE IF NOT EXISTS discussion_subscriptions (
          user_id TEXT NOT NULL,
          target_type TEXT NOT NULL CHECK(target_type IN ('question', 'paper')),
          target_id TEXT NOT NULL,
          course_id TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (user_id, target_type, target_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_comments_target_time
          ON comments(target_type, target_id, root_comment_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_comments_root_time
          ON comments(root_comment_id, created_at ASC);
        CREATE INDEX IF NOT EXISTS idx_comments_author_time
          ON comments(author_user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_comments_course_time
          ON comments(course_id, created_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_comments_author_idem
          ON comments(author_user_id, idempotency_key)
          WHERE idempotency_key IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_comment_attachments_comment
          ON comment_attachments(comment_id, status);
        CREATE INDEX IF NOT EXISTS idx_comment_attachments_temp_cleanup
          ON comment_attachments(status, created_at);

        CREATE INDEX IF NOT EXISTS idx_comment_reports_status_time
          ON comment_reports(status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_comment_reports_comment
          ON comment_reports(comment_id);

        CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread
          ON notifications(recipient_user_id, read_at, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_notifications_dedupe
          ON notifications(recipient_user_id, dedupe_key);

        CREATE INDEX IF NOT EXISTS idx_discussion_subs_target
          ON discussion_subscriptions(target_type, target_id);
      `);
    },
  },
];

export function runMigrations(db: DatabaseSync, dbPath: string, options?: { skipBackup?: boolean }): MigrationResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedSet = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: string }>).map((r) => r.version)
  );

  const pending = MIGRATIONS.filter((m) => !appliedSet.has(m.version));
  let backupPath: string | null = null;

  if (pending.length > 0 && !options?.skipBackup) {
    // Only create a backup if database already has courses/questions or size > 4KB
    const courseCount = (db.prepare('SELECT COUNT(*) AS c FROM courses').get() as { c: number } | undefined)?.c || 0;
    if (courseCount > 0) {
      backupPath = createConsistentBackup(db, dbPath, 'pre-migrate');
      if (backupPath) {
        console.log(`[Migration] 已创建迁移前一致性备份: ${backupPath}`);
      }
    }
  }

  const appliedMigrations: string[] = [];
  const alreadyApplied: string[] = [];

  for (const m of MIGRATIONS) {
    if (appliedSet.has(m.version)) {
      alreadyApplied.push(m.version);
      continue;
    }
    m.up(db);
    db.prepare('INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, ?, ?)').run(
      m.version,
      m.description,
      new Date().toISOString()
    );
    appliedMigrations.push(m.version);
    console.log(`[Migration] Applied ${m.version}: ${m.description}`);
  }

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const tableCounts: Record<string, number> = {};
  for (const t of tables) {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get() as { c: number };
    tableCounts[t.name] = row.c;
  }

  return { backupPath, appliedMigrations, alreadyApplied, tableCounts };
}
