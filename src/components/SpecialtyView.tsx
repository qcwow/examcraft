import React, { useEffect, useState } from 'react';
import {
  Sparkles,
  CheckCircle2,
  XCircle,
  Clock,
  AlertTriangle,
  Loader2,
  RefreshCw,
  BookOpen,
  Code2,
  Calculator,
  GitBranch,
  FileText,
  ShieldAlert,
  MessageCircle,
  MessageSquareText,
  Flag,
  X,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { DiscussionPanel } from '../features/comments';
import { api } from '../lib/api';
import { drillApi } from '../features/drill/api';
import {
  QUESTION_TYPE_META,
  SCOPE_STATUS_META,
  type Course,
  type GradeResult,
  type Question,
  type QuestionFeedbackIssueType,
  type ScopeStatus,
} from '../types';
import { AnswerPhoto, ReferenceDiagram } from './AnswerMedia';
import { HandwritingAnswerBar, SubmittedHandwritingGallery } from '../features/handwriting';
import { RichContent } from './RichContent';
import { formatMermaidMarkdown } from '../shared/utils/mermaidUtils';
import {
  buildSpecialtyQuestionContext,
  useAiPageContext,
  useRegisterAiPageContext,
  useRegisterQuestionContextResolver,
} from '../features/ai-agent';
import { MaterialSubScoresView } from './MaterialAnalysisSection';
import { MissingImageNotice, QuestionMedia } from '../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../shared/components/StructuredTableRenderer';

interface SpecialtyModule {
  id: string;
  courseProfile: string;
  group: string;
  title: string;
  badge: string;
  scopeStatus: ScopeStatus;
  allowedTypes: string[];
  coreFormulas?: string;
  applicabilityConditions?: string;
  solvingSteps: string[];
  workedExample?: { problem: string; derivation: string; answer: string };
  unitReminders?: string[];
  commonMistakes: string[];
  referenceDiagram?: string;
  availableCount: number;
  targetCount: number;
}

interface SpecialtyViewProps {
  userId?: string;
  course: Course;
  isAdmin?: boolean;
  initialSpecialtyId?: string | null;
  onRefreshCourse: () => void;
}

export const SpecialtyView: React.FC<SpecialtyViewProps> = ({ userId = 'anon', course, isAdmin = false, initialSpecialtyId, onRefreshCourse }) => {
  const [profileKey, setProfileKey] = useState<string>('generic');
  const [visionSupported, setVisionSupported] = useState<boolean>(false);
  const [modulesCourseId, setModulesCourseId] = useState<string>('');
  const [modules, setModules] = useState<SpecialtyModule[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialSpecialtyId || null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [activeQIdx, setActiveQIdx] = useState(0);
  const [tab, setTab] = useState<'guide' | 'practice'>('guide');

  // Practice answer states
  const [userAnswer, setUserAnswer] = useState('');
  const [userDiagramCode, setUserDiagramCode] = useState('');
  const [userImageData, setUserImageData] = useState('');
  const [subAnswers, setSubAnswers] = useState<Record<string, string>>({});
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [discussionOpen, setDiscussionOpen] = useState(false);
  const [feedbackReason, setFeedbackReason] = useState<QuestionFeedbackIssueType>('missing_image');
  const [feedbackDetail, setFeedbackDetail] = useState('');
  const [submittingFeedback, setSubmittingFeedback] = useState(false);
  const [feedbackToast, setFeedbackToast] = useState('');
  const [gradeRes, setGradeRes] = useState<GradeResult | null>(null);
  const [grading, setGrading] = useState(false);
  const [manualScore, setManualScore] = useState<number>(8);
  const { openTeacher } = useAiPageContext();
  const [manualComment, setManualComment] = useState('');
  const [importing, setImporting] = useState(false);
  const [timedMode, setTimedMode] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [hasCuratedPack, setHasCuratedPack] = useState<boolean>(false);
  const [canManageCustom, setCanManageCustom] = useState<boolean>(isAdmin);
  const [createOpen, setCreateOpen] = useState(false);
  const [newSpecTitle, setNewSpecTitle] = useState('');
  const [newSpecGroup, setNewSpecGroup] = useState('自定义专项');
  const [newSpecKeywords, setNewSpecKeywords] = useState('');
  const [newSpecTypes, setNewSpecTypes] = useState<string[]>([]);
  const [newSpecSteps, setNewSpecSteps] = useState('');
  const [savingSpec, setSavingSpec] = useState(false);

  const loadModules = async () => {
    const res = await api.get<{
      profileKey: string;
      hasCuratedPack?: boolean;
      canManage?: boolean;
      visionSupported: boolean;
      modules: SpecialtyModule[];
    }>(`/api/specialties/course/${course.id}`);
    setProfileKey(res.profileKey);
    setHasCuratedPack(Boolean(res.hasCuratedPack ?? res.profileKey !== 'generic'));
    setCanManageCustom(Boolean(res.canManage ?? isAdmin));
    setVisionSupported(res.visionSupported);
    setModules(res.modules);
    setModulesCourseId(course.id);
    if (initialSpecialtyId && res.modules.some((m) => m.id === initialSpecialtyId)) {
      setSelectedId(initialSpecialtyId);
    } else if (!selectedId || !res.modules.some((m) => m.id === selectedId)) {
      setSelectedId(res.modules[0]?.id || null);
    }
  };

  const handleCreateCustomSpecialty = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSpecTitle.trim()) return;
    setSavingSpec(true);
    setBanner(null);
    try {
      const res = await api.post<{ ok: boolean; id: string }>(`/api/specialties/course/${course.id}/custom`, {
        title: newSpecTitle.trim(),
        group: newSpecGroup.trim() || '自定义专项',
        allowedTypes: newSpecTypes,
        matchKeywords: newSpecKeywords.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
        solvingSteps: newSpecSteps.split('\n').map((s) => s.trim()).filter(Boolean),
      });
      setNewSpecTitle('');
      setNewSpecKeywords('');
      setNewSpecTypes([]);
      setNewSpecSteps('');
      setCreateOpen(false);
      setBanner({ type: 'ok', text: '已创建自定义课程专项！' });
      await loadModules();
      if (res.id) setSelectedId(res.id);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setSavingSpec(false);
    }
  };

  const handleDeleteCustomSpecialty = async (specId: string) => {
    if (!confirm('确定删除这个自定义专项？')) return;
    try {
      await api.delete(`/api/specialties/course/${course.id}/custom/${specId}`);
      await loadModules();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  };

  useEffect(() => {
    setSelectedId(initialSpecialtyId || null);
    setModules([]);
    setQuestions([]);
    loadModules().catch(() => {});
  }, [course.id, initialSpecialtyId]);

  const loadQuestions = async (specId: string) => {
    const res = await api.get<{ questions: Question[] }>(`/api/specialties/course/${course.id}/${specId}/questions`);
    setQuestions(res.questions);
    setActiveQIdx(0);
    resetQuestionInputs();
  };

  useEffect(() => {
    if (selectedId && modulesCourseId === course.id && modules.some((m) => m.id === selectedId)) {
      loadQuestions(selectedId).catch(() => {});
    }
  }, [selectedId, modules, modulesCourseId, course.id]);

  // Mini timed test stopwatch
  useEffect(() => {
    if (!timedMode) return;
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [timedMode]);

  const resetQuestionInputs = () => {
    setUserAnswer('');
    setUserDiagramCode('');
    setUserImageData('');
    setSubAnswers({});
    setGradeRes(null);
    setManualComment('');
  };

  const selectedMod = modules.find((m) => m.id === selectedId) || null;
  const currentQ = questions[activeQIdx] || null;

  const handleImportCurated = async () => {
    setImporting(true);
    setBanner(null);
    try {
      const res = await api.post<{ imported: { inserted: number; skipped: number } }>(
        `/api/specialties/course/${course.id}/import-curated`
      );
      setBanner({
        type: 'ok',
        text: `已导入《${course.name}》考纲精选训练包（新增 ${res.imported.inserted} 道校核题，跳过重复 ${res.imported.skipped} 道，零 AI 费用）！`,
      });
      await loadModules();
      if (selectedId) await loadQuestions(selectedId);
      onRefreshCourse();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setImporting(false);
    }
  };

  const [processingPhoto, setProcessingPhoto] = useState(false);

  const buildContextForSpecialtyQuestion = (qid: string, customAction?: string) => {
    const idx = questions.findIndex((item) => item.id === qid);
    const q = idx >= 0 ? questions[idx] : currentQ?.id === qid ? currentQ : null;
    if (!q) return null;
    const isCurrent = currentQ?.id === q.id;
    const qIndex = idx >= 0 ? idx + 1 : activeQIdx + 1;
    return buildSpecialtyQuestionContext({
      courseId: course.id,
      courseName: course.name,
      moduleTitle: selectedMod?.title || null,
      questionId: q.id,
      chapterId: q.chapterId || null,
      index: qIndex,
      total: questions.length,
      userAnswerDraft: isCurrent ? userAnswer || null : null,
      userImageData: isCurrent ? userImageData || null : null,
      answerRevealed: isCurrent ? Boolean(gradeRes) : false,
      customAction,
    });
  };

  // Register live specialty module & current question context for Global AI Private Teacher
  useRegisterAiPageContext(
    tab === 'practice' && currentQ
      ? buildContextForSpecialtyQuestion(currentQ.id)
      : {
          pageId: 'specialty',
          pageTitle: selectedMod ? `课程提分专项 · ${selectedMod.title}` : '课程提分专项',
          courseId: course.id,
          courseName: course.name,
          chapterId: null,
          questionId: null,
          questionIndex: null,
          questionTotal: questions.length,
          userAnswerDraft: null,
          userImageData: null,
          answerRevealed: false,
          currentAction: selectedMod ? `学习专项指南：${selectedMod.title}` : '浏览课程提分专项',
        }
  );

  useRegisterQuestionContextResolver((qid) => buildContextForSpecialtyQuestion(qid));

  const getSpecialtyMaxScore = (q: Question): number => {
    if (q.type === 'material_analysis') {
      return q.subQuestions && q.subQuestions.length > 0
        ? q.subQuestions.reduce((s, sq) => s + (sq.score || 15), 0)
        : 30;
    }
    if (['modeling', 'calculation', 'programming', 'proof'].includes(q.type)) return 10;
    if (['code_reading', 'code_fill'].includes(q.type)) return 8;
    return 2;
  };

  const handleGrade = async (imageOverride?: string) => {
    if (!currentQ) return;
    setGrading(true);
    setBanner(null);
    try {
      const maxScore = gradeRes?.maxScore ?? getSpecialtyMaxScore(currentQ);
      setManualScore(Math.round(maxScore * 0.8 * 2) / 2);
      const effectiveImage = imageOverride !== undefined ? imageOverride : userImageData;

      const res = await api.post<GradeResult>(`/api/questions/${currentQ.id}/grade`, {
        userAnswer,
        maxScore,
        userImageData: effectiveImage || undefined,
        userDiagramCode: userDiagramCode || undefined,
        subAnswers: currentQ.type === 'material_analysis' ? subAnswers : undefined,
        sourceMode: 'specialty_drill',
        examItemId: gradeRes?.examItemId,
      });
      setGradeRes({ ...res, maxScore: res.maxScore ?? maxScore });
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setGrading(false);
    }
  };

  const handleManualGrade = async () => {
    if (!currentQ || !gradeRes?.examItemId) return;
    const maxScore = gradeRes.maxScore ?? getSpecialtyMaxScore(currentQ);
    try {
      const res = await api.post<{ earnedScore: number; maxScore: number; isCorrect: boolean; aiFeedbackMarkdown: string }>(
        `/api/questions/${currentQ.id}/manual-grade`,
        {
          examItemId: gradeRes.examItemId,
          earnedScore: manualScore,
          maxScore,
          comment: manualComment || '对照标准参考图/采分点自评',
        }
      );
      setGradeRes((prev) =>
        prev
          ? {
              ...prev,
              gradingStatus: 'manual_graded',
              earnedScore: res.earnedScore,
              maxScore: res.maxScore,
              isCorrect: res.isCorrect,
              aiFeedbackMarkdown: res.aiFeedbackMarkdown,
            }
          : prev
      );
      onRefreshCourse();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  };

  // Group modules
  const grouped = modules.reduce<Record<string, SpecialtyModule[]>>((acc, m) => {
    (acc[m.group] = acc[m.group] || []).push(m);
    return acc;
  }, {});

  const profileIcon =
    profileKey === 'network'
      ? Calculator
      : profileKey === 'uml'
        ? GitBranch
        : profileKey === 'stl'
          ? Code2
          : FileText;
  const ProfileIcon = profileIcon;

  return (
    <div className="space-y-5">
      {/* Top Banner */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
            <ProfileIcon className="h-5 w-5 text-indigo-600" /> 《{course.name}》针对性提分专项训练
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            {profileKey === 'network' && '前6章考纲范围：七大计算题专项（公式/步骤/例题/单位提醒/限时练）+ 八大选择题专项'}
            {profileKey === 'uml' && '前10章范围：第1～7章核心分析建模（手绘图/Mermaid/PlantUML/参考图对照）；第8～10章严格限客观题'}
            {profileKey === 'stl' && '第2～8章重点：程序阅读写结果（40分）、程序填空、traits/迭代器/容器/算法专项与C++标准核验'}
            {profileKey === 'xisixiang' && '最早开考冲刺：导论+第1～12章高频简答背诵、材料分析多问专项（30分）、关键词与易混表述'}
            {profileKey === 'generic' && '动态专项训练：自动结合本课程章节、高频知识点、题型蓝图与个人错题生成，支持课程创建者自定义专项'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {canManageCustom && (
            <button
              onClick={() => setCreateOpen((v) => !v)}
              data-testid="create-custom-specialty-btn"
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              + 新建自定义专项
            </button>
          )}
          {canManageCustom && hasCuratedPack && (
            <button
              onClick={handleImportCurated}
              disabled={importing}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              一键加载考纲校核精选例题（免费）
            </button>
          )}
        </div>
      </div>

      {createOpen && canManageCustom && (
        <form onSubmit={handleCreateCustomSpecialty} className="rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-3">
          <div className="text-xs font-bold text-indigo-900">为《{course.name}》新建自定义提分专项</div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <input
              type="text"
              required
              value={newSpecTitle}
              onChange={(e) => setNewSpecTitle(e.target.value)}
              placeholder="专项名称，如：动态规划专题"
              className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs"
            />
            <input
              type="text"
              value={newSpecGroup}
              onChange={(e) => setNewSpecGroup(e.target.value)}
              placeholder="分组名，如：核心大题专项"
              className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs"
            />
            <input
              type="text"
              value={newSpecKeywords}
              onChange={(e) => setNewSpecKeywords(e.target.value)}
              placeholder="匹配关键词（逗号分隔，如：背包,LCS,状态转移）"
              className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs"
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(['single_choice', 'fill_blank', 'short_answer', 'calculation', 'proof', 'analysis', 'programming'] as const).map((t) => {
              const checked = newSpecTypes.includes(t);
              return (
                <button
                  type="button"
                  key={t}
                  onClick={() => setNewSpecTypes((prev) => (checked ? prev.filter((x) => x !== t) : [...prev, t]))}
                  className={`rounded-lg border px-2 py-1 text-[11px] ${
                    checked ? 'border-indigo-500 bg-indigo-600 text-white' : 'border-slate-200 bg-white text-slate-600'
                  }`}
                >
                  {QUESTION_TYPE_META[t].label}
                </button>
              );
            })}
          </div>
          <textarea
            rows={2}
            value={newSpecSteps}
            onChange={(e) => setNewSpecSteps(e.target.value)}
            placeholder="解题步骤/复习指南（每行一条，选填）"
            className="w-full rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setCreateOpen(false)} className="rounded-lg px-3 py-1 text-xs text-slate-600 hover:bg-slate-200">
              取消
            </button>
            <button
              type="submit"
              disabled={savingSpec}
              className="rounded-lg bg-indigo-600 px-3.5 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {savingSpec ? '保存中...' : '保存专项'}
            </button>
          </div>
        </form>
      )}

      {banner && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {banner.text}
        </div>
      )}

      {modules.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-14 text-center text-sm text-slate-400">
          当前课程为通用课程，可前往「专项题型刷题」或「考点地图」按章节/知识点训练。
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left Specialty List */}
          <div className="lg:col-span-4 space-y-4">
            {Object.entries(grouped).map(([groupName, items]) => (
              <div key={groupName} className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
                <div className="border-b border-slate-100 bg-slate-50 px-4 py-2.5 text-xs font-extrabold text-slate-700">
                  {groupName}
                </div>
                <div className="divide-y divide-slate-100">
                  {items.map((m) => {
                    const active = m.id === selectedId;
                    const sMeta = SCOPE_STATUS_META[m.scopeStatus] || SCOPE_STATUS_META.normal;
                    return (
                      <button
                        key={m.id}
                        onClick={() => setSelectedId(m.id)}
                        className={`w-full px-4 py-3 text-left transition ${
                          active ? 'bg-indigo-50/80 border-l-4 border-l-indigo-600' : 'hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className={`text-xs font-bold ${active ? 'text-indigo-800' : 'text-slate-800'}`}>
                            {m.title}
                          </span>
                          <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-bold ${sMeta.badge}`}>
                            {m.badge}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                          <span>可用训练题：{m.availableCount} 题</span>
                          <span className="flex items-center gap-1.5">
                            <span>目标 {m.targetCount}+</span>
                            {canManageCustom && m.id.startsWith('custom_spec_') && (
                              <span
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDeleteCustomSpecialty(m.id);
                                }}
                                className="text-rose-500 hover:underline text-[10px]"
                              >
                                删除
                              </span>
                            )}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {/* Right Workspace: Guide + Interactive Practice */}
          <div className="lg:col-span-8 space-y-4">
            {selectedMod && (
              <>
                <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
                    <div>
                      <h2 className="text-base font-extrabold text-slate-900">{selectedMod.title}</h2>
                      {selectedMod.scopeStatus === 'objective_only' && (
                        <div className="mt-1 inline-flex items-center gap-1 rounded bg-sky-50 border border-sky-200 px-2 py-0.5 text-[11px] font-bold text-sky-800">
                          <ShieldAlert className="h-3.5 w-3.5" /> 考纲限定：仅考选择/判断，系统已禁止本专题进入问答与建模画图题！
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 rounded-xl bg-slate-100 p-1">
                      <button
                        onClick={() => setTab('guide')}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold ${
                          tab === 'guide' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
                        }`}
                      >
                        <BookOpen className="h-3.5 w-3.5 inline mr-1" /> 公式与解题模板
                      </button>
                      <button
                        onClick={() => setTab('practice')}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold ${
                          tab === 'practice' ? 'bg-indigo-600 text-white shadow-2xs' : 'text-slate-600'
                        }`}
                      >
                        专项真题训练 ({questions.length})
                      </button>
                    </div>
                  </div>

                  {/* SUB-VIEW A: FORMULA, STEPS, WORKED EXAMPLE & REFERENCE DIAGRAM */}
                  {tab === 'guide' && (
                    <div className="space-y-4 text-sm">
                      {selectedMod.coreFormulas && (
                        <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-4">
                          <div className="text-xs font-extrabold text-indigo-800 mb-2">核心公式</div>
                          <RichContent content={selectedMod.coreFormulas} />
                          {selectedMod.applicabilityConditions && (
                            <p className="text-xs text-slate-600 mt-2 pt-2 border-t border-indigo-100">
                              <strong>适用条件：</strong> {selectedMod.applicabilityConditions}
                            </p>
                          )}
                        </div>
                      )}

                      <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 space-y-2">
                        <div className="text-xs font-extrabold text-slate-700">标准解题步骤与拿分要点</div>
                        <ol className="list-decimal pl-5 space-y-1.5 text-xs text-slate-700">
                          {selectedMod.solvingSteps.map((st, i) => (
                            <li key={i}>{st}</li>
                          ))}
                        </ol>
                      </div>

                      {selectedMod.unitReminders && selectedMod.unitReminders.length > 0 && (
                        <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 space-y-1">
                          <div className="text-xs font-extrabold text-amber-800">⚠️ 单位换算与考场细节提醒</div>
                          {selectedMod.unitReminders.map((u, i) => (
                            <div key={i} className="text-xs text-amber-900">• {u}</div>
                          ))}
                        </div>
                      )}

                      <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-4 space-y-1">
                        <div className="text-xs font-extrabold text-rose-800">高频易错坑点</div>
                        {selectedMod.commonMistakes.map((m, i) => (
                          <div key={i} className="text-xs text-rose-900">✕ {m}</div>
                        ))}
                      </div>

                      {selectedMod.workedExample && (
                        <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 space-y-2.5">
                          <div className="text-xs font-extrabold text-emerald-800">典型例题与逐步推导</div>
                          <div className="text-xs font-semibold text-slate-900">
                            <RichContent content={selectedMod.workedExample.problem} />
                          </div>
                          <div className="rounded-lg bg-white p-3 border border-emerald-100 text-xs">
                            <RichContent content={selectedMod.workedExample.derivation} />
                          </div>
                          <div className="text-xs font-bold text-emerald-800">
                            最终答案：<RichContent content={selectedMod.workedExample.answer} className="inline" />
                          </div>
                        </div>
                      )}

                      {selectedMod.referenceDiagram && (
                        <div className="space-y-1">
                          <div className="text-xs font-extrabold text-slate-700">标准参考图示例</div>
                          <RichContent content={formatMermaidMarkdown(selectedMod.referenceDiagram)} />
                        </div>
                      )}

                      <div className="flex justify-end">
                        <button
                          onClick={() => setTab('practice')}
                          className="rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-bold text-white hover:bg-indigo-700"
                        >
                          开始本专题实战训练 ({questions.length} 题) →
                        </button>
                      </div>
                    </div>
                  )}

                  {/* SUB-VIEW B: SPECIALTY INTERACTIVE PRACTICE (WITH MODELING / MATERIAL ANALYSIS / CODE READING SUPPORT) */}
                  {tab === 'practice' && (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-slate-600">
                            第 {questions.length > 0 ? activeQIdx + 1 : 0} / {questions.length} 题
                          </span>
                          <button
                            onClick={() => {
                              setTimedMode((v) => !v);
                              if (!timedMode) setSeconds(0);
                            }}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-mono font-bold ${
                              timedMode ? 'bg-rose-100 text-rose-700' : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            <Clock className="h-3.5 w-3.5" />
                            {timedMode
                              ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} (计时中)`
                              : '开启限时自测'}
                          </button>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            disabled={activeQIdx === 0}
                            onClick={() => {
                              setActiveQIdx((i) => Math.max(0, i - 1));
                              resetQuestionInputs();
                            }}
                            className="rounded-lg border border-slate-200 px-2.5 py-1 disabled:opacity-40"
                          >
                            上一题
                          </button>
                          <button
                            disabled={activeQIdx >= questions.length - 1}
                            onClick={() => {
                              setActiveQIdx((i) => Math.min(questions.length - 1, i + 1));
                              resetQuestionInputs();
                            }}
                            className="rounded-lg border border-slate-200 px-2.5 py-1 disabled:opacity-40"
                          >
                            下一题
                          </button>
                        </div>
                      </div>

                      {!currentQ ? (
                        <div className="py-10 text-center text-xs text-slate-400">
                          本专题暂无已入库题目，点击右上角「一键加载考纲校核精选例题」或前往「考点地图 → 题库健康」按缺口补题。
                        </div>
                      ) : (
                        <div data-qid={currentQ.id} className="space-y-4">
                          {/* Question Badges */}
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded border px-2 py-0.5 font-bold ${
                                  QUESTION_TYPE_META[currentQ.type]?.color || 'bg-slate-100'
                                }`}
                              >
                                {QUESTION_TYPE_META[currentQ.type]?.label || currentQ.type}
                              </span>
                              {currentQ.isAiGenerated ? (
                                <span className="rounded bg-violet-50 border border-violet-200 px-2 py-0.5 font-semibold text-violet-700">
                                  AI生成 · {currentQ.verifiedStatus === 'human_verified' ? '已核验' : '待核验'}
                                </span>
                              ) : (
                                <span className="rounded bg-amber-50 border border-amber-200 px-2 py-0.5 font-semibold text-amber-800">
                                  真题 / 考纲校核
                                </span>
                              )}
                              {currentQ.codeVerificationStatus === 'verified' && (
                                <span className="rounded bg-emerald-50 border border-emerald-200 px-2 py-0.5 font-semibold text-emerald-700">
                                  ✓ C++标准无UB核验
                                </span>
                              )}
                              {currentQ.codeVerificationStatus === 'pending_verify' && (
                                <span className="rounded bg-orange-50 border border-orange-200 px-2 py-0.5 font-semibold text-orange-700">
                                  ⚠️ 代码答案待核验
                                </span>
                              )}
                              {currentQ.sourceBasis && <span className="text-slate-400">依据：{currentQ.sourceBasis}</span>}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => {
                                  setFeedbackReason(currentQ.needsImage ? 'missing_image' : 'wrong_image');
                                  setFeedbackOpen(true);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-700 whitespace-nowrap shrink-0"
                              >
                                <Flag className="h-3.5 w-3.5 shrink-0" /> 纠错
                              </button>
                              <button
                                type="button"
                                data-testid="specialty-discussion-btn"
                                onClick={() => setDiscussionOpen(true)}
                                className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 whitespace-nowrap shrink-0"
                                title="查看和参与本题公开讨论"
                              >
                                <MessageCircle className="h-3.5 w-3.5 shrink-0" /> 讨论
                              </button>
                              <button
                                type="button"
                                data-testid="specialty-ask-teacher-btn"
                                onClick={() =>
                                  openTeacher({
                                    targetQuestionId: currentQ.id,
                                    pageContextOverride:
                                      buildContextForSpecialtyQuestion(
                                        currentQ.id,
                                        gradeRes
                                          ? `复盘专项训练第 ${activeQIdx + 1} 题解析`
                                          : `专项训练第 ${activeQIdx + 1} 题请求讲解`
                                      ) || undefined,
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0"
                                title="唤起 AI 私人老师讲解本题"
                              >
                                <MessageSquareText className="h-3.5 w-3.5 shrink-0" /> 问AI
                              </button>
                            </div>
                          </div>

                          {feedbackToast && (
                            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                              {feedbackToast}
                            </div>
                          )}

                          {discussionOpen &&
                            currentQ &&
                            typeof document !== 'undefined' &&
                            createPortal(
                              <div
                                className="fixed inset-0 z-[1300] flex justify-end bg-slate-950/40 backdrop-blur-[2px]"
                                onClick={() => setDiscussionOpen(false)}
                              >
                                <div
                                  className="flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-2xl"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                                    <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                                      <MessageCircle className="h-4 w-4 text-indigo-600" /> 本题公开讨论
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => setDiscussionOpen(false)}
                                      className="rounded-lg p-1 text-slate-400 hover:bg-slate-100"
                                    >
                                      <X className="h-4 w-4" />
                                    </button>
                                  </div>
                                  <div className="min-h-0 flex-1">
                                    <DiscussionPanel
                                      targetType="question"
                                      targetId={currentQ.id}
                                      userId={userId}
                                      compact
                                    />
                                  </div>
                                </div>
                              </div>,
                              document.body
                            )}

                          <RichContent content={currentQ.stem} />
                          <StructuredTableRenderer
                            tables={currentQ.structuredTables}
                            rawAnswerValue={userAnswer}
                            onChangeAnswerValue={
                              !gradeRes && currentQ.type === 'fill_blank'
                                ? (nextVal) => setUserAnswer(nextVal)
                                : undefined
                            }
                            readOnly={Boolean(gradeRes)}
                            showAnswers={Boolean(gradeRes)}
                          />

                          <QuestionMedia
                            media={currentQ.media}
                            role={['shared_material', 'stem', 'sub_question']}
                            hideAnswerMedia={!gradeRes}
                          />
                          {currentQ.needsImage &&
                            !(currentQ.media || []).some(
                              (m) =>
                                m.role === 'stem' ||
                                m.role === 'option' ||
                                m.role === 'sub_question' ||
                                m.role === 'shared_material'
                            ) && (
                              <MissingImageNotice
                                reason={currentQ.missingImageReason}
                                onReport={() => {
                                  setFeedbackReason('missing_image');
                                  setFeedbackOpen(true);
                                }}
                              />
                            )}

                          {/* Unified Tablet Handwriting / Scratchpad / Answer Mode Bar */}
                          <HandwritingAnswerBar
                            userId={userId}
                            courseId={course.id}
                            question={currentQ}
                            combinedImageValue={userImageData}
                            textAnswer={userAnswer}
                            currentAnswer={userAnswer}
                            onSelectObjectiveAnswer={(nextAns) => setUserAnswer(nextAns)}
                            disabled={grading || processingPhoto}
                            isObjective={['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type)}
                            questionNumberLabel={`第 ${activeQIdx + 1} 题`}
                            questionIndex={activeQIdx}
                            totalQuestions={questions.length}
                            studyContext={{
                              studyMode: 'specialty',
                              instantJudge: false,
                              gradeResult: gradeRes,
                              grading,
                              isAdmin,
                              onSubmitObjective: () => handleGrade(),
                              onQuestionUpdated: (updated) => {
                                setQuestions((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
                              },
                              onOpenAiTutor: () => {
                                openTeacher({
                                  targetQuestionId: currentQ.id,
                                  pageContextOverride:
                                    buildContextForSpecialtyQuestion(
                                      currentQ.id,
                                      `手写分屏请私人老师讲解专项第 ${activeQIdx + 1} 题`
                                    ) || undefined,
                                });
                              },
                            }}
                            onChangeCombinedImages={setUserImageData}
                            onSubmitDirectly={async (encoded) => {
                              await handleGrade(encoded);
                            }}
                            onPrevQuestion={
                              activeQIdx > 0
                                ? () => {
                                    setActiveQIdx((i) => Math.max(0, i - 1));
                                    resetQuestionInputs();
                                  }
                                : undefined
                            }
                            onNextQuestion={
                              activeQIdx < questions.length - 1
                                ? () => {
                                    setActiveQIdx((i) => Math.min(questions.length - 1, i + 1));
                                    resetQuestionInputs();
                                  }
                                : undefined
                            }
                          />

                          {/* 1. Objective Choice / True-False */}
                          {(currentQ.type === 'single_choice' || currentQ.type === 'true_false') && (
                            <div className="space-y-2">
                              {(currentQ.type === 'true_false' ? ['正确', '错误'] : currentQ.options).map((opt, oi) => {
                                const val =
                                  currentQ.type === 'true_false'
                                    ? opt
                                    : opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + oi);
                                return (
                                  <button
                                    key={oi}
                                    onClick={() => setUserAnswer(val)}
                                    className={`w-full rounded-xl border p-3 text-left text-sm transition ${
                                      userAnswer === val ? 'border-indigo-500 bg-indigo-50 font-semibold' : 'border-slate-200 hover:bg-slate-50'
                                    }`}
                                  >
                                    <RichContent content={opt} />
                                    <QuestionMedia
                                      media={currentQ.media}
                                      role="option"
                                      optionKey={val}
                                      hideAnswerMedia={!gradeRes}
                                      compact
                                    />
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {/* 2. Material Analysis Multi-Subquestion Arena (习思想 30分大题) */}
                          {currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0 && (
                            <div className="space-y-3">
                              {currentQ.subQuestions!.map((sq, sIdx) => (
                                <div key={sq.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-2">
                                  <div className="text-xs font-bold text-slate-900">
                                    第({sIdx + 1})问（满分 {sq.score} 分）：{sq.prompt}
                                  </div>
                                  <textarea
                                    rows={4}
                                    value={subAnswers[sq.id] || ''}
                                    onChange={(e) => setSubAnswers((p) => ({ ...p, [sq.id]: e.target.value }))}
                                    placeholder="按“核心理论表述 + 结合材料分析 + 简明总结”作答..."
                                    className="w-full rounded-xl border border-slate-300 bg-white p-3 text-xs"
                                  />
                                </div>
                              ))}
                            </div>
                          )}

                          {/* 3. UML Modeling Arena (Text + PlantUML/Mermaid + Hand-drawn Image Upload) */}
                          {currentQ.type === 'modeling' && (
                            <div className="space-y-3 rounded-xl border border-fuchsia-200 bg-fuchsia-50/30 p-4">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className="font-bold text-fuchsia-900">UML 分析建模作答台</span>
                                <span className={visionSupported ? 'text-emerald-700 font-semibold' : 'text-amber-700'}>
                                  {visionSupported
                                    ? '✓ 当前 AI 模型支持手绘图视觉批改'
                                    : '⚠️ 当前模型不支持图片视觉：上传手绘图后将自动提供标准参考图对照与人工自评'}
                                </span>
                              </div>
                              <textarea
                                rows={3}
                                value={userAnswer}
                                onChange={(e) => setUserAnswer(e.target.value)}
                                placeholder="1) 文字写出你识别出的参与者/类/状态、关系类型、箭头方向与多重性..."
                                className="w-full rounded-xl border border-slate-300 bg-white p-3 text-xs"
                              />
                              <textarea
                                rows={4}
                                value={userDiagramCode}
                                onChange={(e) => setUserDiagramCode(e.target.value)}
                                placeholder="2) 可选：输入 Mermaid 或 PlantUML 建模文本（AI 可直接按代码批改，且 Mermaid 支持即时预览）..."
                                className="w-full rounded-xl border border-slate-300 bg-white p-3 text-xs font-mono"
                              />
                              {userDiagramCode.trim() && /^(?:`{3,}mermaid\s*\n)?(flowchart|graph|classDiagram|sequenceDiagram|stateDiagram|erDiagram)/i.test(userDiagramCode.trim()) && (
                                <div className="rounded-xl bg-white p-3 border border-slate-200">
                                  <div className="text-[11px] font-bold text-slate-500 mb-1">你的 Mermaid 建模预览</div>
                                  <RichContent
                                    content={formatMermaidMarkdown(userDiagramCode)}
                                    debounceMermaidMs={350}
                                  />
                                </div>
                              )}
                            </div>
                          )}

                          {/* 4. Standard Textarea for Calculation / Code Reading / Code Fill / Short Answer / Programming */}
                          {!['single_choice', 'true_false', 'material_analysis', 'modeling'].includes(currentQ.type) && (
                            <textarea
                              rows={currentQ.type === 'code_reading' ? 3 : 5}
                              value={userAnswer}
                              onChange={(e) => setUserAnswer(e.target.value)}
                              placeholder={
                                currentQ.type === 'code_reading'
                                  ? '逐行写出程序的准确运行输出结果（与 cout 输出一致）...'
                                  : currentQ.type === 'code_fill'
                                    ? '按 (1) ... (2) ... 写出每处代码填空...'
                                    : currentQ.type === 'proof'
                                      ? '写出严谨的证明过程（也可在下方上传手写公式照片让 AI 逐行批改）...'
                                      : '写出你的推导步骤、公式或分点答案...'
                              }
                              className="w-full rounded-xl border border-slate-300 p-3 text-sm font-mono"
                            />
                          )}

                          {!['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type) && (
                            <AnswerPhoto key={currentQ.id} value={userImageData} onChange={setUserImageData}
                              hideThumbnails
                              disabled={grading || processingPhoto} onBusy={setProcessingPhoto} />
                          )}
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              onClick={() => void handleGrade()}
                              disabled={grading || processingPhoto}
                              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                            >
                              {grading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                              提交批改并查看解析
                            </button>
                          </div>

                          {/* Grade Result + Pending Grade Manual Self-Evaluation + Reference Diagram */}
                          {gradeRes && (
                            <div
                              className={`rounded-2xl border p-5 space-y-3 text-xs ${
                                gradeRes.gradingStatus === 'pending_grade'
                                  ? 'border-amber-300 bg-amber-50/70'
                                  : gradeRes.isCorrect
                                    ? 'border-emerald-200 bg-emerald-50/60'
                                    : 'border-rose-200 bg-rose-50/60'
                              }`}
                            >
                              <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2 font-bold text-sm">
                                  {gradeRes.gradingStatus === 'pending_grade' ? (
                                    <>
                                      <AlertTriangle className="h-4 w-4 text-amber-600" />
                                      <span className="text-amber-800">待批改（不计 0 分，请人工自评或重试）</span>
                                    </>
                                  ) : gradeRes.isCorrect ? (
                                    <>
                                      <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                                      <span className="text-emerald-800">答对 / 达标</span>
                                    </>
                                  ) : (
                                    <>
                                      <XCircle className="h-4 w-4 text-rose-600" />
                                      <span className="text-rose-800">存在失分（已记录错题 spaced retest）</span>
                                    </>
                                  )}
                                </div>
                                {gradeRes.earnedScore !== null && (
                                  <span className="rounded bg-white px-2.5 py-1 font-extrabold text-slate-900">
                                    得分：{gradeRes.earnedScore} / {gradeRes.maxScore ?? getSpecialtyMaxScore(currentQ)}
                                  </span>
                                )}
                              </div>

                              <RichContent content={gradeRes.aiFeedbackMarkdown} />

                              <SubmittedHandwritingGallery encodedImages={userImageData} />

                              {currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0 && (
                                <MaterialSubScoresView
                                  subQuestions={currentQ.subQuestions!}
                                  subScores={gradeRes.subScores}
                                  showReferenceAnswers={false}
                                />
                              )}

                              {gradeRes.gradingStatus === 'pending_grade' && (
                                <div className="rounded-xl bg-white border border-amber-200 p-3.5 space-y-2">
                                  <div className="font-bold text-slate-800">
                                    对照下方标准答案/参考图进行人工自评（满分 {gradeRes.maxScore ?? getSpecialtyMaxScore(currentQ)} 分）：
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2">
                                    <label className="text-slate-600">自评得分：</label>
                                    <input
                                      type="number"
                                      step={0.5}
                                      min={0}
                                      max={gradeRes.maxScore ?? getSpecialtyMaxScore(currentQ)}
                                      value={manualScore}
                                      onChange={(e) => setManualScore(Number(e.target.value))}
                                      className="w-20 rounded-lg border border-slate-300 px-2 py-1 font-bold"
                                    />
                                    <span className="text-slate-400">/ {gradeRes.maxScore ?? getSpecialtyMaxScore(currentQ)} 分</span>
                                    <input
                                      type="text"
                                      value={manualComment}
                                      onChange={(e) => setManualComment(e.target.value)}
                                      placeholder="自评备注（如：漏画多重性扣2分）"
                                      className="flex-1 rounded-lg border border-slate-300 px-2.5 py-1"
                                    />
                                    <button
                                      onClick={handleManualGrade}
                                      className="rounded-lg bg-indigo-600 px-3 py-1 font-bold text-white hover:bg-indigo-700"
                                    >
                                      保存自评
                                    </button>
                                  </div>
                                </div>
                              )}

                              <ReferenceDiagram key={currentQ.id} question={currentQ} />

                              <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-2">
                                <div className="font-bold text-emerald-700">标准答案与采分点</div>
                                {currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0 ? (
                                  currentQ.subQuestions!.map((sq, i) => (
                                    <div key={sq.id} className="border-t border-slate-100 pt-2 first:border-0 first:pt-0 space-y-1">
                                      <div className="font-bold text-slate-800">第({i + 1})问参考答案（{sq.score}分）：</div>
                                      <RichContent content={sq.answer} />
                                      <div className="text-[11px] text-indigo-700">采分点：{sq.rubric.join(' ｜ ')}</div>
                                    </div>
                                  ))
                                ) : (
                                  <RichContent content={currentQ.answer || gradeRes.standardAnswer} />
                                )}

                                <QuestionMedia media={currentQ.media} role="reference_answer" />

                                {currentQ.conciseAnswer && (
                                  <div className="rounded bg-amber-50 p-2 text-amber-900">
                                    <strong>考场精简背诵版：</strong> {currentQ.conciseAnswer}
                                  </div>
                                )}
                                {currentQ.memoryTip && (
                                  <div className="text-indigo-700">💡 记忆提示：{currentQ.memoryTip}</div>
                                )}
                                {currentQ.commonMistake && (
                                  <div className="text-rose-700">⚠️ 易错提醒：{currentQ.commonMistake}</div>
                                )}
                                {currentQ.explanation && (
                                  <div className="pt-2 border-t border-slate-100">
                                    <div className="font-bold text-slate-600 mb-1">详细解析 / 状态追踪</div>
                                    <RichContent content={currentQ.explanation} />
                                    <QuestionMedia media={currentQ.media} role="explanation" />
                                  </div>
                                )}
                                {!currentQ.explanation && (currentQ.media || []).some((m) => m.role === 'explanation') && (
                                  <div className="pt-2 border-t border-slate-100">
                                    <div className="font-bold text-slate-600 mb-1">解析图示</div>
                                    <QuestionMedia media={currentQ.media} role="explanation" />
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {feedbackOpen && currentQ && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <Flag className="h-4 w-4 text-amber-600" /> 专项题目纠错与图片反馈
              </h3>
              <button onClick={() => setFeedbackOpen(false)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setSubmittingFeedback(true);
                try {
                  await drillApi.submitFeedback(currentQ.id, {
                    issueType: feedbackReason,
                    description: feedbackDetail.trim() || '题目或配图存在问题，请管理员复核',
                  });
                  setFeedbackOpen(false);
                  setFeedbackDetail('');
                  setFeedbackToast('已提交报错反馈，管理员将尽快在图片复核台处理。');
                } finally {
                  setSubmittingFeedback(false);
                }
              }}
              className="space-y-3"
            >
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">问题类型</label>
                <select
                  value={feedbackReason}
                  onChange={(e) => setFeedbackReason(e.target.value as QuestionFeedbackIssueType)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs bg-white"
                >
                  <option value="missing_image">题目缺图（原题应有图但未显示）</option>
                  <option value="wrong_image">配图错误（与题干不符或复用错图）</option>
                  <option value="cropped_image">图片裁切不完整或混入邻题</option>
                  <option value="answer_leaked_in_image">题干图片泄露参考答案</option>
                  <option value="blurry_image">图片模糊看不清</option>
                  <option value="wrong_answer">标准答案有误</option>
                  <option value="unclear">题干/选项歧义或不完整</option>
                  <option value="typo">公式/代码/排版错误</option>
                  <option value="other">其他质量问题</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">问题描述</label>
                <textarea
                  rows={3}
                  value={feedbackDetail}
                  onChange={(e) => setFeedbackDetail(e.target.value)}
                  placeholder="请简述图片缺失、裁切或答案问题..."
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setFeedbackOpen(false)}
                  className="rounded-xl px-3.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submittingFeedback}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {submittingFeedback && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  提交反馈
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
