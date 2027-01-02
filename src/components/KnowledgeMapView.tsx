import React, { Suspense, lazy, useEffect, useState } from 'react';
import {
  Layers,
  Orbit,
  ShieldCheck,
  HeartPulse,
  Link2,
  Loader2,
  CheckCircle2,
  XCircle,
  Sparkles,
  BookOpen,
  Target,
  AlertTriangle,
  Play,
  Pause,
  RefreshCw,
  Wrench,
  Plus,
  Trash2,
  NotebookPen,
} from 'lucide-react';
import { masteryApi } from '../features/mastery/api';
import { KpLinkManagerPanel } from '../features/mastery/components/KpLinkManagerPanel';

const KnowledgeConstellationView = lazy(() =>
  import('../features/mastery/components/KnowledgeConstellationView').then((m) => ({
    default: m.KnowledgeConstellationView,
  }))
);
const LazyKpNoteStudio = lazy(() =>
  import('../features/notes/components/NoteStudioModal').then((m) => ({ default: m.NoteStudioModal }))
);
import { mediaApi } from '../shared/api/media';
import { AdminQuestionMediaManager } from '../shared/components/QuestionMedia';
import { useAiPageContext } from '../features/ai-agent';
import {
  MASTERY_STATUS_META,
  QUESTION_TYPE_META,
  SCOPE_STATUS_META,
  type Course,
  type MasteryStatus,
  type QuestionType,
  type ScopeStatus,
} from '../types';
import { RichContent } from './RichContent';

interface MatrixItem {
  id: string;
  chapterId: string | null;
  chapterTitle: string;
  kpCode: string;
  name: string;
  aliases: string[];
  importance: string;
  scopeStatus: ScopeStatus;
  scopeSource: string;
  allowedTypes: string[];
  summary: string;
  formulas: string;
  textbookRef: string;
  linkedQuestionCount: number;
  pastExamCount: number;
  activeMistakeCount: number;
  lastPracticedAt: string;
  nextReviewAt: string;
  mastery: {
    masteryLevel: number;
    masteryStatus: MasteryStatus;
    coverageRate: number;
    accuracyRate: number;
    distinctQuestionsPracticed: number;
    rawAttempts: number;
    wrongCount: number;
    explanation: string;
  };
  suggestedAction: string;
}

interface MatchReport {
  totalQuestions: number;
  inScopeQuestions: number;
  linkedConfirmedQuestions: number;
  pendingReviewQuestions: number;
  noMatchQuestions?: number;
  unlinkedQuestions: number;
  associationRate: number | null;
  pendingLinks: Array<{
    questionId: string;
    stemPreview: string;
    kpId: string;
    kpName: string;
    confidence: number;
    matchMethod: string;
    matchedTerm: string;
  }>;
  unlinkedSamples: Array<{
    questionId: string;
    type: string;
    stemPreview: string;
    rawKpNames: string[];
  }>;
}

interface ScopeRule {
  id: string;
  targetType: 'chapter' | 'kp' | 'question_type' | 'question';
  targetId: string;
  targetLabel: string;
  scopeStatus: ScopeStatus;
  allowedTypes: string[];
  sourcePriority: number;
  sourceLabel: string;
  conflictInfo: Array<{ sourceLabel: string; scopeStatus: string; note?: string }>;
  confirmedByUser: boolean;
  notes: string;
}

interface BankHealth {
  totalQuestions: number;
  inScopeQuestions: number;
  outOfScopeQuestions: number;
  verifiedCount: number;
  pastExamCount: number;
  aiGeneratedCount: number;
  completenessScore: number | null;
  typeGaps: Array<{
    type: string;
    label: string;
    blueprintCount: number;
    recommendedBankTarget: number;
    availableInScope: number;
    gapForOneMock: number;
    gapForTarget: number;
  }>;
  emptyMustExamKPs: Array<{ kpId: string; name: string; scopeStatus: string }>;
  overPopulatedKPs: Array<{ kpId: string; name: string; questionCount: number }>;
  duplicateGroups: Array<{ stemHash: string; stemPreview: string; questionIds: string[]; count: number }>;
  missingAnswerOrExplanation: Array<{ questionId: string; type: string; stemPreview: string; missingAnswer: boolean; missingExplanation: boolean }>;
  misclassifiedQuestions: Array<{ questionId: string; currentType: string; suggestedType: string; reason: string; stemPreview: string }>;
  missingImageQuestions: Array<{ questionId: string; type: string; stemPreview: string }>;
  missingImageSummary?: {
    hasMediaCount: number;
    needsImageCount: number;
    textCompleteWithDiagramTermsCount: number;
    reviewRecommendedCount: number;
    autoRecoverableCount: number;
    manualUploadNeededCount: number;
  };
  missingImageAuditItems?: Array<{
    questionId: string;
    courseId: string;
    courseName: string;
    type: string;
    stemPreview: string;
    needsImage: boolean;
    currentNeedsImageFlag: boolean;
    matchedCues: string[];
    reason: string;
    mediaCount: number;
    recoverableMaterialMedia: Array<{
      materialMediaId: string;
      materialId: string;
      pageNumber: number | null;
      caption: string;
      score: number;
      url: string;
    }>;
  }>;
  choiceQualitySummary?: {
    totalChoiceQuestions: number;
    anomalyCount: number;
    autoRepairableCount: number;
    manualReviewCount: number;
    breakdownByCategory: Record<string, number>;
  };
  choiceQualityIssues?: Array<{
    questionId: string;
    courseId: string;
    courseName: string;
    type: 'single_choice' | 'multiple_choice';
    source: string;
    visibility: string;
    verifiedStatus: string;
    qualityStatus: string;
    stem: string;
    rawOptions: string[];
    answer: string;
    anomalies: Array<{ code: string; category: string; severity: string; message: string }>;
    primaryCategory: string;
    repairability: 'auto_high' | 'manual_review';
    repairConfidence: 'high' | 'low' | 'none';
    proposedOptions: string[] | null;
    repairSummary: string;
    impact: {
      attemptCount: number;
      examItemCount: number;
      mistakeCount: number;
      affectedUserCount: number;
      potentiallyMisgradedAttempts: number;
      unselectableAnswerLetters: string[];
    };
  }>;
  estimatedFillCost: { totalRecommendedNew: number; estimatedTokens: number; estimatedCostCny: number };
}

interface ChoiceGradeImpactPreview {
  generatedAt: string;
  questionCount: number;
  affectedAttemptsCount: number;
  potentiallyMisgradedCount: number;
  affectedExamItemsCount: number;
  affectedMistakesCount: number;
  affectedUsersCount: number;
  note: string;
  items: Array<{
    questionId: string;
    answer: string;
    unselectableAnswerLetters: string[];
    userIdMasked: string;
    sourceMode: string;
    examTitle: string | null;
    userAnswer: string | null;
    currentEarnedScore: number;
    maxScore: number;
    currentIsCorrect: boolean;
    hasActiveMistake: boolean;
    reason: string;
  }>;
}

interface BatchJob {
  id: string;
  jobType?: string;
  status: 'pending' | 'running' | 'pausing' | 'paused' | 'partial_completed' | 'completed' | 'failed' | 'cancelled' | string;
  totalItems: number;
  completedItems: number;
  remainingItems?: number;
  failedItems: number;
  failedAttempts?: number;
  currentBatch?: number;
  estimatedTotalBatches?: number;
  estimatedTokens: number;
  estimatedCostCny: number | null;
  estimatedCostUsd?: number | null;
  estimatedCostAvailable?: boolean;
  actualTokens?: number;
  actualCost?: number;
  currency?: string;
  provider?: string;
  config?: { items?: Array<{ type: string; count: number; kpName?: string }>; batchSize?: number };
  errorMessage: string;
  progress: {
    cursor?: number;
    currentBatch?: number;
    estimatedTotalBatches?: number;
    failedAttempts?: number;
    skippedDuplicates?: number;
    logs?: string[];
  };
}

