/**
 * Local-only development seeder: populates the empty local `data/review.db` with the 4 real courses
 * and materials from `./整理好的资料/` for full end-to-end testing.
 * SAFETY: Refuses to run in production or overwrite a non-empty database!
 */
import fs from 'node:fs';
import path from 'node:path';
import { db, uid, nowIso } from '../db.ts';
import { COURSE_PROFILES, type CourseProfileKey } from '../services/courseProfiles.ts';
import { syncCourseCanonicalKPs, batchMatchCourseQuestions } from '../services/kpMatcher.ts';
import { syncCourseDefaultScopeRules } from '../services/scopeEngine.ts';
import { importCuratedPackForCourse } from '../services/specialtyPacks.ts';
import { recomputeCourseMasteryForAllUsers } from '../services/mastery.ts';
import { splitIntoChapters } from '../services/parser.ts';

if (process.env.NODE_ENV === 'production') {
  console.error('❌ 严禁在生产环境运行 seed-local！');
  process.exit(1);
}

const existingCount = (db.prepare('SELECT COUNT(*) AS c FROM courses').get() as { c: number }).c;
if (existingCount > 0 && !process.argv.includes('--append')) {
  console.log(`ℹ️ 本地数据库已有 ${existingCount} 门课程，跳过 seed-local（绝不覆盖已有数据）。`);
  process.exit(0);
}

const MATERIALS_ROOT = path.resolve(process.cwd(), '整理好的资料');

const SEED_COURSES: Array<{
  profileKey: Exclude<CourseProfileKey, 'generic'>;
  dirName: string;
  description: string;
}> = [
  {
    profileKey: 'xisixiang',
    dirName: '习思想',
    description: '2027-01-04 最早开考：导论+第1～12章核心重点（13～17章仅客观题），单选40分+简答30分+材料分析30分。',
  },
  {
    profileKey: 'network',
    dirName: '网络及其计算',
    description: '2027-01-06 开考：前6章考纲范围，八大选择题专项 + 七大计算题专项。',
  },
  {
    profileKey: 'uml',
    dirName: 'UML',
    description: '2027-01-08 开考：前10章，第1～7章核心重点，第8～10章（组件/部署/包图）仅客观题，分析建模40分。',
  },
  {
    profileKey: 'stl',
    dirName: 'STL',
    description: '2027-01-08 开考：第2～8章核心重点（模板/traits/迭代器/流/string/仿函数/容器/非变异算法），程序阅读40分+编程30分。',
  },
];

const now = nowIso();

for (const item of SEED_COURSES) {
  const profile = COURSE_PROFILES[item.profileKey];
  const exists = db.prepare('SELECT id FROM courses WHERE name = ?').get(profile.displayName) as { id: string } | undefined;
  const courseId = exists ? exists.id : uid();

  if (!exists) {
    db.prepare(`
      INSERT INTO courses (id, name, description, exam_date, target_score, course_code, exam_scope_summary, exam_blueprint, created_at, updated_at)
      VALUES (?, ?, ?, ?, 90, ?, ?, ?, ?, ?)
    `).run(
      courseId,
      profile.displayName,
      item.description,
      profile.defaultExamDate,
      item.profileKey,
      profile.scopeSummary,
      JSON.stringify(profile.recommendedBlueprint),
      now,
      now
    );
  }

  // Import organized markdown files as materials (and split lecture notes into chapters)
  const dirPath = path.join(MATERIALS_ROOT, item.dirName);
  if (fs.existsSync(dirPath)) {
    const files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.md')).sort();
    for (const f of files) {
      const fullPath = path.join(dirPath, f);
      const rawText = fs.readFileSync(fullPath, 'utf8');
      const category = f.startsWith('01_')
        ? 'question_types'
        : f.startsWith('02_')
          ? 'key_points'
          : f.startsWith('03_')
            ? 'past_exam'
            : 'textbook';

      const matExists = db
        .prepare('SELECT id FROM materials WHERE course_id = ? AND title = ?')
        .get(courseId, f) as { id: string } | undefined;
      if (matExists) continue;

      const matId = uid();
      const chapters = category === 'textbook' ? splitIntoChapters(rawText, f.replace(/\.md$/, ''), 'md') : [];
      db.prepare(`
        INSERT INTO materials (id, course_id, title, category, file_name, file_type, file_path, raw_text, char_count, chapter_count, ocr_status, ocr_progress, ocr_total_pages, ocr_error, created_at)
        VALUES (?, ?, ?, ?, ?, 'md', '', ?, ?, ?, 'none', 0, 0, '', ?)
      `).run(matId, courseId, f, category, f, rawText, rawText.length, chapters.length, now);

      const insertCh = db.prepare(`
        INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, start_page, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, '', '', 0, 1, ?)
      `);
      chapters.slice(0, 20).forEach((ch, idx) => {
        insertCh.run(uid(), courseId, matId, idx, ch.title, ch.content, now);
      });
    }
  }

  // Sync KPs, scope rules, curated questions, and run matching
  const tax = syncCourseCanonicalKPs(courseId);
  const scope = syncCourseDefaultScopeRules(courseId);
  const pack = importCuratedPackForCourse(courseId);
  const match = batchMatchCourseQuestions(courseId);
  recomputeCourseMasteryForAllUsers(courseId);

  console.log(
    `✅ 初始化本地测试课程《${profile.displayName}》: 知识点=${tax.totalKPs}, 规则=${scope.inserted}, 精选校核题=${pack.inserted}, 关联率=${match.associationRate}%`
  );
}

console.log('\n🎉 本地测试库初始化完成！');
