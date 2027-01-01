/**
 * Idempotent Historical Past Paper & Bundled Set Template Recovery Script
 *
 * Strictly:
 *  - Backs up the production SQLite database before writing
 *  - Never inserts, updates, or deletes any `questions` rows
 *  - Never calls any AI provider / consumes 0 AI tokens
 *  - Reuses existing public `question_id`s via `restoreHistoricalPaperTemplateByAdmin`
 *  - Safe to re-run repeatedly (idempotent via deterministic `templateKey` in `paper_meta_json`)
 *
 * Usage:
 *   npx tsx scripts/recover_historical_past_papers.mts --manifest /path/to/historical_templates_manifest.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { db, DB_PATH, runInTransaction } from '../server/db.ts';
import { restoreHistoricalPaperTemplateByAdmin } from '../server/modules/exam/pastPaper.service.ts';
import type { AuthUser, ExamCompletenessStatus, PaperSourceCategory, QuestionScoreSource } from '../shared/contracts/index.ts';

interface ManifestItem {
  questionId: string;
  rawNumber: string;
  sectionTitle: string;
  maxScore: number | null;
  scoreSource: QuestionScoreSource;
}

interface ManifestTemplate {
  templateKey: string;
  courseId: string;
  courseName: string;
  title: string;
  description: string;
  paperSourceCategory: PaperSourceCategory;
  examYear: string;
  semester: string;
  schoolName: string;
  paperVariant: '' | 'A' | 'B';
  sourceMaterialId: string | null;
  originalTotalScore: number | null;
  originalDurationMinutes: number | null;
  expectedQuestionCount: number | null;
  originalFileContainsAnswers: boolean;
  completenessStatus: ExamCompletenessStatus;
  items: ManifestItem[];
}

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

const manifestPath = getArgValue('--manifest');
const skipBackup = process.argv.includes('--skip-backup');
const dryRun = process.argv.includes('--dry-run');

if (!manifestPath || !fs.existsSync(manifestPath)) {
  console.error('Missing or invalid --manifest <path>');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
  templates: ManifestTemplate[];
};

const adminRow = db
  .prepare("SELECT id, username, display_name, role FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1")
  .get() as { id: string; username: string; display_name: string; role: 'admin' } | undefined;

if (!adminRow) {
  console.error('No admin user found in database.');
  process.exit(1);
}

const adminUser: AuthUser = {
  id: adminRow.id,
  username: adminRow.username,
  displayName: adminRow.display_name || adminRow.username,
  role: 'admin',
};

const questionsBefore = (db.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number }).c;
const templatesBefore = (db.prepare('SELECT COUNT(*) AS c FROM exam_templates').get() as { c: number }).c;
const attemptsBefore = (db.prepare('SELECT COUNT(*) AS c FROM question_attempts').get() as { c: number }).c;
const examsBefore = (db.prepare('SELECT COUNT(*) AS c FROM exams').get() as { c: number }).c;

// Safety guard: prevent accidentally running production manifest on local sample DB
const dbCourseIds = new Set(
  (db.prepare('SELECT id FROM courses').all() as Array<{ id: string }>).map((r) => r.id)
);
const missingCourses = Array.from(new Set(manifest.templates.map((t) => t.courseId))).filter(
  (cid) => !dbCourseIds.has(cid)
);
if (missingCourses.length > 0) {
  console.error(`Aborting: target DB (${DB_PATH}) is missing courses from manifest: ${missingCourses.join(', ')}`);
  process.exit(1);
}

let backupPath: string | null = null;
if (!dryRun && !skipBackup) {
  const backupDir = path.join(path.dirname(DB_PATH), 'backups', 'pre-past-paper-recovery-2027-01-01');
  fs.mkdirSync(backupDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  backupPath = path.join(backupDir, `review-${ts}.db`);
  db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  console.log(`[BACKUP] Created online SQLite backup: ${backupPath}`);
}

// Optional hygiene: safely remove macOS AppleDouble `._cn60_src_*.pdf` duplicate material rows ONLY if unreferenced
let cleanedAppleDouble = 0;
if (!dryRun) {
  const adRows = db
    .prepare("SELECT id, file_path FROM materials WHERE file_path LIKE '._%' OR title LIKE '._%'")
    .all() as Array<{ id: string; file_path: string }>;
  for (const r of adRows) {
    const qRef = (db.prepare('SELECT COUNT(*) AS c FROM questions WHERE source_material_id = ?').get(r.id) as { c: number }).c;
    const mRef = (db.prepare('SELECT COUNT(*) AS c FROM question_media WHERE source_material_id = ?').get(r.id) as { c: number }).c;
    const tRef = (db.prepare('SELECT COUNT(*) AS c FROM exam_templates WHERE source_material_id = ?').get(r.id) as { c: number }).c;
    if (qRef === 0 && mRef === 0 && tRef === 0) {
      db.prepare('DELETE FROM materials WHERE id = ?').run(r.id);
      cleanedAppleDouble++;
    }
  }
}

let createdCount = 0;
let updatedCount = 0;
const results: Array<{
  templateKey: string;
  templateId: string;
  courseName: string;
  title: string;
  category: PaperSourceCategory;
  questionCount: number;
  completenessStatus: string;
  action: 'created' | 'updated' | 'dry_run';
}> = [];

if (dryRun) {
  for (const t of manifest.templates) {
    results.push({
      templateKey: t.templateKey,
      templateId: 'dry-run',
      courseName: t.courseName,
      title: t.title,
      category: t.paperSourceCategory,
      questionCount: t.items.length,
      completenessStatus: t.completenessStatus,
      action: 'dry_run',
    });
  }
} else {
  runInTransaction(() => {
    for (const t of manifest.templates) {
      const existing = db
        .prepare(
          `SELECT id FROM exam_templates
           WHERE course_id = ? AND json_extract(paper_meta_json, '$.templateKey') = ?
           LIMIT 1`
        )
        .get(t.courseId, t.templateKey) as { id?: string } | undefined;

      const saved = restoreHistoricalPaperTemplateByAdmin(adminUser, {
        existingTemplateId: existing?.id || null,
        templateKey: t.templateKey,
        courseId: t.courseId,
        title: t.title,
        description: t.description,
        paperSourceCategory: t.paperSourceCategory,
        examYear: t.examYear,
        semester: t.semester,
        schoolName: t.schoolName,
        paperVariant: t.paperVariant,
        sourceMaterialId: t.sourceMaterialId,
        originalTotalScore: t.originalTotalScore,
        originalDurationMinutes: t.originalDurationMinutes,
        expectedQuestionCount: t.expectedQuestionCount,
        originalFileContainsAnswers: t.originalFileContainsAnswers,
        completenessStatus: t.completenessStatus,
        items: t.items,
      });

      if (existing?.id) updatedCount++;
      else createdCount++;

      results.push({
        templateKey: t.templateKey,
        templateId: saved.id,
        courseName: t.courseName,
        title: saved.title,
        category: saved.paperSourceCategory,
        questionCount: saved.questionCount,
        completenessStatus: saved.audit.completenessStatus,
        action: existing?.id ? 'updated' : 'created',
      });
    }
  });
}

const questionsAfter = (db.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number }).c;
const templatesAfter = (db.prepare('SELECT COUNT(*) AS c FROM exam_templates').get() as { c: number }).c;
const attemptsAfter = (db.prepare('SELECT COUNT(*) AS c FROM question_attempts').get() as { c: number }).c;
const examsAfter = (db.prepare('SELECT COUNT(*) AS c FROM exams').get() as { c: number }).c;

if (questionsBefore !== questionsAfter) {
  console.error(`CRITICAL INTEGRITY ERROR: questions count changed (${questionsBefore} -> ${questionsAfter})!`);
  process.exit(1);
}
if (attemptsBefore !== attemptsAfter || examsBefore !== examsAfter) {
  console.error(`CRITICAL INTEGRITY ERROR: student records changed!`);
  process.exit(1);
}

console.log(
  JSON.stringify(
    {
      ok: true,
      dbPath: DB_PATH,
      backupPath,
      cleanedAppleDoubleMaterials: cleanedAppleDouble,
      questionsBefore,
      questionsAfter,
      questionsUnchanged: questionsBefore === questionsAfter,
      attemptsUnchanged: attemptsBefore === attemptsAfter,
      examsUnchanged: examsBefore === examsAfter,
      templatesBefore,
      templatesAfter,
      createdCount,
      updatedCount,
      recoveredTotal: results.length,
    },
    null,
    2
  )
);
