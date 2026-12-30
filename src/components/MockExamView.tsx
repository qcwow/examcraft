import React, { useEffect, useRef, useState } from 'react';
import {
  ClipboardList,
  Sparkles,
  Loader2,
  Clock,
  Flag,
  Send,
  Printer,
  Download,
  Trash2,
  ArrowLeft,
  CheckCircle2,
  XCircle,
  Pause,
  Play,
  Save,
  Eye,
  MessageSquareText,
} from 'lucide-react';
import { api, ApiHttpError } from '../lib/api';
import { getUserStorageItem, removeUserStorageItem, setUserStorageItem } from '../lib/userStorage';
import {
  QUESTION_TYPE_META,
  type Course,
  type ExamDetail,
  type ExamListItem,
} from '../types';
import { RichContent } from './RichContent';
import { AnswerPhoto, ReferenceDiagram } from './AnswerMedia';
import { QuestionVerifyBar } from './QuestionVerifyBar';
import { QuestionAiDrawer, SelectionAskPopover, type SelectionAskRequest } from './QuestionAiDrawer';
import { MaterialAnalysisInput, MaterialSubScoresView } from './MaterialAnalysisSection';

interface MockExamViewProps {
  course: Course;
  userId?: string;
  isAdmin?: boolean;
  initialExamId?: string | null;
  hasExternalTiku?: boolean;
  onRefreshCourse: () => void;
  onGoMaterials: () => void;
}

interface LocalExamDraft {
  examId: string;
  updatedAt: string;
  answers: Record<string, string>;
  photos: Record<string, string>;
  flags: Record<string, boolean>;
}

