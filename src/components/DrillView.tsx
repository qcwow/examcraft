import React, { useEffect, useRef, useState } from 'react';
import {
  Target,
  Sparkles,
  Loader2,
  CheckCircle2,
  XCircle,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Trash2,
  Eye,
  BookMarked,
  MessageSquareText,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
  Maximize2,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  ListChecks,
  NotebookPen,
  Search,
} from 'lucide-react';
import { api } from '../lib/api';
import {
  QUESTION_TYPE_META,
  type ChapterSummary,
  type Course,
  type GradeResult,
  type Question,
  type QuestionType,
} from '../types';
import { RichContent } from './RichContent';
import { AnswerPhoto, ReferenceDiagram } from './AnswerMedia';
import { QuestionVerifyBar } from './QuestionVerifyBar';
import { QuestionAiDrawer, SelectionAskPopover, type SelectionAskRequest } from './QuestionAiDrawer';
import { MaterialAnalysisInput, MaterialSubScoresView, parseMaterialAnswers } from './MaterialAnalysisSection';

interface DrillViewProps {
  course: Course;
  isAdmin?: boolean;
  initialChapterId?: string | null;
  initialKpId?: string | null;
  hasExternalTiku?: boolean;
  onRefreshCourse: () => void;
}

const ALL_TYPES: Array<{ value: QuestionType | 'all'; label: string }> = [
  { value: 'all', label: '全部题型' },
  { value: 'single_choice', label: '单选题' },
  { value: 'multiple_choice', label: '多选题' },
  { value: 'true_false', label: '判断题' },
  { value: 'fill_blank', label: '填空题' },
  { value: 'short_answer', label: '简答题' },
  { value: 'analysis', label: '分析题' },
  { value: 'material_analysis', label: '材料分析(多问)' },
  { value: 'modeling', label: 'UML建模' },
  { value: 'code_reading', label: '程序阅读' },
  { value: 'code_fill', label: '程序填空' },
  { value: 'calculation', label: '计算/推导' },
  { value: 'programming', label: '编程/算法' },
];

