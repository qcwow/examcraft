import { db, DB_PATH } from '../db.ts';
import { createConsistentBackup, runMigrations } from '../migrations.ts';
import { syncCourseCanonicalKPs, batchMatchCourseQuestions, getCourseMatchReport } from '../services/kpMatcher.ts';
import { syncCourseDefaultScopeRules, applyScopeRulesToCourseQuestions } from '../services/scopeEngine.ts';
import { recomputeCourseMasteryForAllUsers } from '../services/mastery.ts';
import { analyzeBankHealth } from '../services/bankHealth.ts';

const cmd = process.argv[2] || 'check';

function printCourseCheck() {
  const courses = db.prepare('SELECT id, name, exam_date FROM courses ORDER BY exam_date ASC').all() as Array<{
    id: string;
    name: string;
    exam_date: string;
  }>;

  console.log(`\n=== ExamCraft 数据库状态检查 (${DB_PATH}) ===`);
  console.log(`课程总数: ${courses.length}`);
  for (const c of courses) {
    const report = getCourseMatchReport(c.id);
    const health = analyzeBankHealth(c.id);
    const chCnt = (db.prepare('SELECT COUNT(*) AS c FROM chapters WHERE course_id = ?').get(c.id) as { c: number }).c;
    const kpCnt = (db.prepare('SELECT COUNT(*) AS c FROM knowledge_points WHERE course_id = ?').get(c.id) as { c: number }).c;
    console.log(
      `\n📘 ${c.name} (考试日期: ${c.exam_date || '未设'})` +
        `\n   章节: ${chCnt} | 知识点: ${kpCnt} | 题库: ${health.totalQuestions} (考纲内 ${health.inScopeQuestions}, 超纲 ${health.outOfScopeQuestions})` +
        `\n   有效题目知识点关联率: ${report.associationRate}% (已确认 ${report.linkedConfirmedQuestions}, 待确认 ${report.pendingReviewQuestions}, 未关联 ${report.unlinkedQuestions})` +
        `\n   题库完整度: ${health.completenessScore}% | 疑似重复组: ${health.duplicateGroups.length} | 疑似分类错: ${health.misclassifiedQuestions.length} | 缺图题: ${health.missingImageQuestions.length}`
    );
  }
}

if (cmd === 'backup') {
  const file = createConsistentBackup(db, DB_PATH, 'cli-manual');
  console.log(file ? `✅ 已创建一致性备份: ${file}` : '❌ 备份失败');
} else if (cmd === 'migrate') {
  const res = runMigrations(db, DB_PATH);
  console.log('✅ 迁移完成:', JSON.stringify(res, null, 2));
  printCourseCheck();
} else if (cmd === 'repair') {
  const backup = createConsistentBackup(db, DB_PATH, 'pre-repair');
  console.log(backup ? `📦 已备份当前库至: ${backup}` : '⚠️ 跳过备份（空库或备份失败）');
  runMigrations(db, DB_PATH, { skipBackup: true });

  const courses = db.prepare('SELECT id, name FROM courses').all() as Array<{ id: string; name: string }>;
  for (const c of courses) {
    const tax = syncCourseCanonicalKPs(c.id);
    const scope = syncCourseDefaultScopeRules(c.id);
    const match = batchMatchCourseQuestions(c.id);
    const outOfScope = applyScopeRulesToCourseQuestions(c.id);
    const mastery = recomputeCourseMasteryForAllUsers(c.id);
    console.log(
      `🔧 [${c.name}] 知识点(+${tax.inserted}/共${tax.totalKPs}) | 规则(+${scope.inserted}) | 匹配率 ${match.associationRate}% | 标记超纲 ${outOfScope} 题 | 重算 ${mastery.usersUpdated} 位用户掌握率`
    );
  }
  printCourseCheck();
} else {
  printCourseCheck();
}