const GAP_FILL_STATUS_META: Record<string, { label: string; cls: string }> = {
  pending: { label: '等待中', cls: 'bg-slate-100 text-slate-600 border border-slate-200' },
  running: { label: '生成中', cls: 'bg-indigo-50 text-indigo-700 border border-indigo-200' },
  pausing: { label: '暂停中', cls: 'bg-amber-50 text-amber-700 border border-amber-200' },
  paused: { label: '已暂停', cls: 'bg-amber-100/80 text-amber-800 border border-amber-300' },
  partial_completed: { label: '部分完成', cls: 'bg-sky-50 text-sky-700 border border-sky-200' },
  failed: { label: '失败', cls: 'bg-rose-50 text-rose-700 border border-rose-200' },
  completed: { label: '已完成', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
  cancelled: { label: '已取消', cls: 'bg-slate-200 text-slate-600 border border-slate-300' },
};

export type KnowledgeMapSubTab = 'constellation' | 'matrix' | 'links' | 'scope' | 'health';

function getSavedSubTab(userId?: string): KnowledgeMapSubTab {
  try {
    const raw = localStorage.getItem(`ec_kpmap_subtab_${userId || 'anon'}`);
    if (raw === 'constellation' || raw === 'matrix' || raw === 'links' || raw === 'scope' || raw === 'health') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'constellation';
}

interface KnowledgeMapViewProps {
  userId?: string;
  course: Course;
  isAdmin?: boolean;
  initialSubTab?: KnowledgeMapSubTab | null;
  onJumpToDrill: (params: { kpId?: string; chapterId?: string; mode?: 'normal' | 'skim' }) => void;
  onJumpToChapter: (chapterId: string) => void;
  onJumpToMistakes: () => void;
  onJumpToMemorize?: () => void;
  onAddToTodayPlan?: (kp: { id: string; name: string }) => void;
  onRefreshCourse: () => void;
}

export const KnowledgeMapView: React.FC<KnowledgeMapViewProps> = ({
  userId,
  course,
  isAdmin = false,
  initialSubTab,
  onJumpToDrill,
  onJumpToChapter,
  onJumpToMistakes,
  onJumpToMemorize,
  onAddToTodayPlan,
  onRefreshCourse,
}) => {
  const [subTab, setSubTab] = useState<KnowledgeMapSubTab>(() => initialSubTab || getSavedSubTab(userId));
  useEffect(() => {
    if (initialSubTab) setSubTab(initialSubTab);
  }, [initialSubTab]);

  const handleSelectSubTab = (next: KnowledgeMapSubTab) => {
    setSubTab(next);
    try {
      localStorage.setItem(`ec_kpmap_subtab_${userId || 'anon'}`, next);
    } catch {
      // ignore storage errors
    }
    void masteryApi.saveGraphPrefs(course.id, { preferredSubTab: next }).catch(() => {});
  };
  const [choiceFilter, setChoiceFilter] = useState<'all' | 'auto_high' | 'manual_review' | 'option_merged' | 'answer_not_in_options' | 'option_missing'>('all');
  const [editingChoiceId, setEditingChoiceId] = useState<string | null>(null);
  const [editChoiceStem, setEditChoiceStem] = useState('');
  const [editChoiceOptionsText, setEditChoiceOptionsText] = useState('');
  const [editChoiceAnswer, setEditChoiceAnswer] = useState('');
  const [choiceImpactPreview, setChoiceImpactPreview] = useState<ChoiceGradeImpactPreview | null>(null);
  const [lastChoiceRollbackFile, setLastChoiceRollbackFile] = useState<string | null>(null);
  const { openTeacher } = useAiPageContext();
  const [matrix, setMatrix] = useState<MatrixItem[]>([]);
  const [noteKpItem, setNoteKpItem] = useState<MatrixItem | null>(null);
  const [matchReport, setMatchReport] = useState<MatchReport | null>(null);
  const [scopeRules, setScopeRules] = useState<ScopeRule[]>([]);
  const [health, setHealth] = useState<BankHealth | null>(null);
  const [jobs, setJobs] = useState<BatchJob[]>([]);
  const [jobBusyId, setJobBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Add custom scope rule form
  const [newRuleLabel, setNewRuleLabel] = useState('');
  const [newRuleScope, setNewRuleScope] = useState<ScopeStatus>('excluded');
  const [newRuleNotes, setNewRuleNotes] = useState('');

  // Manual link selector for unlinked questions
  const [manualKpChoice, setManualKpChoice] = useState<Record<string, string>>({});

  const loadAll = async () => {
    const [mRes, rRes, hRes, jRes] = await Promise.all([
      masteryApi.getMatrix<{ items: MatrixItem[]; matchReport: MatchReport }>(course.id).catch(() => null),
      masteryApi.getScopeRules<ScopeRule>(course.id).catch(() => []),
      masteryApi.getBankHealth<BankHealth>(course.id).catch(() => null),
      isAdmin ? masteryApi.getBatchJobs<BatchJob>(course.id).catch(() => []) : Promise.resolve([]),
    ]);
    if (mRes) {
      setMatrix(mRes.items);
      setMatchReport(mRes.matchReport);
    }
    setScopeRules(rRes);
    setHealth(hRes);
    setJobs(jRes);
  };

  useEffect(() => {
    loadAll().catch(() => {});
  }, [course.id]);

  // Poll batch jobs while running/pausing/pending, and auto-refresh matrix + health when they finish!
  const hasRunningJob = jobs.some((j) => j.status === 'running' || j.status === 'pending' || j.status === 'pausing');
  useEffect(() => {
    if (!hasRunningJob) return;
    const t = setInterval(() => {
      masteryApi
        .getBatchJobs<BatchJob>(course.id)
        .then((nextJobs) => {
          setJobs(nextJobs);
          const stillActive = nextJobs.some(
            (j) => j.status === 'running' || j.status === 'pending' || j.status === 'pausing'
          );
          if (!stillActive) {
            void loadAll();
            onRefreshCourse();
          }
        })
        .catch(() => {});
    }, 2500);
    return () => clearInterval(t);
  }, [hasRunningJob, course.id]);

  const handleRepairAll = async () => {
    setBusy('repair');
    setMsg(null);
    try {
      const res = await masteryApi.repairAll<{ report: MatchReport; tax: { totalKPs: number }; outOfScope: number }>(course.id);
      setMsg({
        type: 'ok',
        text: `一键检查与修复完成！当前共 ${res.tax.totalKPs} 个考点，有效题目知识点关联率 ${res.report.associationRate !== null ? `${res.report.associationRate}%` : '暂无数据'}，已过滤超纲题 ${res.outOfScope} 道并重算掌握度。`,
      });
      await loadAll();
      onRefreshCourse();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleImportCurated = async () => {
    setBusy('curated');
    setMsg(null);
    try {
      const res = await masteryApi.importCurated<{ imported: { inserted: number; skipped: number }; matched: { associationRate: number } }>(
        course.id
      );
      setMsg({
        type: 'ok',
        text: `已导入考纲校核精选包：新增 ${res.imported.inserted} 题（跳过已有重复 ${res.imported.skipped} 题），零 AI 额度消耗，关联率 ${res.matched.associationRate}%！`,
      });
      await loadAll();
      onRefreshCourse();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleLinkAction = async (questionId: string, kpId: string, status: 'confirmed' | 'rejected') => {
    await masteryApi.updateLinkStatus({ questionId, kpId, status, courseId: course.id });
    await loadAll();
  };

  const handleAiMatchUnlinked = async () => {
    setBusy('ai-match');
    setMsg(null);
    try {
      const res = await masteryApi.aiMatchUnlinked(course.id, 15);
      setMsg({ type: 'ok', text: `AI 辅助匹配完成：检查 ${res.processed} 题，新增 ${res.matched} 条关联（低置信度自动入待确认）。` });
      await loadAll();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleUpdateRule = async (rule: ScopeRule, nextScope: ScopeStatus) => {
    await masteryApi.updateScopeRule(rule.id, {
      scopeStatus: nextScope,
      confirmedByUser: true,
    });
    await loadAll();
    setMsg({ type: 'ok', text: `已确认并应用考纲范围规则「${rule.targetLabel}」→ ${SCOPE_STATUS_META[nextScope].label}` });
  };

  const handleAddScopeRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRuleLabel.trim()) return;
    await masteryApi.createScopeRule(course.id, {
      targetType: 'chapter',
      targetLabel: newRuleLabel.trim(),
      scopeStatus: newRuleScope,
      notes: newRuleNotes.trim(),
    });
    setNewRuleLabel('');
    setNewRuleNotes('');
    await loadAll();
  };

  const handleDedupe = async () => {
    setBusy('dedupe');
    try {
      const res = await masteryApi.dedupeQuestions(course.id);
      setMsg({ type: 'ok', text: `批量去重完成：安全移除 ${res.removedCount} 道重复题（保留已核验、真题及历史做过的记录）。` });
      await loadAll();
      onRefreshCourse();
    } finally {
      setBusy(null);
    }
  };

  const handleFixMisclassified = async () => {
    setBusy('reclass');
    try {
      const res = await masteryApi.fixMisclassified(course.id);
      setMsg({ type: 'ok', text: `已自动修正 ${res.fixed} 道疑似分类错误题目的题型！` });
      await loadAll();
    } finally {
      setBusy(null);
    }
  };

  const handleLoadChoiceImpactPreview = async () => {
    setBusy('choice-impact');
    setMsg(null);
    try {
      const preview = await masteryApi.getChoiceImpactPreview<ChoiceGradeImpactPreview>(course.id);
      setChoiceImpactPreview(preview);
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleBatchRepairChoices = async () => {
    setBusy('choice-batch');
    setMsg(null);
    try {
      const preview = await masteryApi.repairChoiceQuestions<{
        repairedCount: number;
        skippedCount: number;
      }>(course.id, { mode: 'batch_auto', dryRun: true });
      if (preview.repairedCount === 0) {
        setMsg({ type: 'ok', text: '当前没有可自动修复的高置信度异常题，其余异常需逐题人工复核。' });
        return;
      }
      if (
        !confirm(
          `将自动修复 ${preview.repairedCount} 道高置信度选项粘连/缺失前缀题（跳过 ${preview.skippedCount} 道需人工复核题）。\n修复前会自动备份数据库并生成回滚清单，且绝不改动任何用户的历史成绩。确认执行？`
        )
      ) {
        return;
      }
      const applied = await masteryApi.repairChoiceQuestions<{
        repairedCount: number;
        skippedCount: number;
        rollbackFileName: string | null;
      }>(course.id, { mode: 'batch_auto', dryRun: false });
      if (applied.rollbackFileName) setLastChoiceRollbackFile(applied.rollbackFileName);
      setMsg({
        type: 'ok',
        text: `已安全修复 ${applied.repairedCount} 道高置信度选择题（保留原题 ID 与关联记录，已生成数据库备份与回滚清单）。`,
      });
      await loadAll();
      onRefreshCourse();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmSingleChoiceRepair = async (
    item: NonNullable<BankHealth['choiceQualityIssues']>[number],
    useManualEdit: boolean
  ) => {
    setBusy(`choice-fix-${item.questionId}`);
    setMsg(null);
    try {
      const payload: Record<string, unknown> = {
        mode: 'single',
        questionId: item.questionId,
        dryRun: false,
      };
      if (useManualEdit) {
        payload.manualStem = editChoiceStem.trim();
        payload.manualAnswer = editChoiceAnswer.trim();
        payload.manualOptions = editChoiceOptionsText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        payload.markVerified = true;
      }
      const applied = await masteryApi.repairChoiceQuestions<{
        repairedCount: number;
        rollbackFileName: string | null;
      }>(course.id, payload);
      if (applied.rollbackFileName) setLastChoiceRollbackFile(applied.rollbackFileName);
      setEditingChoiceId(null);
      setMsg({ type: 'ok', text: `已确认修复题目（${item.questionId.slice(0, 8)}），并生成自动备份与回滚清单。` });
      await loadAll();
      onRefreshCourse();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleRunMissingImageGovernance = async () => {
    setBusy('missing-img-gov');
    setMsg(null);
    try {
      const preview = await mediaApi.runMissingImageGovernance({
        courseId: course.id,
        autoRecoverFromMaterials: true,
        dryRun: true,
      });
      if (preview.markedNeedsImageCount === 0 && preview.autoRecoveredCount === 0) {
        setMsg({ type: 'ok', text: '本课程当前无未处理的缺图题。' });
        return;
      }
      if (
        !confirm(
          `将对本课程执行缺图治理：可从已上传原资料恢复 ${preview.autoRecoveredCount} 题，标记 ${preview.markedNeedsImageCount} 题为「缺失必要原图（暂停进入自动组卷与常规刷题）」。执行前会自动备份数据库，绝不编造图片。确认执行？`
        )
      ) {
        return;
      }
      const res = await mediaApi.runMissingImageGovernance({
        courseId: course.id,
        autoRecoverFromMaterials: true,
        dryRun: false,
      });
      setMsg({
        type: 'ok',
        text: `缺图治理完成：从原始资料恢复 ${res.autoRecoveredCount} 题，标记 ${res.markedNeedsImageCount} 题进入人工补图列表（已自动备份数据库）。`,
      });
      await loadAll();
      onRefreshCourse();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleRollbackChoiceRepair = async () => {
    if (!lastChoiceRollbackFile) return;
    if (!confirm(`确定回滚上次选择题修复（${lastChoiceRollbackFile}）？将恢复修复前的原始题干、选项与答案。`)) return;
    setBusy('choice-rollback');
    setMsg(null);
    try {
      const res = await masteryApi.rollbackChoiceRepair(lastChoiceRollbackFile);
      setMsg({ type: 'ok', text: `已回滚 ${res.restoredCount} 道题目至修复前原始数据。` });
      setLastChoiceRollbackFile(null);
      await loadAll();
      onRefreshCourse();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleStartGapFill = async (type: string, count: number, kpName?: string) => {
    const safeCount = Math.min(20, Math.max(2, count));
    const estCost = ((safeCount * 650) / 1000 * 0.003).toFixed(3);
    if (!confirm(`将启动可暂停/断点续传的 AI 补题任务：生成 ${safeCount} 道【${QUESTION_TYPE_META[type as QuestionType]?.label || type}】（预估费用约 ¥${estCost}），生成题目将标记为“AI生成·待人工核验”。确认开始？`)) {
      return;
    }
    await masteryApi.startBatchJob(course.id, {
      items: [{ type, count: safeCount, kpName }],
      batchSize: 4,
    });
    await loadAll();
  };

  const filteredMatrix = matrix.filter((item) => {
    if (filter === 'must_exam') return item.scopeStatus === 'must_exam' || item.importance === 'high';
    if (filter === 'unlearned') return item.mastery.masteryStatus === 'unlearned' || item.mastery.masteryStatus === 'learned_unpracticed';
    if (filter === 'no_questions') return item.linkedQuestionCount === 0;
    if (filter === 'low_accuracy') return item.mastery.rawAttempts > 0 && item.mastery.accuracyRate < 60;
    if (filter === 'needs_review') return item.mastery.masteryStatus === 'needs_review';
    if (filter === 'proficient') return item.mastery.masteryStatus === 'proficient' || item.mastery.masteryStatus === 'basic_mastery';
    if (filter === 'weak_focus') return item.mastery.masteryStatus === 'weak_focus' || item.activeMistakeCount > 0;
    return true;
  });

  return (
    <div className="space-y-5">
      {/* Header + Subtabs */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl bg-white border border-slate-200 p-1">
          {[
            { id: 'constellation' as const, label: '知识星图', icon: Orbit },
            { id: 'matrix' as const, label: `考点列表 (${matrix.length})`, icon: Layers },
            {
              id: 'links' as const,
              label: `关联管理 (${matchReport?.associationRate !== null && matchReport?.associationRate !== undefined ? `${matchReport.associationRate}%` : '暂无数据'})`,
              icon: Link2,
            },
            { id: 'scope' as const, label: `考试范围 (${scopeRules.length})`, icon: ShieldCheck },
            {
              id: 'health' as const,
              label: `题库体检 (${health?.completenessScore !== null && health?.completenessScore !== undefined ? `${health.completenessScore}%` : '暂无数据'})`,
              icon: HeartPulse,
            },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                data-testid={`kpmap-tab-${t.id}`}
                onClick={() => handleSelectSubTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold transition ${
                  subTab === t.id
                    ? 'bg-slate-900 text-white dark:bg-indigo-600'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="h-3.5 w-3.5" /> {t.label}
              </button>
            );
          })}
        </div>

        {isAdmin && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleImportCurated}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
            >
              {busy === 'curated' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              导入考纲精选包（免额度）
            </button>
            <button
              onClick={handleRepairAll}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {busy === 'repair' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wrench className="h-3.5 w-3.5" />}
              一键同步考纲并修复关联
            </button>
          </div>
        )}
      </div>

      {msg && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
            msg.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {msg.text}
        </div>
      )}

      {/* TAB 0: 知识星图 (INTERACTIVE KNOWLEDGE CONSTELLATION) */}
      {subTab === 'constellation' && (
        <Suspense
          fallback={
            <div className="flex h-[520px] items-center justify-center rounded-2xl border border-slate-200 bg-white text-sm text-slate-500">
              <Loader2 className="mr-2 h-5 w-5 animate-spin text-indigo-600" />
              正在加载交互式知识星图引擎...
            </div>
          }
        >
          <KnowledgeConstellationView
            courseId={course.id}
            courseName={course.name}
            isAdmin={isAdmin}
            onJumpToChapter={onJumpToChapter}
            onJumpToDrill={onJumpToDrill}
            onJumpToMistakes={onJumpToMistakes}
            onJumpToMemorize={onJumpToMemorize}
            onAddToTodayPlan={
              onAddToTodayPlan ? (node) => onAddToTodayPlan({ id: node.id, name: node.name }) : undefined
            }
          />
        </Suspense>
      )}

      {/* TAB 1: 考点地图 (SYLLABUS COVERAGE MATRIX) */}
      {subTab === 'matrix' && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-1.5">
            {[
              { id: 'all', label: `全部考点 (${matrix.length})` },
              { id: 'must_exam', label: '所有必考点' },
              { id: 'unlearned', label: '尚未复习/未练' },
              { id: 'no_questions', label: '没有练习题' },
              { id: 'low_accuracy', label: '正确率 < 60%' },
              { id: 'needs_review', label: '即将遗忘(待复测)' },
              { id: 'weak_focus', label: '高频易错/薄弱' },
              { id: 'proficient', label: '基本/熟练掌握' },
            ].map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  filter === f.id ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-bold">章节 / 知识点与计算依据</th>
                  <th className="px-3 py-3 font-bold">范围/题型</th>
                  <th className="px-3 py-3 font-bold text-center">关联题量</th>
                  <th className="px-3 py-3 font-bold text-center">覆盖 / 正确 / 掌握</th>
                  <th className="px-3 py-3 font-bold">当前状态</th>
                  <th className="px-4 py-3 font-bold text-right">直达操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredMatrix.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-12 text-center text-slate-400">
                      当前筛选下暂无知识点（如课程尚无知识点体系，请点击右上角「一键同步考纲并修复关联」）。
                    </td>
                  </tr>
                ) : (
                  filteredMatrix.map((item) => {
                    const mMeta = MASTERY_STATUS_META[item.mastery.masteryStatus] || MASTERY_STATUS_META.unlearned;
                    const sMeta = SCOPE_STATUS_META[item.scopeStatus] || SCOPE_STATUS_META.normal;
                    return (
                      <tr key={item.id} className="hover:bg-slate-50/70 align-top">
                        <td className="px-4 py-3 max-w-md">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {item.kpCode && (
                              <span className="font-mono text-[10px] rounded bg-slate-100 px-1.5 py-0.5 text-slate-500">
                                {item.kpCode}
                              </span>
                            )}
                            <span className="font-bold text-slate-900 text-sm">{item.name}</span>
                            {item.textbookRef && (
                              <span className="text-[10px] text-slate-400">{item.textbookRef}</span>
                            )}
                          </div>
                          {item.summary && <p className="text-slate-600 mt-1 leading-relaxed">{item.summary}</p>}
                          {item.formulas && (
                            <div className="mt-1.5 rounded bg-slate-50 px-2 py-1">
                              <RichContent content={item.formulas} className="text-[11px]" />
                            </div>
                          )}
                          <div className="mt-1.5 text-[11px] text-slate-400">
                            依据：{item.mastery.explanation}
                          </div>
                        </td>

                        <td className="px-3 py-3 whitespace-nowrap">
                          <span className={`inline-block rounded-md border px-2 py-0.5 text-[11px] font-bold ${sMeta.badge}`}>
                            {sMeta.label}
                          </span>
                          {item.allowedTypes.length > 0 && (
                            <div className="mt-1 text-[10px] text-slate-400">
                              限：{item.allowedTypes.map((t) => QUESTION_TYPE_META[t as QuestionType]?.short || t).join('/')}
                            </div>
                          )}
                        </td>

                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          <div className="font-bold text-slate-900">{item.linkedQuestionCount} 题</div>
                          <div className="text-[10px] text-slate-400">
                            已练 {item.mastery.distinctQuestionsPracticed} · 真题 {item.pastExamCount}
                          </div>
                        </td>

                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5 text-[11px]">
                            <span title="知识点题目覆盖率" className="text-slate-500">覆 {item.mastery.coverageRate}%</span>
                            <span className="text-slate-300">|</span>
                            <span title="加权做题正确率" className="text-sky-700 font-semibold">正 {item.mastery.accuracyRate}%</span>
                            <span className="text-slate-300">|</span>
                            <span title="综合知识掌握率" className="font-extrabold text-indigo-700">掌 {item.mastery.masteryLevel}%</span>
                          </div>
                          <div className="mt-1.5 h-1.5 w-28 mx-auto rounded-full bg-slate-100 overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                item.mastery.masteryLevel >= 80
                                  ? 'bg-emerald-500'
                                  : item.mastery.masteryLevel >= 50
                                    ? 'bg-indigo-500'
                                    : 'bg-rose-500'
                              }`}
                              style={{ width: `${item.mastery.masteryLevel}%` }}
                            />
                          </div>
                        </td>

                        <td className="px-3 py-3 whitespace-nowrap">
                          <span className={`inline-block rounded-md border px-2 py-0.5 text-[11px] font-bold ${mMeta.badge}`}>
                            {mMeta.label}
                          </span>
                          <div className="text-[10px] text-slate-500 mt-1">{item.suggestedAction}</div>
                        </td>

                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              onClick={() =>
                                openTeacher({
                                  pageContextOverride: {
                                    pageId: 'kpmap',
                                    pageTitle: '考点地图与体检',
                                    courseId: course.id,
                                    courseName: course.name,
                                    knowledgePointId: item.id,
                                    knowledgePointName: item.name,
                                  },
                                  message: `请结合我的个人掌握记录，解释「${item.name}」当前的掌握率是怎么算出来的，以及我下一步应该怎么高效突破它？`,
                                  autoSend: true,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                              title="向全局 AI 老师询问该考点掌握情况与提分建议"
                            >
                              <Sparkles className="h-3 w-3" /> 问AI
                            </button>
                            <button
                              type="button"
                              data-testid={`kp-open-note-btn-${item.id}`}
                              onClick={() => setNoteKpItem(item)}
                              className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-100 whitespace-nowrap"
                              title="打开/手写该考点个人笔记"
                            >
                              <NotebookPen className="h-3 w-3" /> 笔记
                            </button>
                            <button
                              onClick={() => onJumpToDrill({ kpId: item.id })}
                              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                            >
                              <Target className="h-3 w-3" /> 刷此考点
                            </button>
                            {item.chapterId && (
                              <button
                                onClick={() => onJumpToChapter(item.chapterId!)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-100"
                                title="前往对应章节精讲"
                              >
                                <BookOpen className="h-3 w-3" /> 精讲
                              </button>
                            )}
                            {item.activeMistakeCount > 0 && (
                              <button
                                onClick={onJumpToMistakes}
                                className="rounded-lg bg-rose-50 border border-rose-200 px-2 py-1 text-[11px] font-bold text-rose-700 hover:bg-rose-100"
                              >
                                错题({item.activeMistakeCount})
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: 知识点关联检查与修复 */}
      {subTab === 'links' && (
        <KpLinkManagerPanel
          courseId={course.id}
          isAdmin={isAdmin}
          kps={matrix.map((m) => ({ id: m.id, name: m.name, chapterTitle: m.chapterTitle }))}
          onChanged={async () => {
            await loadAll();
            onRefreshCourse();
          }}
        />
      )}

      {/* TAB 3: 考试范围管理 */}
      {subTab === 'scope' && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">可配置考试范围规则（统一作用于刷题/出题/模考/计划/冲刺）</h3>
                <p className="text-xs text-slate-500">
                  来源优先级：1.老师最新考纲 &gt; 2.老师重点 &gt; 3.题型分值 &gt; 4.历年真题 &gt; 5.课本讲义 &gt; 6.AI推断。超纲题保留在库中但默认不参与期末复习。
                </p>
              </div>
              {isAdmin && (
                <button
                  onClick={async () => {
                    await masteryApi.syncDefaultScopeRules(course.id);
                    await loadAll();
                    setMsg({ type: 'ok', text: '已同步默认老师考纲范围规则并重新筛选题库范围。' });
                  }}
                  className="rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                >
                  同步老师默认考纲规则
                </button>
              )}
            </div>

            {isAdmin && (
              <form onSubmit={handleAddScopeRule} className="grid grid-cols-1 md:grid-cols-12 gap-2 pt-2 border-t border-slate-100">
                <input
                  type="text"
                  value={newRuleLabel}
                  onChange={(e) => setNewRuleLabel(e.target.value)}
                  placeholder="新增范围规则对象（如：第7章 网络安全）"
                  className="md:col-span-4 rounded-xl border border-slate-300 px-3 py-1.5 text-xs"
                />
                <select
                  value={newRuleScope}
                  onChange={(e) => setNewRuleScope(e.target.value as ScopeStatus)}
                  className="md:col-span-2 rounded-xl border border-slate-300 px-2.5 py-1.5 text-xs bg-white"
                >
                  {Object.entries(SCOPE_STATUS_META).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v.label}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={newRuleNotes}
                  onChange={(e) => setNewRuleNotes(e.target.value)}
                  placeholder="说明依据（如：老师考前通知不考）"
                  className="md:col-span-4 rounded-xl border border-slate-300 px-3 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  className="md:col-span-2 inline-flex items-center justify-center gap-1 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-600"
                >
                  <Plus className="h-3.5 w-3.5" /> 添加规则
                </button>
              </form>
            )}
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
            {scopeRules.map((rule) => (
              <div key={rule.id} className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-slate-900">{rule.targetLabel}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                      P{rule.sourcePriority} · {rule.sourceLabel}
                    </span>
                    {rule.confirmedByUser && (
                      <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700">
                        已人工确认
                      </span>
                    )}
                    {rule.conflictInfo.length > 0 && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                        ⚠️ 存在来源冲突待确认
                      </span>
                    )}
                  </div>
                  {rule.notes && <p className="text-xs text-slate-500">{rule.notes}</p>}
                </div>

                {isAdmin ? (
                  <div className="flex items-center gap-2 shrink-0">
                    <select
                      value={rule.scopeStatus}
                      onChange={(e) => handleUpdateRule(rule, e.target.value as ScopeStatus)}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold"
                    >
                      {Object.entries(SCOPE_STATUS_META).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={async () => {
                        await masteryApi.deleteScopeRule(rule.id);
                        await loadAll();
                      }}
                      className="p-1.5 text-slate-400 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <span className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-bold ${(SCOPE_STATUS_META[rule.scopeStatus] || SCOPE_STATUS_META.normal).badge}`}>
                    {(SCOPE_STATUS_META[rule.scopeStatus] || SCOPE_STATUS_META.normal).label}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 4: 题库健康检查与智能补全 */}
      {subTab === 'health' && health && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">题库完整度</div>
              <div className="text-2xl font-extrabold text-indigo-700 mt-1">
                {health.completenessScore !== null ? `${health.completenessScore}%` : '暂无数据'}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">考纲有效 / 超纲过滤</div>
              <div className="text-xl font-extrabold text-slate-900 mt-1">
                {health.inScopeQuestions} <span className="text-xs text-slate-400">/ 滤 {health.outOfScopeQuestions}</span>
              </div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">真题 / AI生成 / 已核验</div>
              <div className="text-sm font-bold text-slate-800 mt-2">
                真题 {health.pastExamCount} · AI {health.aiGeneratedCount} · 核验 {health.verifiedCount}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">重复组 / 误分类</div>
              <div className="text-xl font-extrabold text-amber-600 mt-1">
                {health.duplicateGroups.length} / {health.misclassifiedQuestions.length}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">依赖缺失图片题</div>
              <div className="text-xl font-extrabold text-rose-600 mt-1">{health.missingImageQuestions.length}</div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">选择题结构异常</div>
              <div className="text-xl font-extrabold text-rose-600 mt-1">
                {health.choiceQualitySummary?.anomalyCount ?? 0}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                可自动修 {health.choiceQualitySummary?.autoRepairableCount ?? 0} · 待人工{' '}
                {health.choiceQualitySummary?.manualReviewCount ?? 0}
              </div>
            </div>
          </div>

          {/* Choice Option Quality & Repair Center */}
          {health.choiceQualitySummary && (
            <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    选择题选项结构体检与修复中心（共检 {health.choiceQualitySummary.totalChoiceQuestions} 题）
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    检测选项粘连、缺失编号、编号重复、空选项、标准答案不可选与多选答案异常；结构异常题目已自动拦截，禁止进入刷题、模考与人工已核验。
                  </p>
                </div>
                {isAdmin && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={handleLoadChoiceImpactPreview}
                      disabled={busy !== null}
                      className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      预览受影响历史成绩
                    </button>
                    {health.choiceQualitySummary.autoRepairableCount > 0 && (
                      <button
                        onClick={handleBatchRepairChoices}
                        disabled={busy !== null}
                        className="rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                      >
                        批量修复高置信度项 ({health.choiceQualitySummary.autoRepairableCount})
                      </button>
                    )}
                    {lastChoiceRollbackFile && (
                      <button
                        onClick={handleRollbackChoiceRepair}
                        disabled={busy !== null}
                        className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                      >
                        撤销上次修复
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Category Summary Pills */}
              <div className="flex flex-wrap gap-2 text-xs">
                {[
                  { key: 'option_merged', label: '选项粘连' },
                  { key: 'answer_not_in_options', label: '答案不可选' },
                  { key: 'option_missing', label: '编号缺失' },
                  { key: 'option_duplicate', label: '编号重复' },
                  { key: 'option_empty', label: '空选项' },
                  { key: 'option_unlabeled', label: '缺少编号前缀' },
                  { key: 'choice_answer_invalid', label: '答案格式异常' },
                ].map((cat) => {
                  const cnt = health.choiceQualitySummary?.breakdownByCategory?.[cat.key] || 0;
                  return (
                    <span
                      key={cat.key}
                      className={`rounded-lg px-2.5 py-1 font-semibold ${
                        cnt > 0 ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-slate-50 text-slate-500 border border-slate-200'
                      }`}
                    >
                      {cat.label}：{cnt}
                    </span>
                  );
                })}
              </div>

              {/* Grade Impact Preview Panel (Read-only) */}
              {choiceImpactPreview && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3.5 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-amber-900">
                      历史成绩影响预览（只读）：影响作答 {choiceImpactPreview.affectedAttemptsCount} 次 · 潜在误判{' '}
                      {choiceImpactPreview.potentiallyMisgradedCount} 次 · 涉及用户 {choiceImpactPreview.affectedUsersCount} 人 ·
                      错题 {choiceImpactPreview.affectedMistakesCount} 条
                    </span>
                    <button
                      onClick={() => setChoiceImpactPreview(null)}
                      className="text-amber-700 hover:underline font-semibold"
                    >
                      收起
                    </button>
                  </div>
                  <p className="text-amber-800">{choiceImpactPreview.note}</p>
                  {choiceImpactPreview.items.length > 0 && (
                    <div className="space-y-1 max-h-40 overflow-y-auto">
                      {choiceImpactPreview.items.map((it, idx) => (
                        <div key={`${it.questionId}-${idx}`} className="rounded-lg bg-white/80 px-2.5 py-1.5 border border-amber-200/70">
                          <span className="font-mono text-slate-600">{it.questionId.slice(0, 8)}</span> · 用户 {it.userIdMasked} ·
                          得分 {it.currentEarnedScore}/{it.maxScore} · {it.reason}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Filter Tabs & Issue List */}
              {(health.choiceQualityIssues?.length ?? 0) === 0 ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 px-4 py-3 text-xs font-semibold text-emerald-800">
                  ✅ 本课程所有选择题均通过选项连续性、唯一性、无粘连及标准答案有效性检查！
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      { id: 'all', label: `全部异常 (${health.choiceQualityIssues?.length ?? 0})` },
                      { id: 'auto_high', label: `可自动修复 (${health.choiceQualitySummary.autoRepairableCount})` },
                      { id: 'manual_review', label: `待人工复核 (${health.choiceQualitySummary.manualReviewCount})` },
                      { id: 'option_merged', label: '选项粘连' },
                      { id: 'answer_not_in_options', label: '答案不可选' },
                      { id: 'option_missing', label: '编号缺失/重复' },
                    ].map((tab) => (
                      <button
                        key={tab.id}
                        onClick={() => setChoiceFilter(tab.id as typeof choiceFilter)}
                        className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                          choiceFilter === tab.id
                            ? 'bg-slate-900 text-white'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <div className="space-y-3">
                    {(health.choiceQualityIssues || [])
                      .filter((it) => {
                        if (choiceFilter === 'all') return true;
                        if (choiceFilter === 'auto_high' || choiceFilter === 'manual_review') {
                          return it.repairability === choiceFilter;
                        }
                        if (choiceFilter === 'option_missing') {
                          return it.anomalies.some((a) => a.category === 'option_missing' || a.category === 'option_duplicate');
                        }
                        return it.anomalies.some((a) => a.category === choiceFilter);
                      })
                      .map((it) => {
                        const isEditing = editingChoiceId === it.questionId;
                        return (
                          <div key={it.questionId} className="rounded-xl border border-slate-200 bg-slate-50/50 p-4 space-y-2.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-[11px] text-slate-500">{it.questionId.slice(0, 8)}</span>
                                <span className="rounded bg-slate-200 px-1.5 py-0.5 font-semibold text-slate-700">
                                  {it.type === 'single_choice' ? '单选' : '多选'}
                                </span>
                                <span
                                  className={`rounded px-1.5 py-0.5 font-semibold ${
                                    it.repairability === 'auto_high'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {it.repairability === 'auto_high' ? '高置信度可自动修' : '待人工复核'}
                                </span>
                                <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-semibold text-indigo-700">
                                  答案：{it.answer || '空'}
                                </span>
                                <span className="text-slate-500">
                                  作答 {it.impact.attemptCount} · 潜在误判 {it.impact.potentiallyMisgradedAttempts}
                                </span>
                              </div>
                              {isAdmin && (
                                <div className="flex items-center gap-1.5">
                                  {it.repairability === 'auto_high' && it.proposedOptions && !isEditing && (
                                    <button
                                      onClick={() => handleConfirmSingleChoiceRepair(it, false)}
                                      disabled={busy !== null}
                                      className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                                    >
                                      确认应用修复
                                    </button>
                                  )}
                                  <button
                                    onClick={() => {
                                      if (isEditing) {
                                        setEditingChoiceId(null);
                                      } else {
                                        setEditingChoiceId(it.questionId);
                                        setEditChoiceStem(it.stem);
                                        setEditChoiceAnswer(it.answer);
                                        setEditChoiceOptionsText((it.proposedOptions || it.rawOptions).join('\n'));
                                      }
                                    }}
                                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                                  >
                                    {isEditing ? '取消编辑' : '人工编辑修复'}
                                  </button>
                                </div>
                              )}
                            </div>

                            <div className="font-medium text-slate-900">{it.stem}</div>

                            <div className="flex flex-wrap gap-1.5">
                              {it.anomalies.map((an, idx) => (
                                <span key={idx} className="rounded bg-rose-100 px-2 py-0.5 text-[11px] font-medium text-rose-800">
                                  {an.message}
                                </span>
                              ))}
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                              <div className="rounded-lg border border-rose-200/80 bg-white p-2.5">
                                <div className="text-[11px] font-bold text-rose-700 mb-1">原始选项数据</div>
                                <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-slate-700">
                                  {JSON.stringify(it.rawOptions, null, 2)}
                                </pre>
                              </div>
                              <div className="rounded-lg border border-emerald-200/80 bg-white p-2.5">
                                <div className="text-[11px] font-bold text-emerald-700 mb-1">
                                  {it.proposedOptions ? `修复预览（${it.repairSummary}）` : '处理建议'}
                                </div>
                                {it.proposedOptions ? (
                                  <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-emerald-900">
                                    {JSON.stringify(it.proposedOptions, null, 2)}
                                  </pre>
                                ) : (
                                  <div className="text-[11px] text-amber-800">{it.repairSummary}</div>
                                )}
                              </div>
                            </div>

                            {isEditing && isAdmin && (
                              <div className="rounded-lg border border-indigo-200 bg-white p-3 space-y-2">
                                <div className="font-bold text-indigo-800">人工编辑题干、选项（每行一个选项）与标准答案</div>
                                <input
                                  value={editChoiceStem}
                                  onChange={(e) => setEditChoiceStem(e.target.value)}
                                  className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs"
                                  placeholder="题干"
                                />
                                <textarea
                                  rows={5}
                                  value={editChoiceOptionsText}
                                  onChange={(e) => setEditChoiceOptionsText(e.target.value)}
                                  className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                                  placeholder="每行一个选项，如 A. ..."
                                />
                                <div className="flex items-center gap-2">
                                  <input
                                    value={editChoiceAnswer}
                                    onChange={(e) => setEditChoiceAnswer(e.target.value)}
                                    className="w-36 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-bold"
                                    placeholder="标准答案，如 C 或 ACD"
                                  />
                                  <button
                                    onClick={() => handleConfirmSingleChoiceRepair(it, true)}
                                    disabled={busy !== null}
                                    className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                                  >
                                    保存并通过校验
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Type Gap Table + Batch Fill Trigger */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">按考试蓝图与冲刺目标的题型缺口分析</h3>
                <p className="text-xs text-slate-500">
                  优先导入考纲精选包/提取已上传真题；使用 AI 补题前显示费用预估，且 AI 题绝不自动标记人工核验。
                </p>
              </div>
              {isAdmin && (
                <div className="flex items-center gap-2">
                  {health.duplicateGroups.length > 0 && (
                    <button
                      onClick={handleDedupe}
                      disabled={busy !== null}
                      className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
                    >
                      一键安全去重 ({health.duplicateGroups.length}组)
                    </button>
                  )}
                  {health.misclassifiedQuestions.length > 0 && (
                    <button
                      onClick={handleFixMisclassified}
                      disabled={busy !== null}
                      className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                    >
                      一键修正误分类 ({health.misclassifiedQuestions.length}题)
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                  <tr>
                    <th className="px-3 py-2.5">题型</th>
                    <th className="px-3 py-2.5 text-center">单卷蓝图需求</th>
                    <th className="px-3 py-2.5 text-center">建议题库目标</th>
                    <th className="px-3 py-2.5 text-center">考纲内现有</th>
                    <th className="px-3 py-2.5 text-center">距目标缺口</th>
                    <th className="px-3 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {health.typeGaps.map((g) => (
                    <tr key={g.type}>
                      <td className="px-3 py-2.5 font-bold text-slate-800">{g.label}</td>
                      <td className="px-3 py-2.5 text-center">{g.blueprintCount}</td>
                      <td className="px-3 py-2.5 text-center">{g.recommendedBankTarget}</td>
                      <td className="px-3 py-2.5 text-center font-bold text-indigo-700">{g.availableInScope}</td>
                      <td className="px-3 py-2.5 text-center">
                        {g.gapForTarget > 0 ? (
                          <span className="rounded bg-rose-50 px-2 py-0.5 font-bold text-rose-700">缺 {g.gapForTarget}</span>
                        ) : (
                          <span className="text-emerald-600 font-bold">充足</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {isAdmin && g.gapForTarget > 0 && (
                          <button
                            onClick={() => handleStartGapFill(g.type, Math.min(12, g.gapForTarget))}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                          >
                            <Sparkles className="h-3 w-3" /> AI 补 {Math.min(12, g.gapForTarget)} 题
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Missing-Image Governance & Manual Upload Workbench */}
          {health.missingImageSummary && (
            <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    题目原图与历史缺图治理工作台（缺图 {health.missingImageSummary.needsImageCount} 题）
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    区分必要原图题与文字完整题；优先从已上传原始资料恢复真图，严禁 AI 编造原图。标记为缺图的题目自动暂停进入自动组卷与常规刷题推荐，已有试卷中跳过不计错。
                  </p>
                </div>
                {isAdmin && health.missingImageSummary.needsImageCount > 0 && (
                  <button
                    onClick={handleRunMissingImageGovernance}
                    disabled={busy !== null}
                    className="rounded-xl bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
                  >
                    执行缺图治理与原资料恢复
                  </button>
                )}
              </div>

              <div className="flex flex-wrap gap-2 text-xs">
                <span className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-semibold text-emerald-800">
                  已配图/Mermaid：{health.missingImageSummary.hasMediaCount}
                </span>
                <span className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 font-semibold text-rose-800">
                  缺失必要原图：{health.missingImageSummary.needsImageCount}
                </span>
                <span className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 font-semibold text-indigo-800">
                  可从原资料恢复：{health.missingImageSummary.autoRecoverableCount}
                </span>
                <span className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 font-semibold text-amber-800">
                  待人工补图：{health.missingImageSummary.manualUploadNeededCount}
                </span>
                <span className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-semibold text-slate-600">
                  文字完整免配图：{health.missingImageSummary.textCompleteWithDiagramTermsCount}
                </span>
              </div>

              {(health.missingImageAuditItems || []).length === 0 ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 px-4 py-3 text-xs font-semibold text-emerald-800">
                  ✅ 本课程无缺失必要原图的题目！
                </div>
              ) : (
                <div className="space-y-3 max-h-[540px] overflow-y-auto pr-1">
                  {(health.missingImageAuditItems || []).slice(0, 25).map((item) => (
                    <div key={item.questionId} className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 text-xs space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] text-slate-500">{item.questionId.slice(0, 8)}</span>
                          <span className="rounded bg-slate-200 px-1.5 py-0.5 font-semibold text-slate-700">
                            {QUESTION_TYPE_META[item.type as QuestionType]?.label || item.type}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 font-semibold ${
                              item.currentNeedsImageFlag ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-700'
                            }`}
                          >
                            {item.currentNeedsImageFlag ? '已暂停推荐 · 待补图' : '检出缺图 · 待标记'}
                          </span>
                          {item.matchedCues.map((cue, idx) => (
                            <span key={idx} className="rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-600">
                              {cue}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div className="text-slate-800 leading-relaxed">{item.stemPreview}</div>
                      {item.recoverableMaterialMedia.length > 0 && isAdmin && (
                        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50/60 p-2">
                          <span className="font-semibold text-indigo-800">匹配到已上传资料原图：</span>
                          {item.recoverableMaterialMedia.map((cand) => (
                            <button
                              key={cand.materialMediaId}
                              type="button"
                              disabled={busy !== null}
                              onClick={async () => {
                                setBusy(`attach-${item.questionId}`);
                                try {
                                  await mediaApi.attachMaterialMedia(item.questionId, {
                                    materialMediaId: cand.materialMediaId,
                                    role: 'stem',
                                    caption: cand.caption,
                                  });
                                  await loadAll();
                                } finally {
                                  setBusy(null);
                                }
                              }}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-white border border-indigo-300 px-2 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                            >
                              <img src={cand.url} alt="" className="h-6 w-8 rounded object-contain bg-slate-50" />
                              采用（第{cand.pageNumber ?? '?'}页 · 匹配度{cand.score}）
                            </button>
                          ))}
                        </div>
                      )}
                      {isAdmin && (
                        <AdminQuestionMediaManager
                          questionId={item.questionId}
                          media={[]}
                          needsImage={true}
                          onChanged={loadAll}
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Empty Must-Exam KPs */}
          {health.emptyMustExamKPs.length > 0 && (
            <div className="rounded-2xl border border-rose-200 bg-rose-50/50 p-4 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-rose-800">
                <AlertTriangle className="h-4 w-4" /> 以下 {health.emptyMustExamKPs.length} 个必考知识点目前 0 题覆盖：
              </div>
              <div className="flex flex-wrap gap-2">
                {health.emptyMustExamKPs.map((k) =>
                  isAdmin ? (
                    <button
                      key={k.kpId}
                      onClick={() => handleStartGapFill('single_choice', 4, k.name)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-xs text-slate-800 hover:bg-rose-50"
                    >
                      {k.name} <span className="text-indigo-600 font-semibold">+AI补4题</span>
                    </button>
                  ) : (
                    <span
                      key={k.kpId}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-xs text-slate-800"
                    >
                      {k.name}
                    </span>
                  )
                )}
              </div>
            </div>
          )}

          {/* Resumable Batch Jobs Panel (gap_fill only; strictly separate from kp_smart_match) */}
          {jobs.length > 0 && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-slate-900">批量补题任务与断点续传记录</h3>
                <span className="text-[11px] text-slate-400">仅展示补题任务（知识点智能匹配请在「关联管理」页查看）</span>
              </div>
              <div className="space-y-2.5">
                {jobs.map((j) => {
                  const statusMeta = GAP_FILL_STATUS_META[j.status] || {
                    label: j.status,
                    cls: 'bg-slate-100 text-slate-700',
                  };
                  const remaining = j.remainingItems ?? Math.max(0, j.totalItems - j.completedItems);
                  const pct = j.totalItems > 0 ? Math.min(100, Math.round((j.completedItems / j.totalItems) * 100)) : 0;
                  const curBatch = j.currentBatch ?? j.progress?.currentBatch ?? j.progress?.cursor ?? 0;
                  const estBatches = j.estimatedTotalBatches ?? j.progress?.estimatedTotalBatches ?? 1;
                  const isActionBusy = jobBusyId === j.id;
                  const currencySym = (j.currency || 'CNY') === 'USD' ? '$' : '¥';
                  const estCostText =
                    j.estimatedCostAvailable === false
                      ? '暂无法估算'
                      : j.estimatedCostUsd !== null && j.estimatedCostUsd !== undefined
                        ? `$${j.estimatedCostUsd.toFixed(4)}`
                        : j.estimatedCostCny !== null && j.estimatedCostCny !== undefined
                          ? `¥${j.estimatedCostCny.toFixed(4)}`
                          : '暂无法估算';
                  const actualTokens = j.actualTokens ?? 0;
                  const actualCost = j.actualCost ?? 0;
                  const latestLog = j.progress?.logs?.length ? j.progress.logs[j.progress.logs.length - 1] : '';
                  const typeSummary = (j.config?.items || [])
                    .map((it) => `${QUESTION_TYPE_META[it.type as QuestionType]?.label || it.type}×${it.count}`)
                    .join('、');

                  return (
                    <div key={j.id} className="rounded-xl border border-slate-200 bg-slate-50/40 p-3.5 text-xs space-y-2.5">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="font-bold text-slate-900">补题任务 {j.id.slice(0, 8)}</span>
                          <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${statusMeta.cls}`}>
                            {j.status === 'running' && <Loader2 className="inline h-3 w-3 animate-spin mr-1 -mt-0.5" />}
                            {statusMeta.label}
                          </span>
                          {typeSummary && (
                            <span className="rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-600 truncate max-w-[240px]">
                              {typeSummary}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          {j.status === 'running' && (
                            <button
                              disabled={isActionBusy}
                              onClick={async () => {
                                setJobBusyId(j.id);
                                setMsg(null);
                                try {
                                  await masteryApi.pauseBatchJob(j.id);
                                  await loadAll();
                                } catch (err) {
                                  setMsg({ type: 'err', text: (err as Error).message });
                                } finally {
                                  setJobBusyId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                            >
                              {isActionBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Pause className="h-3 w-3" />}
                              暂停
                            </button>
                          )}
                          {j.status === 'pausing' && (
                            <span className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-1 text-[11px] font-semibold text-amber-700">
                              <Loader2 className="h-3 w-3 animate-spin" /> 正在安全暂停当前批次…
                            </span>
                          )}
                          {(j.status === 'paused' || j.status === 'failed' || j.status === 'partial_completed') && (
                            <button
                              disabled={isActionBusy}
                              onClick={async () => {
                                setJobBusyId(j.id);
                                setMsg(null);
                                try {
                                  await masteryApi.resumeBatchJob(j.id);
                                  await loadAll();
                                } catch (err) {
                                  setMsg({ type: 'err', text: (err as Error).message });
                                } finally {
                                  setJobBusyId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                            >
                              {isActionBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                              断点继续/重试
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Structured Metrics Row */}
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 rounded-lg bg-white border border-slate-200/80 px-2.5 py-2 text-[11px]">
                        <div>
                          <span className="text-slate-400">目标 / 入库：</span>
                          <strong className="text-slate-900">
                            {j.completedItems}/{j.totalItems}
                          </strong>
                        </div>
                        <div>
                          <span className="text-slate-400">剩余待补：</span>
                          <strong className={remaining > 0 ? 'text-indigo-700' : 'text-emerald-600'}>{remaining}</strong>
                        </div>
                        <div>
                          <span className="text-slate-400">失败待补：</span>
                          <strong className={j.failedItems > 0 ? 'text-rose-600' : 'text-slate-600'}>{j.failedItems}</strong>
                        </div>
                        <div>
                          <span className="text-slate-400">当前批次：</span>
                          <strong className="text-slate-800">
                            {curBatch}/{estBatches}
                          </strong>
                        </div>
                        <div className="col-span-2 sm:col-span-1">
                          <span className="text-slate-400">预估 / 实耗：</span>
                          <strong className="text-slate-800">{estCostText}</strong>
                          <span className="text-slate-400">
                            {' '}
                            / {actualTokens.toLocaleString()} tok
                            {actualCost > 0 ? ` (${currencySym}${actualCost.toFixed(4)})` : ''}
                          </span>
                        </div>
                      </div>

                      <div className="h-1.5 w-full rounded-full bg-slate-200/80 overflow-hidden">
                        <div
                          className={`h-full transition-all duration-300 ${
                            j.status === 'completed'
                              ? 'bg-emerald-500'
                              : j.status === 'failed'
                                ? 'bg-rose-500'
                                : j.status === 'partial_completed'
                                  ? 'bg-sky-500'
                                  : 'bg-indigo-600'
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      {latestLog && <div className="text-[11px] text-slate-500">最新进度：{latestLog}</div>}
                      {j.errorMessage && (
                        <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700">
                          {j.errorMessage}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
      {noteKpItem && userId && (
        <Suspense fallback={null}>
          <LazyKpNoteStudio
            userId={userId}
            target={{
              targetType: 'kp',
              targetId: noteKpItem.id,
              courseId: course.id,
              title: `${noteKpItem.name} · 考点笔记`,
              ensureHandwritingPage: true,
            }}
            initialMode="handwriting"
            leftReferencePane={{
              title: noteKpItem.name,
              subtitle: `${course.name}${noteKpItem.chapterTitle ? ` · ${noteKpItem.chapterTitle}` : ''}`,
              quoteMarkdown: [noteKpItem.summary, noteKpItem.formulas].filter(Boolean).join('\n\n'),
              content: (
                <div className="space-y-3 text-xs">
                  {noteKpItem.summary && (
                    <div className="rounded-xl bg-slate-50 p-3 border border-slate-200">
                      <div className="font-bold text-slate-700 mb-1">考点精要</div>
                      <RichContent content={noteKpItem.summary} />
                    </div>
                  )}
                  {noteKpItem.formulas && (
                    <div className="rounded-xl bg-indigo-50/70 p-3 border border-indigo-200">
                      <div className="font-bold text-indigo-800 mb-1">核心公式</div>
                      <RichContent content={noteKpItem.formulas} />
                    </div>
                  )}
                </div>
              ),
            }}
            onClose={() => setNoteKpItem(null)}
          />
        </Suspense>
      )}
    </div>
  );
};
