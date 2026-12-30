import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runMigrations } from './migrations.ts';

const DATA_DIR = path.resolve(process.cwd(), process.env.EXAMCRAFT_DATA_DIR || 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'media'), { recursive: true });

export const DB_PATH = path.join(DATA_DIR, 'review.db');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');

export const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 10000;');
db.exec('PRAGMA synchronous = NORMAL;');

/**
 * Guard SQLite write operations against transient SQLITE_BUSY under multi-user concurrency.
 */
export function withDbRetry<T>(fn: () => T, retries = 5): T {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      const msg = String((err as Error)?.message || '');
      if (attempt < retries && /database is locked|SQLITE_BUSY/i.test(msg)) {
        attempt += 1;
        const waitMs = 30 * attempt + Math.floor(Math.random() * 40);
        const end = Date.now() + waitMs;
        while (Date.now() < end) {
          // short synchronous spin for node:sqlite sync API
        }
        continue;
      }
      throw err;
    }
  }
}

let transactionDepth = 0;

/**
 * Execute multiple SQLite writes atomically (supports safe nesting via SAVEPOINT)
 * with transient SQLITE_BUSY retry at top level.
 */
export function runInTransaction<T>(fn: () => T): T {
  if (transactionDepth > 0) {
    const sp = `sp_${transactionDepth}`;
    transactionDepth += 1;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // ignore rollback cleanup error
      }
      throw err;
    } finally {
      transactionDepth -= 1;
    }
  }

  return withDbRetry(() => {
    transactionDepth = 1;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      transactionDepth = 0;
    }
  });
}

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS courses (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    exam_date TEXT DEFAULT '',
    exam_blueprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS materials (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL CHECK(category IN ('textbook', 'past_exam', 'key_points', 'question_types')),
    file_name TEXT DEFAULT '',
    file_type TEXT DEFAULT 'text',
    raw_text TEXT NOT NULL,
    char_count INTEGER NOT NULL DEFAULT 0,
    chapter_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS chapters (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    material_id TEXT,
    idx INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    summary TEXT DEFAULT '',
    guide_markdown TEXT DEFAULT '',
    mastery_score INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
    FOREIGN KEY (material_id) REFERENCES materials(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS knowledge_points (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    chapter_id TEXT,
    name TEXT NOT NULL,
    importance TEXT NOT NULL DEFAULT 'medium' CHECK(importance IN ('high', 'medium', 'low')),
    category TEXT NOT NULL DEFAULT 'concept',
    summary TEXT DEFAULT '',
    formulas TEXT DEFAULT '',
    mastery_level INTEGER NOT NULL DEFAULT 0,
    practiced_count INTEGER NOT NULL DEFAULT 0,
    wrong_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
    FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    chapter_id TEXT,
    source TEXT NOT NULL DEFAULT 'generated',
    type TEXT NOT NULL CHECK(type IN ('single_choice', 'multiple_choice', 'true_false', 'fill_blank', 'short_answer', 'calculation', 'programming', 'analysis', 'modeling', 'material_analysis', 'code_reading', 'code_fill', 'proof')),
    difficulty TEXT NOT NULL DEFAULT 'medium' CHECK(difficulty IN ('easy', 'medium', 'hard')),
    stem TEXT NOT NULL,
    options_json TEXT DEFAULT '[]',
    answer TEXT NOT NULL,
    rubric_json TEXT DEFAULT '[]',
    explanation TEXT DEFAULT '',
    knowledge_points_json TEXT DEFAULT '[]',
    tags_json TEXT DEFAULT '[]',
    created_at TEXT NOT NULL,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
    FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS exams (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    title TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('mock_exam', 'type_drill', 'weakness_drill')),
    config_json TEXT DEFAULT '{}',
    duration_minutes INTEGER NOT NULL DEFAULT 120,
    total_score REAL NOT NULL DEFAULT 100,
    earned_score REAL,
    status TEXT NOT NULL DEFAULT 'in_progress' CHECK(status IN ('in_progress', 'submitted', 'graded')),
    ai_summary_markdown TEXT DEFAULT '',
    started_at TEXT NOT NULL,
    submitted_at TEXT,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS exam_items (
    id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    max_score REAL NOT NULL DEFAULT 5,
    user_answer TEXT DEFAULT '',
    is_correct INTEGER,
    earned_score REAL,
    ai_feedback_markdown TEXT DEFAULT '',
    rubric_breakdown_json TEXT DEFAULT '[]',
    knowledge_review_markdown TEXT DEFAULT '',
    flagged INTEGER NOT NULL DEFAULT 0,
    mastered_mistake INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
    FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tutor_messages (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    chapter_id TEXT,
    question_id TEXT,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_materials_course ON materials(course_id);
  CREATE INDEX IF NOT EXISTS idx_chapters_course ON chapters(course_id, idx);
  CREATE INDEX IF NOT EXISTS idx_kp_course ON knowledge_points(course_id);
  CREATE INDEX IF NOT EXISTS idx_questions_course ON questions(course_id, type);
  CREATE INDEX IF NOT EXISTS idx_exams_course ON exams(course_id);
  CREATE INDEX IF NOT EXISTS idx_exam_items_exam ON exam_items(exam_id, idx);
  CREATE INDEX IF NOT EXISTS idx_tutor_scope ON tutor_messages(course_id, chapter_id, question_id);
`);

// Safe idempotent migrations for existing databases
function ensureColumn(table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn('questions', 'verified_status', "TEXT NOT NULL DEFAULT 'unverified'");
ensureColumn('questions', 'verify_note', "TEXT DEFAULT ''");

ensureColumn('materials', 'file_path', "TEXT DEFAULT ''");
ensureColumn('materials', 'ocr_status', "TEXT NOT NULL DEFAULT 'none'");
ensureColumn('materials', 'ocr_progress', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('materials', 'ocr_total_pages', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('materials', 'ocr_error', "TEXT DEFAULT ''");
ensureColumn('chapters', 'start_page', 'INTEGER NOT NULL DEFAULT 1');

// Run versioned, idempotent migrations with automatic pre-migration snapshot backup
export const lastMigrationResult = runMigrations(db, DB_PATH);

export type QuestionTypeDb =
  | 'single_choice'
  | 'multiple_choice'
  | 'true_false'
  | 'fill_blank'
  | 'short_answer'
  | 'calculation'
  | 'programming'
  | 'analysis'
  | 'modeling'
  | 'material_analysis'
  | 'code_reading'
  | 'code_fill'
  | 'proof';

export interface BlueprintSection {
  type: QuestionTypeDb;
  label: string;
  count: number;
  scorePerQuestion: number;
  notes?: string;
}

export interface ExamBlueprint {
  durationMinutes: number;
  sections: BlueprintSection[];
  difficultyDistribution: { easy: number; medium: number; hard: number };
  extraInstructions: string;
}

export const DEFAULT_BLUEPRINT: ExamBlueprint = {
  durationMinutes: 120,
  sections: [
    { type: 'single_choice', label: '单选题', count: 10, scorePerQuestion: 2, notes: '侧重核心概念辨析、时间复杂度与基础结论' },
    { type: 'true_false', label: '判断题', count: 5, scorePerQuestion: 2, notes: '重点考察易错边界条件与定理前提' },
    { type: 'fill_blank', label: '填空题', count: 5, scorePerQuestion: 2, notes: '填写精确公式、数值结果或关键代码片段' },
    { type: 'short_answer', label: '简答题', count: 3, scorePerQuestion: 8, notes: '分点阐述原理、步骤对比与适用场景' },
    { type: 'calculation', label: '计算与推导/综合应用题', count: 2, scorePerQuestion: 18, notes: '要求完整写出推导过程、中间状态或算法设计与复杂度分析' },
  ],
  difficultyDistribution: { easy: 30, medium: 50, hard: 20 },
  extraInstructions: '优先覆盖老师划定的重点内容，贴近高校理工科期末真题风格，数学公式规范使用 LaTeX。',
};

export function uid(): string {
  return crypto.randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getSetting(key: string, defaultValue = ''): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : defaultValue;
}

export function setSetting(key: string, value: string): void {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

export interface AISettings {
  apiBaseUrl: string;
  apiKey: string;
  modelName: string;
  verifierModelName: string;
  externalTikuUrl: string;
  externalTikuToken: string;
  mineruToken: string;
  mineruModelVersion: 'vlm' | 'pipeline';
  temperature: number;
  maxTokens: number;
}

export function getAISettings(): AISettings {
  const mv = getSetting('mineruModelVersion', 'vlm');
  return {
    apiBaseUrl: getSetting('apiBaseUrl', 'https://api.deepseek.com/v1'),
    apiKey: getSetting('apiKey', ''),
    modelName: getSetting('modelName', 'deepseek-chat'),
    verifierModelName: getSetting('verifierModelName', ''),
    externalTikuUrl: getSetting('externalTikuUrl', ''),
    externalTikuToken: getSetting('externalTikuToken', ''),
    mineruToken: getSetting('mineruToken', ''),
    mineruModelVersion: mv === 'pipeline' ? 'pipeline' : 'vlm',
    temperature: Number(getSetting('temperature', '0.4')) || 0.4,
    maxTokens: Number(getSetting('maxTokens', '4096')) || 4096,
  };
}