export const MockExamView: React.FC<MockExamViewProps> = ({
  course,
  userId,
  isAdmin = false,
  initialExamId,
  hasExternalTiku,
  onRefreshCourse,
  onGoMaterials,
}) => {
  const [exams, setExams] = useState<ExamListItem[]>([]);
  const [activeExam, setActiveExam] = useState<ExamDetail | null>(null);

  // Generator options
  const [customTitle, setCustomTitle] = useState('');
  const [sourceMode, setSourceMode] = useState<'ai_fresh' | 'hybrid' | 'bank_only'>('hybrid');
  const [timingMode, setTimingMode] = useState<'timed' | 'untimed'>('timed');
  const [preferUnpracticed, setPreferUnpracticed] = useState(true);
  const [preflight, setPreflight] = useState<{
    canBuildCompleteFromBank: boolean;
    blueprintTotalScore: number;
    totalRequired: number;
    totalGap: number;
    sections: Array<{ label: string; requiredCount: number; availableInScope: number; gap: number }>;
  } | null>(null);
  const [generating, setGenerating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [regrading, setRegrading] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [lastSavedText, setLastSavedText] = useState('');
  const [recoveredLocalDraft, setRecoveredLocalDraft] = useState(false);
  const [draftVersion, setDraftVersion] = useState(0);
  const [manualScoreDraft, setManualScoreDraft] = useState<Record<string, number>>({});
  const [manualNoteDraft, setManualNoteDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [aiExamItem, setAiExamItem] = useState<{ questionId: string; label: string; userAnswer: string; feedback: string } | null>(null);
  const [pendingSelection, setPendingSelection] = useState<SelectionAskRequest | null>(null);
  const examQuestionsRef = useRef<HTMLDivElement | null>(null);

  // Exam runner local state
  const [localAnswers, setLocalAnswers] = useState<Record<string, string>>({});
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [processingPhoto, setProcessingPhoto] = useState(false);
  const [localFlags, setLocalFlags] = useState<Record<string, boolean>>({});
  const [previewMap, setPreviewMap] = useState<Record<string, boolean>>({});
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [timerPaused, setTimerPaused] = useState(false);
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);
  const hydratedExamRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const draftVersionRef = useRef(0);
  draftVersionRef.current = draftVersion;

  const draftStorageKey = (examId: string) => `exam_draft_${examId}`;

  const loadExams = () => {
    api.get<ExamListItem[]>(`/api/exams/course/${course.id}`).then(setExams).catch(() => {});
  };

  useEffect(() => {
    setActiveExam(null);
    hydratedExamRef.current = null;
    dirtyRef.current = false;
    loadExams();
    api
      .post<typeof preflight>(`/api/exams/course/${course.id}/preflight`, {})
      .then(setPreflight)
      .catch(() => setPreflight(null));
  }, [course.id]);

  const openExam = async (examId: string) => {
    const detail = await api.get<ExamDetail>(`/api/exams/${examId}`);
    setActiveExam(detail);

    const serverAnsMap: Record<string, string> = {};
    const serverPhotoMap: Record<string, string> = {};
    const serverFlagMap: Record<string, boolean> = {};
    detail.items.forEach((it) => {
      serverAnsMap[it.id] = it.userAnswer || '';
      serverPhotoMap[it.id] = it.userImageData || '';
      serverFlagMap[it.id] = it.flagged;
    });

    // Offline draft recovery: only if exam is still in_progress and per-user local draft is newer than server draft
    let nextAns = serverAnsMap;
    let nextPhotos = serverPhotoMap;
    let nextFlags = serverFlagMap;
    let recovered = false;

    if (detail.status === 'in_progress' && userId) {
      const rawLocal = getUserStorageItem(userId, draftStorageKey(examId));
      if (rawLocal) {
        try {
          const parsed = JSON.parse(rawLocal) as LocalExamDraft;
          if (
            parsed.examId === examId &&
            parsed.updatedAt &&
            (!detail.draftUpdatedAt || parsed.updatedAt > detail.draftUpdatedAt)
          ) {
            nextAns = { ...serverAnsMap, ...parsed.answers };
            nextPhotos = { ...serverPhotoMap, ...parsed.photos };
            nextFlags = { ...serverFlagMap, ...parsed.flags };
            recovered = true;
          }
        } catch {
          // ignore malformed local draft
        }
      }
    } else if (userId && detail.status !== 'in_progress') {
      removeUserStorageItem(userId, draftStorageKey(examId));
    }

    setLocalAnswers(nextAns);
    setPhotos(nextPhotos);
    setLocalFlags(nextFlags);
    setRecoveredLocalDraft(recovered);
    setDraftVersion(detail.draftVersion ?? 0);
    draftVersionRef.current = detail.draftVersion ?? 0;
    setSaveStatus(recovered ? 'error' : 'idle');
    setLastSavedText(detail.draftUpdatedAt ? new Date(detail.draftUpdatedAt).toLocaleTimeString('zh-CN') : '');

    // Authoritative persistent timer from server (never resets to full 120 minutes!)
    setTimerPaused(Boolean(detail.isPaused));
    if (detail.timingMode === 'untimed' || detail.remainingSeconds === null || detail.remainingSeconds === undefined) {
      setSecondsLeft(null);
      setExpiresAtMs(null);
    } else {
      setSecondsLeft(detail.remainingSeconds);
      setExpiresAtMs(detail.expiresAt ? new Date(detail.expiresAt).getTime() : Date.now() + detail.remainingSeconds * 1000);
    }

    hydratedExamRef.current = examId;
    dirtyRef.current = recovered;
    setError('');
  };

  useEffect(() => {
    if (initialExamId) {
      openExam(initialExamId).catch(() => {});
    }
  }, [initialExamId]);

  // Drift-free countdown anchored to server `expiresAtMs` (survives background tabs & sleep)
  useEffect(() => {
    if (!activeExam || activeExam.status !== 'in_progress' || timerPaused || expiresAtMs === null) return;
    const syncRemaining = () => {
      const rem = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
      setSecondsLeft(rem);
    };
    syncRemaining();
    const timer = setInterval(syncRemaining, 1000);
    return () => clearInterval(timer);
  }, [activeExam?.id, activeExam?.status, timerPaused, expiresAtMs]);

  const persistLocalDraftSnapshot = (
    examId: string,
    ans: Record<string, string>,
    ph: Record<string, string>,
    fl: Record<string, boolean>
  ) => {
    if (!userId) return;
    const payload: LocalExamDraft = {
      examId,
      updatedAt: new Date().toISOString(),
      answers: ans,
      photos: ph,
      flags: fl,
    };
    setUserStorageItem(userId, draftStorageKey(examId), JSON.stringify(payload));
  };

  const buildPayloadItems = () =>
    (activeExam?.items || []).map((it) => ({
      id: it.id,
      userAnswer: localAnswers[it.id] || '',
      userImageData: photos[it.id] || '',
      flagged: Boolean(localFlags[it.id]),
    }));

  const syncDraftToServer = async (quiet = false) => {
    if (!activeExam || activeExam.status !== 'in_progress' || submitting) return;
    if (!quiet) setSavingDraft(true);
    setSaveStatus('saving');
    const clientUpdatedAt = new Date().toISOString();
    persistLocalDraftSnapshot(activeExam.id, localAnswers, photos, localFlags);
    try {
      const res = await api.put<{
        ok: boolean;
        draftVersion: number;
        draftUpdatedAt: string;
        remainingSeconds?: number | null;
        expiresAt?: string | null;
      }>(`/api/exams/${activeExam.id}/progress`, {
        items: buildPayloadItems(),
        draftVersion: draftVersionRef.current,
        clientUpdatedAt,
      });
      setDraftVersion(res.draftVersion);
      draftVersionRef.current = res.draftVersion;
      dirtyRef.current = false;
      setRecoveredLocalDraft(false);
      setSaveStatus('saved');
      setLastSavedText(new Date(res.draftUpdatedAt).toLocaleTimeString('zh-CN'));
      if (userId) removeUserStorageItem(userId, draftStorageKey(activeExam.id));
    } catch (err) {
      if (err instanceof ApiHttpError && err.code === 'EXAM_ALREADY_SUBMITTED') {
        dirtyRef.current = false;
        if (userId) removeUserStorageItem(userId, draftStorageKey(activeExam.id));
        await openExam(activeExam.id);
        return;
      }
      setSaveStatus('error');
    } finally {
      if (!quiet) setSavingDraft(false);
    }
  };

  // Debounced auto-save (1.2s after any answer/photo/flag change while in_progress)
  useEffect(() => {
    if (!activeExam || activeExam.status !== 'in_progress') return;
    if (hydratedExamRef.current !== activeExam.id) return;
    if (!dirtyRef.current) return;

    persistLocalDraftSnapshot(activeExam.id, localAnswers, photos, localFlags);
    const timer = setTimeout(() => {
      void syncDraftToServer(true);
    }, 1200);
    return () => clearTimeout(timer);
  }, [localAnswers, photos, localFlags, activeExam?.id, activeExam?.status]);

  const handleTogglePause = async () => {
    if (!activeExam || activeExam.status !== 'in_progress') return;
    try {
      const endpoint = timerPaused ? `/api/exams/${activeExam.id}/resume` : `/api/exams/${activeExam.id}/pause`;
      const res = await api.post<{ isPaused: boolean; remainingSeconds: number | null; expiresAt: string | null }>(endpoint, {});
      setTimerPaused(res.isPaused);
      setSecondsLeft(res.remainingSeconds);
      setExpiresAtMs(res.expiresAt ? new Date(res.expiresAt).getTime() : null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleGenerateMock = async () => {
    setGenerating(true);
    setError('');
    try {
      const res = await api.post<{ id: string }>(`/api/exams/course/${course.id}/generate-mock`, {
        title: customTitle.trim() || undefined,
        sourceMode,
        timingMode,
        preferUnpracticed,
      });
      setCustomTitle('');
      loadExams();
      onRefreshCourse();
      await openExam(res.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setGenerating(false);
    }
  };

  const handleRegradePending = async (itemId?: string) => {
    if (!activeExam) return;
    setRegrading(true);
    setError('');
    try {
      await api.post(`/api/exams/${activeExam.id}/regrade`, itemId ? { itemId } : {});
      await openExam(activeExam.id);
      loadExams();
      onRefreshCourse();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRegrading(false);
    }
  };

  const handleManualGradeItem = async (itemId: string, maxScore: number) => {
    if (!activeExam) return;
    const score = manualScoreDraft[itemId] ?? Math.round(maxScore * 0.8 * 2) / 2;
    const comment = manualNoteDraft[itemId] || '';
    try {
      await api.put(`/api/exams/${activeExam.id}/items/${itemId}/manual-grade`, {
        earnedScore: score,
        comment,
      });
      await openExam(activeExam.id);
      loadExams();
      onRefreshCourse();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleSaveDraft = async () => {
    await syncDraftToServer(false);
  };

  const handleSubmitExam = async () => {
    if (!activeExam || submitting) return;
    const unanswered = activeExam.items.filter(it => !photos[it.id] && !localAnswers[it.id]?.trim()).length;
    const tip =
      unanswered > 0
        ? `还有 ${unanswered} 道题未作答，确定现在交卷并启动 AI 全卷阅卷吗？`
        : '确定交卷并启动 AI 全卷评分与考情诊断吗？';
    if (!confirm(tip)) return;

    setSubmitting(true);
    setError('');
    try {
      await api.post(`/api/exams/${activeExam.id}/submit`, { items: buildPayloadItems() });
      dirtyRef.current = false;
      if (userId) removeUserStorageItem(userId, draftStorageKey(activeExam.id));
      await openExam(activeExam.id);
      loadExams();
      onRefreshCourse();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteExam = async (id: string) => {
    if (!confirm('确定删除这套模拟试卷记录？（该试卷的答题记录与统计也将同步清理）')) return;
    await api.delete(`/api/exams/${id}`);
    if (userId) removeUserStorageItem(userId, draftStorageKey(id));
    loadExams();
    onRefreshCourse();
  };

  const formatClock = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const updateAnswer = (itemId: string, value: string) => {
    dirtyRef.current = true;
    setLocalAnswers((p) => ({ ...p, [itemId]: value }));
  };

  const updateFlag = (itemId: string) => {
    dirtyRef.current = true;
    setLocalFlags((p) => ({ ...p, [itemId]: !p[itemId] }));
  };

  const updatePhoto = (itemId: string, data: string) => {
    dirtyRef.current = true;
    setPhotos((prev) => ({ ...prev, [itemId]: data }));
  };

  const toggleMulti = (itemId: string, letter: string) => {
    const cur = new Set((localAnswers[itemId] || '').split('').filter(Boolean));
    if (cur.has(letter)) cur.delete(letter);
    else cur.add(letter);
    updateAnswer(itemId, Array.from(cur).sort().join(''));
  };

  // === VIEW 1: Active Exam Paper (Taking or Graded Report) ===
  if (activeExam) {
    const isGraded = activeExam.status === 'graded' || activeExam.status === 'partially_graded';
    const pendingCount = activeExam.items.filter((i) => i.gradingStatus === 'pending_grade').length;
    const answeredCount = activeExam.items.filter(it => photos[it.id] || localAnswers[it.id]?.trim()).length;

    return (
      <div className="space-y-5">
        {/* Sticky Exam Header */}
        <div className="no-print sticky top-0 z-20 rounded-2xl border border-slate-200 bg-white/95 backdrop-blur-xs px-5 py-3.5 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setActiveExam(null)}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              title="返回模拟卷列表"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div>
              <h2 className="text-sm font-bold text-slate-900">{activeExam.title}</h2>
              <div className="text-xs text-slate-500">
                共 {activeExam.items.length} 题 · 总分 {activeExam.totalScore} 分 · 已答 {answeredCount}/{activeExam.items.length}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isGraded ? (
              <>
                {secondsLeft !== null ? (
                  <div
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-mono font-bold ${
                      secondsLeft <= 300 ? 'bg-rose-100 text-rose-700' : 'bg-slate-100 text-slate-800'
                    }`}
                  >
                    <Clock className="h-3.5 w-3.5 text-indigo-600" />
                    {formatClock(secondsLeft)}
                    {timerPaused && <span className="text-[10px] font-sans text-amber-700">(已暂停)</span>}
                    <button
                      onClick={() => void handleTogglePause()}
                      className="ml-1 text-slate-500 hover:text-slate-800"
                      title={timerPaused ? '恢复计时' : '暂停计时（持久保存）'}
                    >
                      {timerPaused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
                    </button>
                  </div>
                ) : (
                  <span className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600">
                    自由练习模式（不限时）
                  </span>
                )}
                <span className="text-[11px] text-slate-500 hidden sm:inline">
                  {saveStatus === 'saving'
                    ? '自动保存中...'
                    : saveStatus === 'saved'
                      ? `✓ 已保存 ${lastSavedText}`
                      : saveStatus === 'error'
                        ? '⚠ 保存失败（已本地暂存）'
                        : recoveredLocalDraft
                          ? '已恢复离线草稿'
                          : ''}
                </span>
                <button
                  onClick={handleSaveDraft}
                  disabled={savingDraft || processingPhoto || submitting}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Save className="h-3.5 w-3.5" /> {savingDraft ? '保存中...' : '立即保存'}
                </button>
                <button
                  onClick={handleSubmitExam}
                  disabled={submitting || processingPhoto || savingDraft}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  {submitting ? 'AI 正在全卷阅卷...' : '交卷并 AI 评分'}
                </button>
              </>
            ) : (
              <>
                <a
                  href={`/api/exams/${activeExam.id}/export?answers=1`}
                  download={`${activeExam.title}-含解析.md`}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Download className="h-3.5 w-3.5" /> 导出 Markdown
                </a>
                <button
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  <Printer className="h-3.5 w-3.5" /> 打印 / 另存 PDF
                </button>
              </>
            )}
          </div>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{error}</div>
        )}

        {/* Graded Summary Banner */}
        {isGraded && (
          <div className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50 via-white to-emerald-50/50 p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-indigo-100 pb-4">
              <div>
                <div className="text-xs font-semibold text-indigo-600">
                  {pendingCount > 0 ? `部分已批改（尚有 ${pendingCount} 题待批改，未计 0 分）` : '全卷阅卷已完成'}
                </div>
                <h3 className="text-xl font-bold text-slate-900 mt-0.5">{activeExam.title}</h3>
              </div>
              <div className="flex items-center gap-3">
                {pendingCount > 0 && (
                  <button
                    onClick={() => handleRegradePending()}
                    disabled={regrading}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-600 disabled:opacity-50"
                  >
                    {regrading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    重试 AI 批改 ({pendingCount} 题)
                  </button>
                )}
                <div className="flex items-baseline gap-1.5 rounded-2xl bg-white border border-indigo-100 px-5 py-3 shadow-xs">
                  <span className="text-3xl font-extrabold text-indigo-600">{activeExam.earnedScore ?? 0}</span>
                  <span className="text-sm font-medium text-slate-400">/ {activeExam.totalScore} 分</span>
                  <span className="ml-2 rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-bold text-indigo-700">
                    {Math.round(((activeExam.earnedScore || 0) / Math.max(1, activeExam.totalScore)) * 100)}%
                  </span>
                </div>
              </div>
            </div>
            {activeExam.aiSummaryMarkdown && (
              <div>
                <div className="text-xs font-bold text-slate-500 mb-2">考后诊断与提分处方</div>
                <RichContent content={activeExam.aiSummaryMarkdown} className="text-sm" />
              </div>
            )}
          </div>
        )}

        {/* Paper Grid: Questions + Answer Sheet */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div ref={examQuestionsRef} className="lg:col-span-9 space-y-4">
            <SelectionAskPopover
              containerRef={examQuestionsRef}
              disabled={!isGraded}
              onAction={(quotedText, autoPrompt) => {
                if (!isGraded) return;
                const sel = window.getSelection();
                const node = sel?.anchorNode;
                const el = node instanceof HTMLElement ? node : node?.parentElement;
                const qid = el?.closest('[data-qid]')?.getAttribute('data-qid');
                const foundIdx = activeExam.items.findIndex((it) => it.questionId === qid);
                const targetIdx = foundIdx >= 0 ? foundIdx : 0;
                const target = activeExam.items[targetIdx];
                if (!target) return;
                setAiExamItem({
                  questionId: target.questionId,
                  label: `第 ${targetIdx + 1} 题 · ${QUESTION_TYPE_META[target.question.type]?.label || target.question.type}`,
                  userAnswer: target.userAnswer || localAnswers[target.id] || '',
                  feedback: target.aiFeedbackMarkdown || '',
                });
                setPendingSelection({ quotedText, autoPrompt, seq: Date.now() });
              }}
            />
            {activeExam.items.map((item, idx) => {
              const q = item.question;
              const ans = localAnswers[item.id] || '';
              return (
                <div
                  key={item.id}
                  id={`exam-q-${idx}`}
                  data-qid={item.questionId}
                  className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4 scroll-mt-24"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
                    <div className="flex items-center gap-2">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">
                        {idx + 1}
                      </span>
                      <span
                        className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${
                          QUESTION_TYPE_META[q.type]?.color || 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {QUESTION_TYPE_META[q.type]?.label || q.type}
                      </span>
                      <span className="text-xs font-semibold text-slate-500">（{item.maxScore} 分）</span>
                    </div>

                    <div className="flex items-center gap-2">
                      {isGraded ? (
                        item.gradingStatus === 'pending_grade' ? (
                          <span className="inline-flex items-center gap-1 rounded-lg bg-amber-100 px-2.5 py-1 text-xs font-bold text-amber-800">
                            ⏳ 待批改（不计 0 分）
                          </span>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold ${
                              item.isCorrect
                                ? 'bg-emerald-50 text-emerald-700'
                                : (item.earnedScore || 0) > 0
                                  ? 'bg-amber-50 text-amber-700'
                                  : 'bg-rose-50 text-rose-700'
                            }`}
                          >
                            {item.isCorrect ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                            {item.gradingStatus === 'manual_graded' ? '人工自评 ' : '得分 '}
                            {item.earnedScore ?? 0} / {item.maxScore}
                          </span>
                        )
                      ) : (
                        <button
                          type="button"
                          onClick={() => updateFlag(item.id)}
                          className={`no-print inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ${
                            localFlags[item.id]
                              ? 'bg-amber-100 text-amber-800'
                              : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700'
                          }`}
                        >
                          <Flag className="h-3.5 w-3.5" /> {localFlags[item.id] ? '已标存疑' : '标记'}
                        </button>
                      )}
                    </div>
                  </div>

                  <RichContent content={q.stem} />

                  {/* Options / Answer input */}
                  {q.type === 'single_choice' && (
                    <div className="space-y-2">
                      {q.options.map((opt, oi) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + oi);
                        const selected = ans === letter;
                        return (
                          <button
                            key={oi}
                            type="button"
                            disabled={isGraded}
                            onClick={() => updateAnswer(item.id, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3 text-left text-sm transition ${
                              selected
                                ? 'border-indigo-500 bg-indigo-50/70'
                                : 'border-slate-200 hover:bg-slate-50'
                            } disabled:cursor-default`}
                          >
                            <span
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                                selected ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {q.type === 'multiple_choice' && (
                    <div className="space-y-2">
                      {q.options.map((opt, oi) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + oi);
                        const selected = ans.includes(letter);
                        return (
                          <button
                            key={oi}
                            type="button"
                            disabled={isGraded}
                            onClick={() => toggleMulti(item.id, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3 text-left text-sm transition ${
                              selected ? 'border-violet-500 bg-violet-50/70' : 'border-slate-200 hover:bg-slate-50'
                            } disabled:cursor-default`}
                          >
                            <span
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-bold ${
                                selected ? 'bg-violet-600 text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {q.type === 'true_false' && (
                    <div className="grid grid-cols-2 gap-3">
                      {['正确', '错误'].map((val) => (
                        <button
                          key={val}
                          type="button"
                          disabled={isGraded}
                          onClick={() => updateAnswer(item.id, val)}
                          className={`rounded-xl border py-2.5 text-sm font-semibold ${
                            ans === val ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-700'
                          }`}
                        >
                          {val}
                        </button>
                      ))}
                    </div>
                  )}

                  {q.type === 'material_analysis' && (q.subQuestions?.length || 0) > 0 && (
                    <MaterialAnalysisInput
                      subQuestions={q.subQuestions!}
                      rawValue={ans}
                      disabled={isGraded}
                      onChange={(nextJson) => updateAnswer(item.id, nextJson)}
                    />
                  )}

                  {!['single_choice', 'multiple_choice', 'true_false'].includes(q.type) &&
                    !(q.type === 'material_analysis' && (q.subQuestions?.length || 0) > 0) && (
                    <div className="space-y-1.5">
                      {!isGraded && (
                        <div className="flex justify-end no-print">
                          <button
                            type="button"
                            onClick={() => setPreviewMap((p) => ({ ...p, [item.id]: !p[item.id] }))}
                            className="inline-flex items-center gap-1 text-xs text-indigo-600 hover:underline"
                          >
                            <Eye className="h-3 w-3" /> {previewMap[item.id] ? '返回编辑' : '公式/代码预览'}
                          </button>
                        </div>
                      )}
                      {isGraded || previewMap[item.id] ? (
                        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-sm">
                          <div className="text-[11px] font-semibold text-slate-400 mb-1">你的作答：</div>
                          <RichContent content={ans || (photos[item.id] ? '见答卷照片' : '（未作答）')} />
                        </div>
                      ) : (
                        <textarea
                          rows={q.type === 'fill_blank' ? 2 : 5}
                          value={ans}
                          onChange={(e) => updateAnswer(item.id, e.target.value)}
                          placeholder="在此作答（支持 LaTeX 公式与代码块）..."
                          className="w-full rounded-xl border border-slate-300 p-3 text-sm font-mono focus:border-indigo-500 focus:outline-none"
                        />
                      )}
                    </div>
                  )}

                  {!['single_choice', 'multiple_choice', 'true_false'].includes(q.type) && (!isGraded || photos[item.id]) && (
                    <AnswerPhoto value={photos[item.id]} disabled={isGraded || submitting || savingDraft || processingPhoto}
                      onBusy={setProcessingPhoto}
                      onChange={data => updatePhoto(item.id, data)} />
                  )}
                  {/* Graded Feedback & Standard Answer */}
                  {isGraded && (
                    <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-4 space-y-3 text-sm">
                      {item.gradingStatus === 'pending_grade' && (
                        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 space-y-2 text-xs">
                          <div className="font-bold text-amber-900">
                            AI 批改暂未完成（本题未判 0 分，不会影响掌握率或错题本）。你可以重试 AI 批改，或直接对照下方标准答案人工自评：
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              onClick={() => handleRegradePending(item.id)}
                              disabled={regrading}
                              className="rounded-lg bg-amber-500 px-3 py-1 font-bold text-white hover:bg-amber-600 disabled:opacity-50"
                            >
                              重试 AI 批改此题
                            </button>
                            <span className="text-slate-500">或人工自评：</span>
                            <input
                              type="number"
                              min={0}
                              max={item.maxScore}
                              step={0.5}
                              value={manualScoreDraft[item.id] ?? Math.round(item.maxScore * 0.8)}
                              onChange={(e) => setManualScoreDraft((p) => ({ ...p, [item.id]: Number(e.target.value) }))}
                              className="w-20 rounded-lg border border-slate-300 bg-white px-2 py-1 font-bold"
                            />
                            <span className="text-slate-500">/ {item.maxScore} 分</span>
                            <input
                              type="text"
                              value={manualNoteDraft[item.id] || ''}
                              onChange={(e) => setManualNoteDraft((p) => ({ ...p, [item.id]: e.target.value }))}
                              placeholder="自评备注(可选)"
                              className="flex-1 min-w-[140px] rounded-lg border border-slate-300 bg-white px-2.5 py-1"
                            />
                            <button
                              onClick={() => handleManualGradeItem(item.id, item.maxScore)}
                              className="rounded-lg bg-indigo-600 px-3 py-1 font-bold text-white hover:bg-indigo-700"
                            >
                              保存自评
                            </button>
                          </div>
                        </div>
                      )}

                      {q.type === 'material_analysis' && (q.subQuestions?.length || 0) > 0 && (
                        <MaterialSubScoresView
                          subQuestions={q.subQuestions!}
                          subScores={item.subScores}
                          showReferenceAnswers={true}
                        />
                      )}

                      {item.aiFeedbackMarkdown && (
                        <div>
                          <div className="text-xs font-bold text-indigo-700 mb-1">阅卷点评</div>
                          <RichContent content={item.aiFeedbackMarkdown} className="text-xs" />
                        </div>
                      )}

                      {item.rubricBreakdown.length > 0 && (
                        <div className="rounded-lg bg-white p-3 border border-slate-200/80 space-y-1">
                          <div className="text-[11px] font-bold text-slate-500">采分点细则</div>
                          {item.rubricBreakdown.map((rb, rIdx) => (
                            <div key={rIdx} className="flex justify-between gap-2 text-xs">
                              <span className="text-slate-700">
                                • {rb.point} <span className="text-slate-400">({rb.comment})</span>
                              </span>
                              <span className="font-semibold text-indigo-700 shrink-0">
                                {rb.earned}/{rb.max}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="border-t border-slate-200 pt-2.5">
                        <div className="text-xs font-bold text-emerald-700 mb-1">标准答案</div>
                        <RichContent content={q.answer || ''} className="text-xs" />
                        <ReferenceDiagram key={q.id} question={q} />
                      </div>

                      {(item.knowledgeReviewMarkdown || q.explanation) && (
                        <div className="border-t border-slate-200 pt-2.5">
                          <div className="text-xs font-bold text-slate-600 mb-1">解析与知识点回顾</div>
                          <RichContent content={q.explanation || item.knowledgeReviewMarkdown || ''} className="text-xs" />
                        </div>
                      )}

                      <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex-1 min-w-[260px]">
                          <QuestionVerifyBar
                            question={q}
                            isAdmin={isAdmin}
                            hasExternalTiku={hasExternalTiku}
                            onQuestionUpdated={(updated) => {
                              setActiveExam((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      items: prev.items.map((it) =>
                                        it.questionId === updated.id
                                          ? {
                                              ...it,
                                              question: {
                                                ...it.question,
                                                answer: updated.answer,
                                                explanation: updated.explanation,
                                                verifiedStatus: updated.verifiedStatus,
                                                verifyNote: updated.verifyNote,
                                              },
                                            }
                                          : it
                                      ),
                                    }
                                  : prev
                              );
                            }}
                          />
                        </div>
                        <button
                          onClick={() =>
                            setAiExamItem({
                              questionId: item.questionId,
                              label: `第 ${idx + 1} 题 · ${QUESTION_TYPE_META[q.type]?.label || q.type}`,
                              userAnswer: item.userAnswer || localAnswers[item.id] || '',
                              feedback: item.aiFeedbackMarkdown || '',
                            })
                          }
                          className="no-print inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-700"
                        >
                          <MessageSquareText className="h-3.5 w-3.5" /> 向AI提问
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Right Answer Sheet Navigator */}
          <div className="no-print lg:col-span-3">
            <div className="sticky top-24 rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
              <div className="text-xs font-bold text-slate-800">答题卡导航</div>
              <div className="grid grid-cols-5 gap-2">
                {activeExam.items.map((item, idx) => {
                  const answered = Boolean(photos[item.id] || localAnswers[item.id]?.trim());
                  const flagged = localFlags[item.id];
                  let cls = 'bg-slate-100 text-slate-600 hover:bg-slate-200';
                  if (isGraded) {
                    cls = item.isCorrect
                      ? 'bg-emerald-500 text-white'
                      : (item.earnedScore || 0) > 0
                        ? 'bg-amber-400 text-white'
                        : 'bg-rose-500 text-white';
                  } else if (flagged) {
                    cls = 'bg-amber-400 text-white';
                  } else if (answered) {
                    cls = 'bg-indigo-600 text-white';
                  }
                  return (
                    <a
                      key={item.id}
                      href={`#exam-q-${idx}`}
                      className={`flex h-9 items-center justify-center rounded-lg text-xs font-bold transition ${cls}`}
                    >
                      {idx + 1}
                    </a>
                  );
                })}
              </div>
              <div className="pt-2 border-t border-slate-100 text-[11px] text-slate-500 flex flex-wrap gap-2">
                {!isGraded ? (
                  <>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-indigo-600" /> 已答</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-amber-400" /> 存疑</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-slate-200" /> 未答</span>
                  </>
                ) : (
                  <>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-emerald-500" /> 满分/达标</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-amber-400" /> 部分得分</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-rose-500" /> 失分</span>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Post-exam Question AI Drawer (strictly disabled while formal mock exam is in_progress) */}
        {isGraded && (
          <QuestionAiDrawer
            open={Boolean(aiExamItem)}
            onClose={() => setAiExamItem(null)}
            questionId={aiExamItem?.questionId || null}
            questionLabel={aiExamItem?.label}
            answerRevealed={true}
            userAnswer={aiExamItem?.userAnswer}
            latestFeedback={aiExamItem?.feedback}
            examId={activeExam.id}
            pendingSelection={pendingSelection}
            onClearPendingSelection={() => setPendingSelection(null)}
          />
        )}
      </div>
    );
  }

  // === VIEW 2: Mock Exam Generator & History List ===
  const totalScore = course.examBlueprint.sections.reduce((s, x) => s + x.count * x.scorePerQuestion, 0);
  const totalCount = course.examBlueprint.sections.reduce((s, x) => s + x.count, 0);

  return (
    <div className="space-y-6">
      {/* Generator Card */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ClipboardList className="h-5 w-5 text-violet-600" />
              <h1 className="text-xl font-bold text-slate-900">全真期末模拟试卷中心</h1>
            </div>
            <p className="text-xs text-slate-500 mt-1">
              严格遵循你在「资料中心」设定的题型与分值蓝图，结合课本、重点与往年真题风格生成整套模拟卷。
            </p>
          </div>
          <button
            onClick={onGoMaterials}
            className="text-xs font-semibold text-indigo-600 hover:underline shrink-0"
          >
            调整试卷题型蓝图 →
          </button>
        </div>

        {/* Blueprint Preview Pills */}
        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
            <span className="text-xs font-bold text-slate-700">当前试卷蓝图结构</span>
            <span className="text-xs text-slate-500">
              共 <strong>{totalCount}</strong> 题 · 满分 <strong className="text-indigo-700">{totalScore}</strong> 分 · 限时{' '}
              <strong>{course.examBlueprint.durationMinutes}</strong> 分钟
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {course.examBlueprint.sections.map((sec, i) => {
              const pf = preflight?.sections[i];
              return (
                <span
                  key={i}
                  className={`rounded-lg border px-3 py-1.5 text-xs ${
                    pf && pf.gap > 0 ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  <strong>{sec.label}</strong> {sec.count}题 × {sec.scorePerQuestion}分
                  {pf && (
                    <span className="ml-1.5 text-[11px] opacity-80">
                      (考纲可用 {pf.availableInScope}{pf.gap > 0 ? ` · 缺${pf.gap}` : ' ✓'})
                    </span>
                  )}
                </span>
              );
            })}
          </div>
          {preflight && (
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] pt-2 border-t border-slate-200/70">
              <span className={preflight.canBuildCompleteFromBank ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                {preflight.canBuildCompleteFromBank
                  ? `✓ 本地考纲题库已满足完整 ${preflight.blueprintTotalScore} 分组卷要求（自动过滤超纲与重复题）`
                  : `⚠️ 纯本地题库尚缺 ${preflight.totalGap} 题，建议使用「智能混合组卷」由 AI 按考纲补齐缺口`}
              </span>
              <label className="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={preferUnpracticed}
                  onChange={(e) => setPreferUnpracticed(e.target.checked)}
                  className="rounded border-slate-300"
                />
                优先抽取未做过题目
              </label>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-4">
            <label className="block text-xs font-medium text-slate-600 mb-1">试卷名称（可选）</label>
            <input
              type="text"
              value={customTitle}
              onChange={(e) => setCustomTitle(e.target.value)}
              placeholder={`《${course.name}》期末全真模拟卷 A`}
              className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm"
            />
          </div>
          <div className="md:col-span-3">
            <label className="block text-xs font-medium text-slate-600 mb-1">组卷策略</label>
            <select
              value={sourceMode}
              onChange={(e) => setSourceMode(e.target.value as typeof sourceMode)}
              className="w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm bg-white"
            >
              <option value="hybrid">智能混合组卷（复用题库 + AI补齐）</option>
              <option value="ai_fresh">AI 全新命制原创模拟卷</option>
              <option value="bank_only">仅从本地已有题库抽题（免费）</option>
            </select>
          </div>
          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1">计时规则</label>
            <select
              value={timingMode}
              onChange={(e) => setTimingMode(e.target.value as 'timed' | 'untimed')}
              className="w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm bg-white"
            >
              <option value="timed">限时模考（持久倒计时）</option>
              <option value="untimed">自由练习（不限时）</option>
            </select>
          </div>
          <div className="md:col-span-3">
            <button
              onClick={handleGenerateMock}
              disabled={generating}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
            >
              {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {generating ? '正在生成整套试卷...' : '生成并开始模拟考'}
            </button>
          </div>
        </div>

        {generating && (
          <div className="rounded-xl bg-violet-50 border border-violet-200 px-4 py-3 text-xs text-violet-800">
            AI 正在按大题逐段命制整套试卷（含标准答案、采分点与公式排版），大卷通常需要 20~50 秒，请耐心等待...
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{error}</div>
        )}
      </div>

      {/* History List */}
      <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-100 px-6 py-4 flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900">历史模拟试卷 ({exams.length})</h2>
        </div>

        {exams.length === 0 ? (
          <div className="p-12 text-center text-sm text-slate-400">
            还没有生成过模拟卷，点击上方按钮立刻生成你的第一套全真期末模拟卷！
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {exams.map((ex) => (
              <div key={ex.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-4 hover:bg-slate-50/70">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-800">{ex.title}</span>
                    {ex.status === 'graded' ? (
                      <span className="rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-xs font-bold text-emerald-700">
                        {ex.earned_score} / {ex.total_score} 分
                      </span>
                    ) : (
                      <span className="rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 text-xs font-semibold text-amber-700">
                        作答中
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-xs text-slate-400">
                    共 {ex.question_count} 题 · 限时 {ex.duration_minutes} 分钟 · 创建于{' '}
                    {new Date(ex.started_at).toLocaleString('zh-CN')}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => openExam(ex.id)}
                    className="rounded-xl bg-indigo-50 border border-indigo-200 px-3.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                  >
                    {ex.status === 'graded' ? '查看阅卷报告' : '继续作答'}
                  </button>
                  <a
                    href={`/api/exams/${ex.id}/export?answers=${ex.status === 'graded' ? '1' : '0'}`}
                    download={`${ex.title}.md`}
                    className="rounded-xl border border-slate-200 p-2 text-slate-500 hover:bg-slate-100"
                    title="导出 Markdown 试卷"
                  >
                    <Download className="h-3.5 w-3.5" />
                  </a>
                  <button
                    onClick={() => handleDeleteExam(ex.id)}
                    className="rounded-xl p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