export const DrillView: React.FC<DrillViewProps> = ({ course, isAdmin = false, initialChapterId, initialKpId, hasExternalTiku, onRefreshCourse }) => {
  const [chapters, setChapters] = useState<ChapterSummary[]>([]);
  const [filterType, setFilterType] = useState<QuestionType | 'all'>('all');
  const [filterChapter, setFilterChapter] = useState<string>(initialChapterId || 'all');
  const [filterKpId, setFilterKpId] = useState<string>(initialKpId || 'all');
  const [includeOutOfScope, setIncludeOutOfScope] = useState(false);
  const [filterSource, setFilterSource] = useState<string>('all');
  const [searchKeyword, setSearchKeyword] = useState('');
  const [questions, setQuestions] = useState<Question[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [navPage, setNavPage] = useState(0);

  // Workbench UI preferences (persisted in localStorage)
  const [configOpen, setConfigOpen] = useState<boolean>(() => localStorage.getItem('ec_drill_cfg_open') !== '0');
  const [immersiveMode, setImmersiveMode] = useState(false);
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => localStorage.getItem('ec_drill_right_open') !== '0');
  const [rightTab, setRightTab] = useState<'nav' | 'ai' | 'notes'>('nav');
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('ec_drill_right_w') || 360);
    return Number.isFinite(saved) ? Math.max(280, Math.min(620, saved)) : 360;
  });
  const [pendingSelection, setPendingSelection] = useState<SelectionAskRequest | null>(null);
  const questionCardRef = useRef<HTMLDivElement | null>(null);
  const rightDragRef = useRef(false);

  useEffect(() => {
    localStorage.setItem('ec_drill_cfg_open', configOpen ? '1' : '0');
  }, [configOpen]);

  useEffect(() => {
    localStorage.setItem('ec_drill_right_open', rightPanelOpen ? '1' : '0');
  }, [rightPanelOpen]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!rightDragRef.current) return;
      const nextW = Math.max(280, Math.min(620, window.innerWidth - e.clientX - 28));
      setRightPanelWidth(nextW);
      localStorage.setItem('ec_drill_right_w', String(nextW));
    };
    const onUp = () => {
      rightDragRef.current = false;
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const openRightTab = (tab: 'nav' | 'ai' | 'notes') => {
    setRightPanelOpen(true);
    setRightTab(tab);
  };

  // Generator controls
  const [genType, setGenType] = useState<QuestionType>('single_choice');
  const [genCount, setGenCount] = useState(5);
  const [genDifficulty, setGenDifficulty] = useState<'mixed' | 'easy' | 'medium' | 'hard'>('mixed');
  const [focusKeyPointsOnly, setFocusKeyPointsOnly] = useState(true);
  const [customTopic, setCustomTopic] = useState('');
  const [generating, setGenerating] = useState(false);

  // Practice state per question ID
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [processingPhoto, setProcessingPhoto] = useState(false);
  const [results, setResults] = useState<Record<string, GradeResult>>({});
  const [manualScores, setManualScores] = useState<Record<string, number>>({});
  const [grading, setGrading] = useState(false);
  const [instantJudge, setInstantJudge] = useState(true);
  const [autoNextOnCorrect, setAutoNextOnCorrect] = useState(false);
  const [previewAnswer, setPreviewAnswer] = useState(false);
  const [creatingVariant, setCreatingVariant] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Per-user bookmarks & private notes for questions
  const [bookmarkMap, setBookmarkMap] = useState<Record<string, { isBookmarked: boolean; noteMarkdown: string }>>({});
  const [noteOpen, setNoteOpen] = useState(false);
  const [savingNote, setSavingNote] = useState(false);

  useEffect(() => {
    if (initialChapterId) setFilterChapter(initialChapterId);
  }, [initialChapterId]);

  useEffect(() => {
    setFilterKpId(initialKpId || 'all');
  }, [initialKpId, course.id]);

  useEffect(() => {
    api.get<ChapterSummary[]>(`/api/chapters/course/${course.id}`).then(setChapters).catch(() => {});
    api
      .get<Array<{ targetId: string; isBookmarked: boolean; noteMarkdown: string }>>(
        `/api/hub/bookmarks/course/${course.id}?targetType=question`
      )
      .then((list) => {
        const m: Record<string, { isBookmarked: boolean; noteMarkdown: string }> = {};
        for (const it of list) m[it.targetId] = { isBookmarked: it.isBookmarked, noteMarkdown: it.noteMarkdown };
        setBookmarkMap(m);
      })
      .catch(() => {});
  }, [course.id]);

  const loadQuestions = async () => {
    const qs = new URLSearchParams();
    if (filterType !== 'all') qs.set('type', filterType);
    if (filterChapter !== 'all') qs.set('chapterId', filterChapter);
    if (filterKpId !== 'all') qs.set('kpId', filterKpId);
    if (includeOutOfScope) qs.set('includeOutOfScope', '1');
    const list = await api.get<Question[]>(`/api/questions/course/${course.id}?${qs.toString()}`);
    setQuestions(list);
    setActiveIdx((prev) => (prev >= list.length ? 0 : prev));
  };

  useEffect(() => {
    loadQuestions().catch(() => {});
  }, [course.id, filterType, filterChapter, filterKpId, includeOutOfScope]);

  const filteredQuestions = React.useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase();
    return questions.filter((q) => {
      if (filterSource !== 'all' && q.source !== filterSource) return false;
      if (!kw) return true;
      return (
        q.stem.toLowerCase().includes(kw) ||
        q.knowledgePoints.some((k) => k.toLowerCase().includes(kw)) ||
        (q.tags || []).some((t) => t.toLowerCase().includes(kw))
      );
    });
  }, [questions, filterSource, searchKeyword]);

  useEffect(() => {
    setActiveIdx(0);
    setNavPage(0);
  }, [filterType, filterChapter, filterSource, searchKeyword]);

  useEffect(() => {
    setNavPage(Math.floor(activeIdx / 50));
  }, [activeIdx]);

  const currentQ = filteredQuestions[activeIdx] || null;
  const currentAns = currentQ ? answers[currentQ.id] || '' : '';
  const currentRes = currentQ ? results[currentQ.id] || null : null;

  const handleGenerate = async () => {
    setGenerating(true);
    setBanner(null);
    try {
      const res = await api.post<{ questions: Question[] }>(`/api/questions/course/${course.id}/generate`, {
        type: genType,
        count: genCount,
        difficulty: genDifficulty,
        chapterIds: filterChapter !== 'all' ? [filterChapter] : [],
        focusKeyPointsOnly,
        customTopic,
      });
      setFilterType(genType);
      setBanner({ type: 'ok', text: `AI 已生成 ${res.questions.length} 道【${QUESTION_TYPE_META[genType].label}】，立即开始刷题！` });
      await loadQuestions();
      setActiveIdx(0);
      onRefreshCourse();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setGenerating(false);
    }
  };

  const toggleMultiOption = (qId: string, letter: string) => {
    const cur = new Set((answers[qId] || '').split('').filter(Boolean));
    if (cur.has(letter)) cur.delete(letter);
    else cur.add(letter);
    const next = Array.from(cur).sort().join('');
    setAnswers((prev) => ({ ...prev, [qId]: next }));
  };

  const getDefaultMaxScore = (q: Question): number => {
    if (['single_choice', 'multiple_choice', 'true_false', 'fill_blank'].includes(q.type)) return 2;
    if (q.type === 'material_analysis' && q.subQuestions && q.subQuestions.length > 0) {
      return q.subQuestions.reduce((s, sq) => s + (sq.score || 15), 0);
    }
    return 10;
  };

  const gradeQuestion = async (q: Question, answerOverride?: string, options?: { reuseExistingItem?: boolean }) => {
    const ansToGrade = answerOverride !== undefined ? answerOverride : answers[q.id] || '';
    const existingRes = results[q.id];
    const maxScore = existingRes?.maxScore ?? getDefaultMaxScore(q);
    let subAnswers: Record<string, string> | undefined;
    if (q.type === 'material_analysis' && q.subQuestions && q.subQuestions.length > 0) {
      const parsed = parseMaterialAnswers(ansToGrade, q.subQuestions);
      if (!parsed.legacyText) subAnswers = parsed.map;
    }

    setGrading(true);
    setBanner(null);
    try {
      const res = await api.post<GradeResult>(`/api/questions/${q.id}/grade`, {
        userAnswer: ansToGrade,
        userImageData: photos[q.id],
        subAnswers,
        maxScore,
        examItemId: options?.reuseExistingItem ? existingRes?.examItemId : undefined,
      });
      const resolvedMax = res.maxScore ?? maxScore;
      setResults((prev) => ({ ...prev, [q.id]: { ...res, maxScore: resolvedMax } }));
      setManualScores((prev) => ({
        ...prev,
        [q.id]: Math.round(resolvedMax * 0.75 * 2) / 2,
      }));
      if (autoNextOnCorrect && res.isCorrect && ['single_choice', 'true_false'].includes(q.type)) {
        setTimeout(() => {
          setActiveIdx((i) => (i < filteredQuestions.length - 1 ? i + 1 : i));
        }, 450);
      }
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setGrading(false);
    }
  };

  const handleSubmitCurrent = async () => {
    if (!currentQ) return;
    await gradeQuestion(currentQ, undefined, { reuseExistingItem: Boolean(results[currentQ.id]?.examItemId) });
  };

  const handlePickInstantOption = (q: Question, value: string) => {
    setAnswers((p) => ({ ...p, [q.id]: value }));
    if (instantJudge && !grading) {
      void gradeQuestion(q, value);
    }
  };

  // Keyboard shortcuts for fast objective drilling (A/B/C/D or 1/2/3/4, Left/Right arrows)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (!currentQ) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setActiveIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setActiveIdx((i) => Math.min(filteredQuestions.length - 1, i + 1));
        return;
      }

      if (currentQ.type === 'single_choice') {
        const keyMap: Record<string, number> = { a: 0, b: 1, c: 2, d: 3, e: 4, f: 5, '1': 0, '2': 1, '3': 2, '4': 3 };
        const idx = keyMap[e.key.toLowerCase()];
        if (idx !== undefined && currentQ.options[idx]) {
          const opt = currentQ.options[idx];
          const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + idx);
          handlePickInstantOption(currentQ, letter);
        }
      } else if (currentQ.type === 'true_false') {
        const k = e.key.toLowerCase();
        if (k === '1' || k === 't') handlePickInstantOption(currentQ, '正确');
        else if (k === '2' || k === 'f') handlePickInstantOption(currentQ, '错误');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentQ, filteredQuestions.length, instantJudge, autoNextOnCorrect, grading]);

  const handleVariant = async () => {
    if (!currentQ) return;
    setCreatingVariant(true);
    setBanner(null);
    try {
      const variant = await api.post<Question>(`/api/questions/${currentQ.id}/variant`);
      setQuestions((prev) => {
        const copy = [...prev];
        copy.splice(activeIdx + 1, 0, variant);
        return copy;
      });
      setActiveIdx((i) => i + 1);
      setBanner({ type: 'ok', text: '已针对该知识点生成 1 道同类变式巩固题，趁热打铁再做一遍！' });
      onRefreshCourse();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setCreatingVariant(false);
    }
  };

  const handleDeleteQuestion = async (id: string) => {
    if (!confirm('确定从题库中删除这道题？')) return;
    await api.delete(`/api/questions/${id}`);
    await loadQuestions();
    onRefreshCourse();
  };

  const activeTypeLabel = ALL_TYPES.find((t) => t.value === filterType)?.label || '全部题型';

  return (
    <div className={immersiveMode ? 'fixed inset-0 z-40 overflow-y-auto bg-slate-50 p-4 sm:p-6 space-y-4' : 'space-y-4'}>
      {/* Immersive Mode Top Bar */}
      {immersiveMode ? (
        <div className="mx-auto max-w-[1440px] flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-indigo-200 bg-white px-4 py-2.5 shadow-sm">
          <div className="flex items-center gap-2.5 text-xs">
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 py-1 font-bold text-white">
              <Target className="h-3.5 w-3.5" /> 沉浸刷题模式
            </span>
            <span className="font-bold text-slate-800">{course.name}</span>
            <span className="text-slate-400">·</span>
            <span className="text-slate-600">
              第 <strong>{filteredQuestions.length > 0 ? activeIdx + 1 : 0}</strong> / {filteredQuestions.length} 题（{activeTypeLabel}）
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setRightPanelOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              {rightPanelOpen ? <PanelRightClose className="h-3.5 w-3.5" /> : <PanelRightOpen className="h-3.5 w-3.5" />}
              {rightPanelOpen ? '收起侧栏' : '展开侧栏'}
            </button>
            <button
              onClick={() => setImmersiveMode(false)}
              className="inline-flex items-center gap-1 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-slate-800"
            >
              <Minimize2 className="h-3.5 w-3.5" /> 退出沉浸模式
            </button>
          </div>
        </div>
      ) : (
        /* Collapsible Full Practice Workbench Header & Config Panel */
        <div className="rounded-2xl border border-slate-200 bg-white shadow-xs overflow-hidden">
          {/* Always-visible 1-line compact summary + search + mode bar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 border-b border-slate-100">
            <div className="flex flex-wrap items-center gap-2">
              <Target className="h-5 w-5 text-emerald-600 shrink-0" />
              <h1 className="text-base font-extrabold text-slate-900">专项题型刷题</h1>
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
                {activeTypeLabel} · {filteredQuestions.length} 题
              </span>
              {filterKpId !== 'all' && (
                <button
                  onClick={() => setFilterKpId('all')}
                  className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-semibold text-indigo-700"
                >
                  单考点筛选 · 清除 ✕
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchKeyword}
                  onChange={(e) => setSearchKeyword(e.target.value)}
                  placeholder="搜题干或知识点关键词..."
                  className="w-56 sm:w-64 rounded-xl border border-slate-200 bg-slate-50 pl-8 pr-3 py-1.5 text-xs focus:border-indigo-400 focus:bg-white focus:outline-none"
                />
              </div>

              <button
                onClick={() => setConfigOpen((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                  configOpen
                    ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                筛选与出题
                {configOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>

              <button
                onClick={() => setImmersiveMode(true)}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-200 transition"
                title="进入无干扰沉浸式刷题模式"
              >
                <Maximize2 className="h-3.5 w-3.5" /> 沉浸刷题
              </button>

              <button
                onClick={() => setRightPanelOpen((v) => !v)}
                className="hidden lg:inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
                title={rightPanelOpen ? '收起右侧导航/AI/笔记栏' : '展开右侧导航/AI/笔记栏'}
              >
                {rightPanelOpen ? <PanelRightClose className="h-3.5 w-3.5" /> : <PanelRightOpen className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {/* Expandable Full Filter, Preferences & AI Generator Controls (100% original features preserved) */}
          {configOpen && (
            <div className="p-4 space-y-3.5 bg-slate-50/40">
              {/* Row 1: Type Filter Pills + Source + Practice Preferences */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {ALL_TYPES.map((t) => (
                    <button
                      key={t.value}
                      onClick={() => setFilterType(t.value)}
                      className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                        filterType === t.value
                          ? 'bg-slate-900 text-white shadow-xs'
                          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={filterSource}
                      onChange={(e) => setFilterSource(e.target.value)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
                    >
                      <option value="all">全部题源 ({questions.length})</option>
                      <option value="extracted_past_exam">老师历年真题</option>
                      <option value="textbook_bank">书本配套题库</option>
                      <option value="generated">AI 生成新题</option>
                      <option value="variant">错题变式题</option>
                    </select>
                    <select
                      value={filterChapter}
                      onChange={(e) => setFilterChapter(e.target.value)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 max-w-[200px]"
                    >
                      <option value="all">全部章节范围</option>
                      {chapters.map((c, idx) => (
                        <option key={c.id} value={c.id}>
                          {idx + 1}. {c.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-wrap items-center gap-3.5 text-xs text-slate-600">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer" title="单选和判断题点击选项后立即出答案与解析">
                      <input
                        type="checkbox"
                        checked={instantJudge}
                        onChange={(e) => setInstantJudge(e.target.checked)}
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      点击即出答案
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer" title="单选/判断答对后 0.45 秒自动跳下一题">
                      <input
                        type="checkbox"
                        checked={autoNextOnCorrect}
                        onChange={(e) => setAutoNextOnCorrect(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-600"
                      />
                      答对自动下一题
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer" title="默认仅显示考纲范围内有效题目">
                      <input
                        type="checkbox"
                        checked={includeOutOfScope}
                        onChange={(e) => setIncludeOutOfScope(e.target.checked)}
                        className="rounded border-slate-300 text-amber-600"
                      />
                      含超纲题库
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={focusKeyPointsOnly}
                        onChange={(e) => setFocusKeyPointsOnly(e.target.checked)}
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      优先命中老师重点
                    </label>
                  </div>
                </div>
              </div>

              {/* Row 2: AI Targeted Question Generator */}
              <div className="grid grid-cols-2 md:grid-cols-12 gap-2 items-end pt-3 border-t border-slate-200/80">
                <div className="md:col-span-2">
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">AI 出题题型</label>
                  <select
                    value={genType}
                    onChange={(e) => setGenType(e.target.value as QuestionType)}
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium bg-white"
                  >
                    {ALL_TYPES.filter((t) => t.value !== 'all').map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-3">
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">题量 & 难度</label>
                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={12}
                      value={genCount}
                      onChange={(e) => setGenCount(Number(e.target.value) || 5)}
                      className="w-16 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-center font-semibold"
                    />
                    <select
                      value={genDifficulty}
                      onChange={(e) => setGenDifficulty(e.target.value as typeof genDifficulty)}
                      className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-xs bg-white"
                    >
                      <option value="mixed">混合难度</option>
                      <option value="easy">基础</option>
                      <option value="medium">中等</option>
                      <option value="hard">拔高</option>
                    </select>
                  </div>
                </div>

                <div className="col-span-2 md:col-span-5">
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">指定出题考点关键词（可选）</label>
                  <input
                    type="text"
                    value={customTopic}
                    onChange={(e) => setCustomTopic(e.target.value)}
                    placeholder={`输入《${course.name}》想专项巩固的考点关键词...`}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs focus:border-indigo-400 focus:outline-none"
                  />
                </div>

                <div className="col-span-2 md:col-span-2">
                  <button
                    onClick={handleGenerate}
                    disabled={generating}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                    AI 出一组题
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {banner && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* Main Practice Arena */}
      {filteredQuestions.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-14 text-center">
          <Target className="h-10 w-10 text-slate-300 mx-auto mb-3" />
          <div className="text-base font-bold text-slate-700">当前筛选条件下暂无题目</div>
          <p className="text-xs text-slate-400 mt-1">点击上方「AI 出一组题」立刻生成专项练习，或清空搜索词/切换其他题型查看已有题库。</p>
        </div>
      ) : (
        <div className={immersiveMode ? 'mx-auto max-w-[1440px] flex flex-col lg:flex-row gap-4 items-start' : 'flex flex-col lg:flex-row gap-4 items-start'}>
          {/* Active Question Card */}
          <div ref={questionCardRef} className="flex-1 min-w-0 w-full rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-5 shadow-xs">
            <SelectionAskPopover
              containerRef={questionCardRef}
              onAction={(quotedText, autoPrompt) => {
                openRightTab('ai');
                setPendingSelection({ quotedText, autoPrompt, seq: Date.now() });
              }}
            />
            {currentQ && (
              <>
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-slate-400">
                      第 {activeIdx + 1} / {filteredQuestions.length} 题
                    </span>
                    <span
                      className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${
                        QUESTION_TYPE_META[currentQ.type]?.color || 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      {QUESTION_TYPE_META[currentQ.type]?.label || currentQ.type}
                    </span>
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
                      难度：{currentQ.difficulty === 'easy' ? '基础' : currentQ.difficulty === 'hard' ? '拔高' : '中等'}
                    </span>
                    {currentQ.source === 'extracted_past_exam' && (
                      <span className="rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 text-xs text-amber-700">
                        往年真题
                      </span>
                    )}
                    {currentQ.source === 'textbook_bank' && (
                      <span className="rounded-md bg-sky-50 border border-sky-200 px-2 py-0.5 text-xs text-sky-700">
                        书本配套题库
                      </span>
                    )}
                    {currentQ.source === 'variant' && (
                      <span className="rounded-md bg-violet-50 border border-violet-200 px-2 py-0.5 text-xs text-violet-700">
                        同类变式题
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => openRightTab('ai')}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                        rightPanelOpen && rightTab === 'ai'
                          ? 'bg-indigo-600 text-white shadow-xs'
                          : 'bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100'
                      }`}
                      title="在右侧面板打开本题专属 AI 助教（支持多轮追问与划词提问）"
                    >
                      <MessageSquareText className="h-3.5 w-3.5" /> 向AI提问
                    </button>
                    <button
                      onClick={async () => {
                        const prev = bookmarkMap[currentQ.id] || { isBookmarked: false, noteMarkdown: '' };
                        const nextFav = !prev.isBookmarked;
                        setBookmarkMap((m) => ({ ...m, [currentQ.id]: { ...prev, isBookmarked: nextFav } }));
                        await api.put('/api/hub/bookmarks', {
                          courseId: course.id,
                          targetType: 'question',
                          targetId: currentQ.id,
                          isBookmarked: nextFav,
                        });
                      }}
                      className={`rounded-lg px-2 py-1 text-xs font-semibold ${
                        bookmarkMap[currentQ.id]?.isBookmarked
                          ? 'bg-amber-100 text-amber-800'
                          : 'border border-slate-200 text-slate-500 hover:bg-slate-50'
                      }`}
                      title="个人收藏（仅自己可见）"
                    >
                      {bookmarkMap[currentQ.id]?.isBookmarked ? '★ 已收藏' : '☆ 收藏'}
                    </button>
                    <button
                      onClick={() => openRightTab('notes')}
                      className={`rounded-lg px-2 py-1 text-xs font-semibold ${
                        bookmarkMap[currentQ.id]?.noteMarkdown
                          ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                          : 'border border-slate-200 text-slate-500 hover:bg-slate-50'
                      }`}
                      title="在右侧打开本题个人笔记（仅自己可见）"
                    >
                      ✎ 个人笔记
                    </button>
                    {isAdmin && (
                      <button
                        onClick={() => handleDeleteQuestion(currentQ.id)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        title="删除此题（仅管理员）"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>

                {noteOpen && (
                  <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-indigo-800">本题个人笔记（仅当前账号可见，跨设备同步）</span>
                      <button
                        disabled={savingNote}
                        onClick={async () => {
                          setSavingNote(true);
                          try {
                            const cur = bookmarkMap[currentQ.id] || { isBookmarked: false, noteMarkdown: '' };
                            await api.put('/api/hub/bookmarks', {
                              courseId: course.id,
                              targetType: 'question',
                              targetId: currentQ.id,
                              noteMarkdown: cur.noteMarkdown,
                            });
                            setBanner({ type: 'ok', text: '个人笔记已保存！' });
                          } finally {
                            setSavingNote(false);
                          }
                        }}
                        className="rounded-lg bg-indigo-600 px-2.5 py-1 font-bold text-white hover:bg-indigo-700"
                      >
                        {savingNote ? '保存中...' : '保存笔记'}
                      </button>
                    </div>
                    <textarea
                      rows={2}
                      value={bookmarkMap[currentQ.id]?.noteMarkdown || ''}
                      onChange={(e) => {
                        const prev = bookmarkMap[currentQ.id] || { isBookmarked: false, noteMarkdown: '' };
                        setBookmarkMap((m) => ({ ...m, [currentQ.id]: { ...prev, noteMarkdown: e.target.value } }));
                      }}
                      placeholder="写下你的解题心得、易错提醒..."
                      className="w-full rounded-lg border border-indigo-200 bg-white p-2 text-xs"
                    />
                  </div>
                )}

                {/* Stem */}
                <div className="text-base">
                  <RichContent content={currentQ.stem} />
                </div>

                {/* Answer Input Area */}
                <div className="space-y-2.5 pt-1">
                  {currentQ.type === 'single_choice' && (
                    <div className="space-y-2">
                      {currentQ.options.map((opt, i) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + i);
                        const selected = currentAns === letter;
                        const stdLetter = currentRes
                          ? (currentQ.answer || currentRes.standardAnswer || '').trim().toUpperCase().match(/[A-F]/)?.[0] || ''
                          : '';
                        const isRightOpt = Boolean(currentRes && stdLetter === letter);
                        const isWrongPicked = Boolean(currentRes && selected && !currentRes.isCorrect);

                        let cardCls = 'border-slate-200 hover:border-slate-300 hover:bg-slate-50';
                        let badgeCls = 'bg-slate-100 text-slate-600';
                        if (isRightOpt) {
                          cardCls = 'border-emerald-500 bg-emerald-50/80 ring-2 ring-emerald-100';
                          badgeCls = 'bg-emerald-600 text-white';
                        } else if (isWrongPicked) {
                          cardCls = 'border-rose-400 bg-rose-50/80 ring-2 ring-rose-100';
                          badgeCls = 'bg-rose-600 text-white';
                        } else if (selected) {
                          cardCls = 'border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-100';
                          badgeCls = 'bg-indigo-600 text-white';
                        }

                        return (
                          <button
                            key={i}
                            type="button"
                            onClick={() => handlePickInstantOption(currentQ, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3.5 text-left transition ${cardCls}`}
                          >
                            <span
                              className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${badgeCls}`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1 text-sm">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.type === 'multiple_choice' && (
                    <div className="space-y-2">
                      <div className="text-xs text-slate-500">可多选（当前已选：{currentAns || '无'}）</div>
                      {currentQ.options.map((opt, i) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + i);
                        const selected = currentAns.includes(letter);
                        return (
                          <button
                            key={i}
                            type="button"
                            onClick={() => toggleMultiOption(currentQ.id, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3.5 text-left transition ${
                              selected
                                ? 'border-violet-500 bg-violet-50/70 ring-2 ring-violet-100'
                                : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                            }`}
                          >
                            <span
                              className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-bold ${
                                selected ? 'bg-violet-600 text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1 text-sm">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.type === 'true_false' && (
                    <div className="grid grid-cols-2 gap-3">
                      {['正确', '错误'].map((val) => {
                        const selected = currentAns === val;
                        const rawStd = (currentQ.answer || currentRes?.standardAnswer || '').trim().toUpperCase();
                        const stdNorm = ['正确', '对', 'TRUE', 'T', 'YES', '√', '1'].includes(rawStd) ? '正确' : '错误';
                        const isRightOpt = Boolean(currentRes && stdNorm === val);
                        const isWrongPicked = Boolean(currentRes && selected && !currentRes.isCorrect);

                        let cls = 'border-slate-200 text-slate-700 hover:bg-slate-50';
                        if (isRightOpt) {
                          cls = 'border-emerald-500 bg-emerald-50 text-emerald-800 ring-2 ring-emerald-100';
                        } else if (isWrongPicked) {
                          cls = 'border-rose-400 bg-rose-50 text-rose-700 ring-2 ring-rose-100';
                        } else if (selected) {
                          cls = 'border-indigo-500 bg-indigo-50 text-indigo-700 ring-2 ring-indigo-100';
                        }

                        return (
                          <button
                            key={val}
                            type="button"
                            onClick={() => handlePickInstantOption(currentQ, val)}
                            className={`rounded-xl border py-3.5 text-sm font-semibold transition ${cls}`}
                          >
                            {val === '正确' ? '✓ 正确 (True)' : '✕ 错误 (False)'}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0 && (
                    <MaterialAnalysisInput
                      subQuestions={currentQ.subQuestions!}
                      rawValue={currentAns}
                      onChange={(nextJson) => setAnswers((p) => ({ ...p, [currentQ.id]: nextJson }))}
                    />
                  )}

                  {!['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type) &&
                    !(currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0) && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-500">
                          支持直接写推导步骤、LaTeX 公式（如 $O(n\log n)$）或代码块：
                        </span>
                        <button
                          type="button"
                          onClick={() => setPreviewAnswer((v) => !v)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline"
                        >
                          <Eye className="h-3.5 w-3.5" /> {previewAnswer ? '返回编辑' : '公式/代码预览'}
                        </button>
                      </div>
                      {previewAnswer ? (
                        <div className="min-h-[140px] rounded-xl border border-slate-200 bg-slate-50 p-4">
                          <RichContent content={currentAns || (photos[currentQ.id] ? '见答卷照片' : '（尚未作答）')} />
                        </div>
                      ) : (
                        <textarea
                          rows={currentQ.type === 'fill_blank' ? 2 : 6}
                          value={currentAns}
                          onChange={(e) => setAnswers((p) => ({ ...p, [currentQ.id]: e.target.value }))}
                          placeholder={
                            currentQ.type === 'fill_blank'
                              ? '请输入填空答案（多个空用分号隔开）...'
                              : '写下你的完整解答、公式推导或算法代码，提交后 AI 将按采分点逐项打分点评...'
                          }
                          className="w-full rounded-xl border border-slate-300 p-3.5 text-sm font-mono focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                        />
                      )}
                    </div>
                  )}
                </div>

                {!['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type) && (
                  <AnswerPhoto key={currentQ.id} value={photos[currentQ.id]} disabled={grading || processingPhoto}
                    onBusy={setProcessingPhoto}
                    onChange={data => setPhotos(prev => ({ ...prev, [currentQ.id]: data }))} />
                )}
                {/* Action Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
                      disabled={activeIdx === 0}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                    >
                      <ChevronLeft className="h-4 w-4" /> 上一题
                    </button>
                    <button
                      onClick={() => setActiveIdx((i) => Math.min(filteredQuestions.length - 1, i + 1))}
                      disabled={activeIdx >= filteredQuestions.length - 1}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                    >
                      下一题 <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleVariant}
                      disabled={creatingVariant}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-violet-200 bg-violet-50 px-3.5 py-2 text-xs font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50"
                    >
                      {creatingVariant ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                      出同类变式题
                    </button>

                    <button
                      onClick={handleSubmitCurrent}
                      disabled={grading || processingPhoto}
                      className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {grading && <Loader2 className="h-4 w-4 animate-spin" />}
                      提交并评分解析
                    </button>
                  </div>
                </div>

                {/* Grading & Knowledge Review Result */}
                {currentRes && (
                  <div
                    className={`rounded-2xl border p-5 space-y-4 ${
                      currentRes.gradingStatus === 'pending_grade'
                        ? 'border-amber-300 bg-amber-50/70'
                        : currentRes.isCorrect
                          ? 'border-emerald-200 bg-emerald-50/60'
                          : 'border-rose-200 bg-rose-50/60'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {currentRes.gradingStatus === 'pending_grade' ? (
                          <span className="font-bold text-sm text-amber-800">⏳ 待批改（AI阅卷暂未执行，未判 0 分，请人工自评或重试）</span>
                        ) : currentRes.isCorrect ? (
                          <>
                            <CheckCircle2 className="h-5 w-5 text-emerald-600" />
                            <span className="font-bold text-sm text-emerald-800">回答正确 / 达标</span>
                          </>
                        ) : (
                          <>
                            <XCircle className="h-5 w-5 text-rose-600" />
                            <span className="font-bold text-sm text-rose-800">存在失分（已自动收录至错题本）</span>
                          </>
                        )}
                      </div>
                      {currentRes.earnedScore !== null && (
                        <span className="rounded-lg bg-white px-3 py-1 text-sm font-bold text-slate-900 shadow-2xs">
                          得分：{currentRes.earnedScore} / {currentRes.maxScore ?? getDefaultMaxScore(currentQ)}
                        </span>
                      )}
                    </div>

                    {(() => {
                      const effectiveMax = currentRes.maxScore ?? getDefaultMaxScore(currentQ);
                      const draftScore = manualScores[currentQ.id] ?? Math.round(effectiveMax * 0.75 * 2) / 2;
                      return (
                        currentRes.gradingStatus === 'pending_grade' ||
                        !['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type)
                      ) ? (
                        <div className="rounded-xl bg-white border border-amber-200 p-3.5 flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-bold text-slate-700">
                            {currentRes.gradingStatus === 'pending_grade' ? '人工自评得分' : '手动修正自评'}（满分 {effectiveMax} 分）：
                          </span>
                          <input
                            type="number"
                            min={0}
                            max={effectiveMax}
                            step={0.5}
                            value={draftScore}
                            onChange={(e) => setManualScores((p) => ({ ...p, [currentQ.id]: Number(e.target.value) }))}
                            className="w-20 rounded-lg border border-slate-300 px-2 py-1 font-bold"
                          />
                          <span className="text-slate-400">/ {effectiveMax} 分</span>
                          <button
                            onClick={async () => {
                              try {
                                const res = await api.post<{ earnedScore: number; maxScore: number; isCorrect: boolean; aiFeedbackMarkdown: string }>(
                                  `/api/questions/${currentQ.id}/manual-grade`,
                                  { examItemId: currentRes.examItemId, earnedScore: draftScore, maxScore: effectiveMax }
                                );
                                setResults((p) => ({
                                  ...p,
                                  [currentQ.id]: {
                                    ...p[currentQ.id],
                                    gradingStatus: 'manual_graded',
                                    earnedScore: res.earnedScore,
                                    maxScore: res.maxScore,
                                    isCorrect: res.isCorrect,
                                    aiFeedbackMarkdown: res.aiFeedbackMarkdown,
                                  },
                                }));
                                onRefreshCourse();
                              } catch (err) {
                                setBanner({ type: 'err', text: (err as Error).message });
                              }
                            }}
                            className="rounded-lg bg-indigo-600 px-3 py-1 font-bold text-white hover:bg-indigo-700"
                          >
                            保存自评
                          </button>
                          {currentRes.gradingStatus === 'pending_grade' && (
                            <button
                              onClick={() => void gradeQuestion(currentQ, undefined, { reuseExistingItem: true })}
                              disabled={grading}
                              className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1 font-bold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                            >
                              重新 AI 批改
                            </button>
                          )}
                        </div>
                      ) : null;
                    })()}

                    {currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0 && (
                      <MaterialSubScoresView
                        subQuestions={currentQ.subQuestions!}
                        subScores={currentRes.subScores}
                        showReferenceAnswers={true}
                      />
                    )}

                    {currentRes.aiFeedbackMarkdown && (
                      <div className="rounded-xl bg-white p-4 border border-slate-200/80">
                        <div className="text-xs font-bold text-slate-500 mb-1.5">AI 评分点评</div>
                        <RichContent content={currentRes.aiFeedbackMarkdown} className="text-sm" />
                      </div>
                    )}

                    {currentRes.rubricBreakdown.length > 0 && (
                      <div className="rounded-xl bg-white p-4 border border-slate-200/80">
                        <div className="text-xs font-bold text-slate-500 mb-2">采分点拆解</div>
                        <div className="space-y-1.5">
                          {currentRes.rubricBreakdown.map((rb, idx) => (
                            <div key={idx} className="flex items-start justify-between gap-3 text-xs border-b border-slate-100 last:border-0 pb-1.5 last:pb-0">
                              <div>
                                <div className="font-medium text-slate-800">{rb.point}</div>
                                <div className="text-slate-500">{rb.comment}</div>
                              </div>
                              <span className="shrink-0 font-bold text-indigo-700">
                                {rb.earned} / {rb.max} 分
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="rounded-xl bg-white p-4 border border-slate-200/80 space-y-2">
                      <div className="text-xs font-bold text-emerald-700">标准答案</div>
                      <RichContent content={currentQ.answer || currentRes.standardAnswer} className="text-sm" />
                      <ReferenceDiagram key={currentQ.id} question={currentQ} />
                      {(currentQ.explanation || currentRes.explanation) && (
                        <>
                          <div className="text-xs font-bold text-slate-500 pt-2">详细解析</div>
                          <RichContent content={currentQ.explanation || currentRes.explanation} className="text-sm" />
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex-1 min-w-[260px]">
                        <QuestionVerifyBar
                          question={currentQ}
                          isAdmin={isAdmin}
                          hasExternalTiku={hasExternalTiku}
                          onQuestionUpdated={(updated) => {
                            setQuestions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
                            setResults((prev) =>
                              prev[updated.id]
                                ? {
                                    ...prev,
                                    [updated.id]: {
                                      ...prev[updated.id],
                                      standardAnswer: updated.answer || prev[updated.id].standardAnswer,
                                      explanation: updated.explanation || prev[updated.id].explanation,
                                    },
                                  }
                                : prev
                            );
                          }}
                        />
                      </div>
                      <button
                        onClick={() => openRightTab('ai')}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-700 shadow-xs"
                      >
                        <MessageSquareText className="h-3.5 w-3.5" /> 向AI提问 / 追问解析
                      </button>
                    </div>

                    <div className="rounded-xl bg-indigo-50/90 p-4 border border-indigo-200/70 space-y-1.5">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-800">
                        <BookMarked className="h-3.5 w-3.5" /> 知识点解析回顾
                      </div>
                      {currentRes.knowledgePoints.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pb-1">
                          {currentRes.knowledgePoints.map((kp) => (
                            <span key={kp} className="rounded bg-white px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                              #{kp}
                            </span>
                          ))}
                        </div>
                      )}
                      <RichContent content={currentRes.knowledgeReviewMarkdown} className="text-xs" />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Unified Resizable & Collapsible Right Workbench Panel: 题目导航 | AI助教 | 个人笔记 */}
          {rightPanelOpen && (
            <div
              style={{ width: `min(100%, ${rightPanelWidth}px)` }}
              className="relative shrink-0 w-full lg:w-auto rounded-2xl border border-slate-200 bg-white shadow-xs sticky top-4 flex flex-col overflow-hidden"
            >
              {/* Desktop Width Drag Handle */}
              <div
                onMouseDown={() => {
                  rightDragRef.current = true;
                  document.body.style.userSelect = 'none';
                }}
                title="左右拖动调整右侧面板宽度"
                className="hidden lg:flex absolute left-0 top-0 bottom-0 w-2 cursor-col-resize items-center justify-center group z-10"
              >
                <div className="h-12 w-1 rounded-full bg-slate-200 group-hover:bg-indigo-500 transition" />
              </div>

              {/* 3-Tab Header */}
              <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/80 px-2.5 py-2 gap-1">
                <div className="flex items-center gap-1 flex-1">
                  <button
                    onClick={() => setRightTab('nav')}
                    className={`flex-1 inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-bold transition ${
                      rightTab === 'nav' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <ListChecks className="h-3.5 w-3.5" /> 题目导航
                  </button>
                  <button
                    onClick={() => setRightTab('ai')}
                    className={`flex-1 inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-bold transition ${
                      rightTab === 'ai' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-500 hover:text-indigo-700'
                    }`}
                  >
                    <MessageSquareText className="h-3.5 w-3.5" /> AI助教
                  </button>
                  <button
                    onClick={() => setRightTab('notes')}
                    className={`flex-1 inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-bold transition ${
                      rightTab === 'notes' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <NotebookPen className="h-3.5 w-3.5" /> 笔记
                    {currentQ && bookmarkMap[currentQ.id]?.noteMarkdown && (
                      <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" />
                    )}
                  </button>
                </div>
                <button
                  onClick={() => setRightPanelOpen(false)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
                  title="收起右侧面板"
                >
                  <PanelRightClose className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Tab 1: 题目导航 */}
              {rightTab === 'nav' && (
                <div className="p-4 space-y-3">
                  <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                    <span>题库导航 ({filteredQuestions.length} 题)</span>
                    {filteredQuestions.length > 50 && (
                      <div className="flex items-center gap-1 font-normal">
                        <button
                          onClick={() => setNavPage((p) => Math.max(0, p - 1))}
                          disabled={navPage === 0}
                          className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                        >
                          ‹
                        </button>
                        <span className="text-[11px] text-slate-500">
                          {navPage + 1}/{Math.ceil(filteredQuestions.length / 50)}
                        </span>
                        <button
                          onClick={() => setNavPage((p) => Math.min(Math.ceil(filteredQuestions.length / 50) - 1, p + 1))}
                          disabled={(navPage + 1) * 50 >= filteredQuestions.length}
                          className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                        >
                          ›
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="grid grid-cols-5 gap-2 max-h-[52vh] overflow-y-auto pr-0.5">
                    {filteredQuestions.slice(navPage * 50, navPage * 50 + 50).map((q, localIdx) => {
                      const idx = navPage * 50 + localIdx;
                      const res = results[q.id];
                      const active = idx === activeIdx;
                      let cls = 'bg-slate-100 text-slate-600 hover:bg-slate-200';
                      if (res) {
                        cls = res.isCorrect
                          ? 'bg-emerald-500 text-white'
                          : 'bg-rose-500 text-white';
                      } else if (answers[q.id] || photos[q.id]) {
                        cls = 'bg-indigo-100 text-indigo-700';
                      }
                      return (
                        <button
                          key={q.id}
                          onClick={() => setActiveIdx(idx)}
                          className={`h-9 rounded-lg text-xs font-bold transition ${cls} ${
                            active ? 'ring-2 ring-slate-900 ring-offset-1' : ''
                          }`}
                        >
                          {idx + 1}
                        </button>
                      );
                    })}
                  </div>
                  <div className="pt-3 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-500">
                    <span>已评：{Object.keys(results).length}</span>
                    <span className="text-emerald-600 font-medium">
                      对：{Object.values(results).filter((r) => r.isCorrect).length}
                    </span>
                    <span className="text-rose-600 font-medium">
                      错：{Object.values(results).filter((r) => !r.isCorrect).length}
                    </span>
                  </div>
                </div>
              )}

              {/* Tab 2: Embedded Question AI Tutor */}
              {rightTab === 'ai' && currentQ && (
                <QuestionAiDrawer
                  open={true}
                  embedded={true}
                  onClose={() => setRightTab('nav')}
                  questionId={currentQ.id}
                  questionLabel={`第 ${activeIdx + 1} 题`}
                  answerRevealed={Boolean(results[currentQ.id] || previewAnswer)}
                  userAnswer={answers[currentQ.id] || ''}
                  latestFeedback={results[currentQ.id]?.aiFeedbackMarkdown || ''}
                  pendingSelection={pendingSelection}
                  onClearPendingSelection={() => setPendingSelection(null)}
                  onNoteAdded={(qId, noteMarkdown) => {
                    setBookmarkMap((m) => ({
                      ...m,
                      [qId]: { isBookmarked: m[qId]?.isBookmarked ?? true, noteMarkdown },
                    }));
                  }}
                />
              )}

              {/* Tab 3: Per-User Personal Notes & Bookmark */}
              {rightTab === 'notes' && currentQ && (
                <div className="p-4 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-800">第 {activeIdx + 1} 题个人笔记</span>
                    <button
                      onClick={async () => {
                        const prev = bookmarkMap[currentQ.id] || { isBookmarked: false, noteMarkdown: '' };
                        const nextFav = !prev.isBookmarked;
                        setBookmarkMap((m) => ({ ...m, [currentQ.id]: { ...prev, isBookmarked: nextFav } }));
                        await api.put('/api/hub/bookmarks', {
                          courseId: course.id,
                          targetType: 'question',
                          targetId: currentQ.id,
                          isBookmarked: nextFav,
                        });
                      }}
                      className={`rounded-lg px-2 py-1 font-semibold ${
                        bookmarkMap[currentQ.id]?.isBookmarked
                          ? 'bg-amber-100 text-amber-800'
                          : 'border border-slate-200 text-slate-500 hover:bg-slate-50'
                      }`}
                    >
                      {bookmarkMap[currentQ.id]?.isBookmarked ? '★ 已收藏本题' : '☆ 收藏本题'}
                    </button>
                  </div>

                  <p className="text-[11px] text-slate-400">
                    仅当前登录账号可见，跨设备自动同步；在「AI助教」中点击「加入笔记」也会自动汇入此处。
                  </p>

                  <textarea
                    rows={10}
                    value={bookmarkMap[currentQ.id]?.noteMarkdown || ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      setBookmarkMap((m) => ({
                        ...m,
                        [currentQ.id]: { isBookmarked: m[currentQ.id]?.isBookmarked || false, noteMarkdown: val },
                      }));
                    }}
                    placeholder="记录解题套路、易错坑、公式推导或 AI 助教要点..."
                    className="w-full rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs text-slate-800 leading-relaxed focus:border-indigo-400 focus:bg-white focus:outline-none"
                  />

                  <button
                    disabled={savingNote}
                    onClick={async () => {
                      setSavingNote(true);
                      try {
                        const cur = bookmarkMap[currentQ.id] || { isBookmarked: false, noteMarkdown: '' };
                        await api.put('/api/hub/bookmarks', {
                          courseId: course.id,
                          targetType: 'question',
                          targetId: currentQ.id,
                          isBookmarked: cur.isBookmarked,
                          noteMarkdown: cur.noteMarkdown,
                        });
                        setBanner({ type: 'ok', text: '个人笔记已保存到当前账号！' });
                      } finally {
                        setSavingNote(false);
                      }
                    }}
                    className="w-full rounded-xl bg-indigo-600 py-2 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {savingNote ? '保存中...' : '保存个人笔记'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
