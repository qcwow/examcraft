import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Camera,
  CheckCircle2,
  ClipboardPaste,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  History,
  Image as ImageIcon,
  Loader2,
  PenLine,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../../../shared/api/client';
import { getUserStorageItem, setUserStorageItem } from '../../../shared/storage/userStorage';
import { patchUrlRouteParams, readUrlRouteParams } from '../../../shared/utils/urlRouteState';
import {
  QUESTION_TYPE_META,
  type AuthUser,
  type Course,
  type ImportContributionSummary,
  type ImportCostEstimate,
  type ImportEntryMode,
  type ImportExcelColumnMapping,
  type ImportPublishMode,
  type ImportSourceType,
  type MaterialItem,
  type QuestionDifficulty,
  type QuestionImportConfig,
  type QuestionImportJob,
  type QuestionType,
} from '../../../shared/types';
import { questionImportApi } from '../api';
import { ImportReviewWorkbench } from './ImportReviewWorkbench';

interface QuestionImportCenterViewProps {
  currentUser: AuthUser;
  courses: Course[];
  activeCourseId: string | null;
  initialMaterialId?: string | null;
  onQuestionsPublished?: () => void;
  onOpenPublishedPaperAction?: (action: 'view' | 'exam' | 'drill' | 'skim', courseId: string, templateId: string) => void;
}

const SOURCE_OPTIONS: Array<{ value: ImportSourceType; label: string }> = [
  { value: 'past_exam', label: '历年真题试卷' },
  { value: 'mock_paper', label: '模拟试卷 / 样卷' },
  { value: 'homework', label: '课后作业 / 实验题' },
  { value: 'textbook_exercise', label: '教材习题' },
  { value: 'teacher_handout', label: '老师讲义 / 重点例题' },
  { value: 'student_notes', label: '个人整理高频题' },
  { value: 'other', label: '其他资料' },
];

export const QuestionImportCenterView: React.FC<QuestionImportCenterViewProps> = ({
  currentUser,
  courses,
  activeCourseId,
  initialMaterialId,
  onQuestionsPublished,
  onOpenPublishedPaperAction,
}) => {
  const isAdmin = currentUser.role === 'admin';

  // Hydrate subTab & activeJobId synchronously from URL params -> per-user storage so F5 preserves workbench!
  const readInitialImportLocation = () => {
    if (initialMaterialId) return { subTab: 'import' as const, jobId: null as string | null };
    const url = readUrlRouteParams();
    const savedRaw = getUserStorageItem(currentUser.id, 'qimport_location');
    let saved: { subTab?: string; jobId?: string | null } = {};
    try {
      if (savedRaw) saved = JSON.parse(savedRaw) as { subTab?: string; jobId?: string | null };
    } catch {
      // ignore
    }
    const jobId = url.jobId || saved.jobId || null;
    const rawSub = url.importSubTab || (url.jobId ? 'workbench' : saved.subTab) || 'import';
    const validSub =
      rawSub === 'workbench' && jobId
        ? 'workbench'
        : rawSub === 'contributions'
          ? 'contributions'
          : rawSub === 'admin' && isAdmin
            ? 'admin'
            : 'import';
    return { subTab: validSub as 'import' | 'workbench' | 'contributions' | 'admin', jobId };
  };

  const initialLoc = readInitialImportLocation();
  const [subTab, setSubTab] = useState<'import' | 'workbench' | 'contributions' | 'admin'>(initialLoc.subTab);
  const [activeJobId, setActiveJobId] = useState<string | null>(initialLoc.jobId);

  useEffect(() => {
    setUserStorageItem(currentUser.id, 'qimport_location', JSON.stringify({ subTab, jobId: activeJobId }));
    patchUrlRouteParams({
      tab: 'question_import',
      importSubTab: subTab,
      jobId: subTab === 'workbench' ? activeJobId : null,
      ...(subTab !== 'workbench' ? { itemId: null, filter: null, fileIdx: null, pageIdx: null } : {}),
    });
  }, [currentUser.id, subTab, activeJobId]);

  // Course & metadata selection
  const [courseId, setCourseId] = useState<string>(activeCourseId || courses[0]?.id || '');
  const [entryMode, setEntryMode] = useState<ImportEntryMode>(initialMaterialId ? 'material' : 'file');
  const [sourceType, setSourceType] = useState<ImportSourceType>('past_exam');
  const [examYear, setExamYear] = useState('');
  const [semester, setSemester] = useState('');
  const [paperName, setPaperName] = useState('');
  const [paperVariant, setPaperVariant] = useState<'' | 'A' | 'B'>('');
  const [hasAnswer, setHasAnswer] = useState(true);
  const [hasSeparateAnswerFile, setHasSeparateAnswerFile] = useState(false);
  const [aiCompleteExplanation, setAiCompleteExplanation] = useState(true);
  const [enableDualVerify, setEnableDualVerify] = useState(false);
  const [pageRange, setPageRange] = useState('');
  // Default to `bank_and_paper` for past_exam papers so published past exams immediately join the Past Paper Library!
  const [publishMode, setPublishMode] = useState<ImportPublishMode>('bank_and_paper');
  const [buildingTemplateJobId, setBuildingTemplateJobId] = useState<string | null>(null);

  // Entry payloads
  const [paperFiles, setPaperFiles] = useState<File[]>([]);
  const [answerFiles, setAnswerFiles] = useState<File[]>([]);
  const [pastedImages, setPastedImages] = useState<Array<{ name: string; dataUrl: string }>>([]);
  const [rawPastedText, setRawPastedText] = useState('');
  const [rawAnswerText, setRawAnswerText] = useState('');
  const [courseMaterials, setCourseMaterials] = useState<MaterialItem[]>([]);
  const [sourceMaterialId, setSourceMaterialId] = useState<string>(initialMaterialId || '');

  // Manual single-question entry
  const [manualType, setManualType] = useState<QuestionType>('single_choice');
  const [manualDifficulty, setManualDifficulty] = useState<QuestionDifficulty>('medium');
  const [manualStem, setManualStem] = useState('');
  const [manualOptionsText, setManualOptionsText] = useState('A. \nB. \nC. \nD. ');
  const [manualAnswer, setManualAnswer] = useState('');
  const [manualExplanation, setManualExplanation] = useState('');
  const [manualScore, setManualScore] = useState('');

  // Tabular column mapping & cost estimate
  const [costEst, setCostEst] = useState<ImportCostEstimate | null>(null);
  const [tabularPreview, setTabularPreview] = useState<{
    headers: string[];
    sampleRows: Array<Record<string, string>>;
    suggestedMapping: ImportExcelColumnMapping;
  } | null>(null);
  const [excelMapping, setExcelMapping] = useState<ImportExcelColumnMapping>({});

  // Contributions & Admin queue
  const [contributions, setContributions] = useState<ImportContributionSummary | null>(null);
  const [adminQueue, setAdminQueue] = useState<QuestionImportJob[]>([]);
  const [adminFilterStatus, setAdminFilterStatus] = useState('all');
  const [config, setConfig] = useState<QuestionImportConfig | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const answerInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (activeCourseId && courses.some((c) => c.id === activeCourseId)) {
      setCourseId(activeCourseId);
    } else if (!courseId && courses[0]?.id) {
      setCourseId(courses[0].id);
    }
  }, [activeCourseId, courses]);

  useEffect(() => {
    if (!courseId) return;
    api
      .get<MaterialItem[]>(`/api/materials/course/${courseId}`)
      .then((list) => setCourseMaterials(list || []))
      .catch(() => setCourseMaterials([]));
  }, [courseId]);

  const loadContributions = async () => {
    try {
      const res = await questionImportApi.getMyContributions();
      setContributions(res);
    } catch {
      // ignore
    }
  };

  const loadAdminData = async () => {
    if (!isAdmin) return;
    try {
      const [qRes, cfgRes] = await Promise.all([
        questionImportApi.getAdminQueue(adminFilterStatus, 'all'),
        questionImportApi.getConfig(),
      ]);
      setAdminQueue(qRes.jobs || []);
      setConfig(cfgRes);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadContributions();
    if (isAdmin) void loadAdminData();
  }, [isAdmin, adminFilterStatus]);

  useEffect(() => {
    if (subTab === 'contributions') void loadContributions();
    if (subTab === 'admin' && isAdmin) void loadAdminData();
  }, [subTab, isAdmin]);

  // Global Ctrl+V / Command+V screenshot paste support!
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (subTab !== 'import') return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (!blob) continue;
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === 'string') {
              setEntryMode('image');
              setPastedImages((prev) => [
                ...prev,
                { name: `剪贴板截图_${prev.length + 1}.png`, dataUrl: reader.result as string },
              ]);
              setBanner({ type: 'ok', text: '已从剪贴板粘贴截图，可继续粘贴多张或点击「开始智能解析」。' });
            }
          };
          reader.readAsDataURL(blob);
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [subTab]);

  // Live pre-run cost estimate
  useEffect(() => {
    const estPages =
      entryMode === 'image'
        ? Math.max(1, paperFiles.length + pastedImages.length)
        : entryMode === 'file'
          ? Math.max(1, paperFiles.length * 4)
          : 1;
    const estQ = entryMode === 'manual' ? 1 : Math.max(3, estPages * 5);
    const scanned = entryMode === 'image' ? estPages : 0;
    questionImportApi
      .estimateCost({
        estimatedPages: estPages,
        estimatedQuestions: estQ,
        scannedPages: scanned,
        aiCompleteExplanation,
        enableDualVerify,
      })
      .then(setCostEst)
      .catch(() => {});
  }, [entryMode, paperFiles.length, pastedImages.length, aiCompleteExplanation, enableDualVerify]);

  const moveItemInList = <T,>(arr: T[], idx: number, dir: -1 | 1): T[] => {
    const next = [...arr];
    const swap = idx + dir;
    if (swap < 0 || swap >= next.length) return next;
    [next[idx], next[swap]] = [next[swap], next[idx]];
    return next;
  };

  const handleStartImport = async () => {
    if (!courseId) {
      setBanner({ type: 'err', text: '请先选择目标课程（不同学校课程独立管理）。' });
      return;
    }
    if (entryMode === 'file' && paperFiles.length === 0) {
      setBanner({ type: 'err', text: '请先拖拽或选择至少一个试卷/习题文件。' });
      return;
    }
    if (entryMode === 'image' && paperFiles.length === 0 && pastedImages.length === 0) {
      setBanner({ type: 'err', text: '请上传图片、拍照或使用 Ctrl+V / Cmd+V 粘贴题目截图。' });
      return;
    }
    if (entryMode === 'text' && rawPastedText.trim().length < 6) {
      setBanner({ type: 'err', text: '请粘贴至少一道完整的题目文本。' });
      return;
    }
    if (entryMode === 'manual' && manualStem.trim().length < 4) {
      setBanner({ type: 'err', text: '请填写完整的题干内容。' });
      return;
    }
    if (entryMode === 'material' && !sourceMaterialId) {
      setBanner({ type: 'err', text: '请选择课程中已上传的资料文件。' });
      return;
    }

    setSubmitting(true);
    setBanner(null);
    try {
      let res;
      if (paperFiles.length > 0 || answerFiles.length > 0) {
        const fd = new FormData();
        fd.append('courseId', courseId);
        fd.append('entryMode', entryMode);
        fd.append('sourceType', sourceType);
        fd.append('examYear', examYear);
        fd.append('semester', semester);
        fd.append('paperName', paperName);
        fd.append('paperVariant', paperVariant);
        fd.append('hasAnswer', String(hasAnswer));
        fd.append('hasSeparateAnswerFile', String(hasSeparateAnswerFile || answerFiles.length > 0));
        fd.append('aiCompleteExplanation', String(aiCompleteExplanation));
        fd.append('enableDualVerify', String(enableDualVerify));
        fd.append('pageRange', pageRange);
        fd.append('publishMode', publishMode);
        fd.append('rawAnswerText', rawAnswerText);
        if (pastedImages.length > 0) fd.append('pastedImages', JSON.stringify(pastedImages));
        paperFiles.forEach((f) => fd.append('paperFiles', f));
        answerFiles.forEach((f) => fd.append('answerFiles', f));
        res = await questionImportApi.createJob(fd);
      } else {
        res = await questionImportApi.createJob({
          courseId,
          entryMode,
          sourceType,
          examYear,
          semester,
          paperName,
          paperVariant,
          hasAnswer,
          hasSeparateAnswerFile,
          aiCompleteExplanation,
          enableDualVerify,
          pageRange,
          publishMode,
          rawPastedText,
          rawAnswerText,
          sourceMaterialId,
          pastedImages,
          manualQuestion:
            entryMode === 'manual'
              ? {
                  type: manualType,
                  stem: manualStem,
                  options: manualOptionsText.split('\n').map((s) => s.trim()).filter((s) => s.length > 2),
                  answer: manualAnswer,
                  explanation: manualExplanation,
                  difficulty: manualDifficulty,
                  paperScore: manualScore ? Number(manualScore) : null,
                }
              : undefined,
        });
      }

      if (res.tabularPreview) {
        setTabularPreview(res.tabularPreview);
        setExcelMapping(res.tabularPreview.suggestedMapping);
      }
      if (res.duplicateFileWarnings.length > 0) {
        setBanner({ type: 'err', text: res.duplicateFileWarnings.join('；') });
      } else {
        setBanner({ type: 'ok', text: '导入批次已创建并开始解析，正在进入左右分栏审核工作台！' });
      }
      setActiveJobId(res.job.id);
      setSubTab('workbench');
      void loadContributions();
      if (isAdmin) void loadAdminData();
    } catch (err) {
      setBanner({ type: 'err', text: `录题提交失败：${(err as Error).message}` });
    } finally {
      setSubmitting(false);
    }
  };

  const selectedCourse = courses.find((c) => c.id === courseId) || null;
  const pendingAdminCount = adminQueue.filter((j) => j.status === 'submitted').length;

  return (
    <div data-testid="question-import-center" className="space-y-4">
      {/* Header + Sub-Navigation */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
              <FilePlus2 className="h-5 w-5 text-indigo-600" />
              智能录题中心 · 公共题库共建
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              支持 PDF、Word、PPT、Excel/CSV、截图/拍照与整套历年试卷完整提取（无 15 题上限），经查重、考点关联与审核后统一进入所属课程公共题库
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-800">
            {[
              { id: 'import' as const, label: '快速录题 / 批量导入', icon: Upload },
              { id: 'workbench' as const, label: '审核工作台', icon: FileText },
              { id: 'contributions' as const, label: `我的贡献 (${contributions?.totalJobs ?? 0})`, icon: History },
              ...(isAdmin
                ? [{ id: 'admin' as const, label: `管理员审核${pendingAdminCount > 0 ? ` (${pendingAdminCount})` : ''}`, icon: ShieldCheck }]
                : []),
            ].map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`import-tab-${t.id}`}
                  onClick={() => setSubTab(t.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                    subTab === t.id ? 'bg-slate-900 text-white dark:bg-indigo-600' : 'text-slate-600 hover:bg-white dark:text-slate-300'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" /> {t.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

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

      {/* TAB 1: IMPORT WIZARD & QUICK ENTRY */}
      {subTab === 'import' && (
        <div className="space-y-4">
          {/* 3 Instant Quick-Entry Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <button
              type="button"
              onClick={() => setEntryMode('text')}
              className={`rounded-2xl border p-3.5 text-left transition ${
                entryMode === 'text' ? 'border-indigo-400 bg-indigo-50/70' : 'border-slate-200 bg-white hover:border-indigo-200'
              }`}
            >
              <div className="flex items-center gap-2 font-extrabold text-sm text-slate-900">
                <ClipboardPaste className="h-4 w-4 text-indigo-600" /> 粘贴一道题 / 整卷文本
              </div>
              <p className="text-[11px] text-slate-500 mt-1">直接粘贴题目文本、Markdown 或 LaTeX，秒级本地切分入工作台</p>
            </button>

            <button
              type="button"
              onClick={() => setEntryMode('image')}
              className={`rounded-2xl border p-3.5 text-left transition ${
                entryMode === 'image' ? 'border-indigo-400 bg-indigo-50/70' : 'border-slate-200 bg-white hover:border-indigo-200'
              }`}
            >
              <div className="flex items-center gap-2 font-extrabold text-sm text-slate-900">
                <Camera className="h-4 w-4 text-emerald-600" /> 上传 / Ctrl+V 粘贴截图 / 拍照
              </div>
              <p className="text-[11px] text-slate-500 mt-1">支持随时 Ctrl+V / Cmd+V 粘贴截图、手机拍照及多图拖拽排序</p>
            </button>

            <button
              type="button"
              onClick={() => {
                setEntryMode('file');
                setPublishMode('bank_and_paper');
              }}
              className={`rounded-2xl border p-3.5 text-left transition ${
                entryMode === 'file' ? 'border-indigo-400 bg-indigo-50/70' : 'border-slate-200 bg-white hover:border-indigo-200'
              }`}
            >
              <div className="flex items-center gap-2 font-extrabold text-sm text-slate-900">
                <Upload className="h-4 w-4 text-violet-600" /> 批量导入整套试卷 / 压缩包
              </div>
              <p className="text-[11px] text-slate-500 mt-1">支持 PDF / DOCX / PPTX / XLSX / CSV / JSON / ZIP，可配套上传独立答案</p>
            </button>
          </div>

          {/* Step 1: Course, School Version & Paper Metadata */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3 dark:border-slate-800 dark:bg-slate-900">
            <div className="text-xs font-extrabold text-slate-800 dark:text-slate-100">
              第一步：选择归属课程与试卷信息（不同学校课程严格隔离）
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="lg:col-span-2">
                <label className="block text-[11px] font-bold text-slate-500 mb-1">所属课程及学校版本 *</label>
                <select
                  data-testid="import-course-select"
                  value={courseId}
                  onChange={(e) => setCourseId(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-semibold text-slate-800"
                >
                  {courses.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {c.school ? ` · ${c.school}` : ''}
                      {c.semester ? ` (${c.semester})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-500 mb-1">题目来源</label>
                <select
                  value={sourceType}
                  onChange={(e) => {
                    const nextType = e.target.value as ImportSourceType;
                    setSourceType(nextType);
                    if (nextType === 'past_exam') setPublishMode('bank_and_paper');
                  }}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2"
                >
                  {SOURCE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-500 mb-1">考试年份 / A·B卷</label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={examYear}
                    onChange={(e) => setExamYear(e.target.value)}
                    placeholder="如 2025"
                    className="flex-1 rounded-xl border border-slate-300 px-2.5 py-2"
                  />
                  <select
                    value={paperVariant}
                    onChange={(e) => setPaperVariant(e.target.value as '' | 'A' | 'B')}
                    className="w-20 rounded-xl border border-slate-300 bg-white px-2 py-2"
                  >
                    <option value="">不限</option>
                    <option value="A">A卷</option>
                    <option value="B">B卷</option>
                  </select>
                </div>
              </div>
              <div className="lg:col-span-2">
                <label className="block text-[11px] font-bold text-slate-500 mb-1">试卷 / 习题集名称</label>
                <input
                  type="text"
                  data-testid="import-paper-name"
                  value={paperName}
                  onChange={(e) => setPaperName(e.target.value)}
                  placeholder="如：2025年秋季《网络及其计算》期末考试 A 卷"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-500 mb-1">学期 / 提取页码（选填）</label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={semester}
                    onChange={(e) => setSemester(e.target.value)}
                    placeholder="2025秋"
                    className="w-1/2 rounded-xl border border-slate-300 px-2.5 py-2"
                  />
                  <input
                    type="text"
                    value={pageRange}
                    onChange={(e) => setPageRange(e.target.value)}
                    placeholder="页码如 1-8"
                    className="w-1/2 rounded-xl border border-slate-300 px-2.5 py-2"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-500 mb-1">审核发布目标</label>
                <select
                  value={publishMode}
                  onChange={(e) => setPublishMode(e.target.value as ImportPublishMode)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2"
                >
                  <option value="bank_and_paper">同时加入公共题库和历年试卷库（真题推荐）</option>
                  <option value="bank_only">仅加入课程公共题库</option>
                  <option value="paper_only">仅建立历年试卷模板并关联题库</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-slate-600">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={hasAnswer} onChange={(e) => setHasAnswer(e.target.checked)} /> 原资料包含答案
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={hasSeparateAnswerFile} onChange={(e) => setHasSeparateAnswerFile(e.target.checked)} /> 上传独立答案文件/文本
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={aiCompleteExplanation} onChange={(e) => setAiCompleteExplanation(e.target.checked)} /> 缺少解析时允许 AI 补全
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={enableDualVerify} onChange={(e) => setEnableDualVerify(e.target.checked)} /> 开启双模型交叉复核
              </label>
            </div>
          </div>

          {/* Step 2: 5 Entry Modes */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 pb-3">
              {(
                [
                  { id: 'file', label: '1. 上传文件', icon: Upload },
                  { id: 'image', label: '2. 上传图片 / 截图', icon: ImageIcon },
                  { id: 'text', label: '3. 粘贴题目文本', icon: ClipboardPaste },
                  { id: 'manual', label: '4. 手动录入题目', icon: PenLine },
                  { id: 'material', label: '5. 从已有课程资料提取', icon: BookOpen },
                ] as const
              ).map((m) => {
                const Icon = m.icon;
                return (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`import-mode-${m.id}`}
                    onClick={() => setEntryMode(m.id)}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold transition ${
                      entryMode === m.id ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" /> {m.label}
                  </button>
                );
              })}
            </div>

            {/* Mode 1: Multi-format File Upload */}
            {entryMode === 'file' && (
              <div className="space-y-3">
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const dropped = Array.from(e.dataTransfer.files || []);
                    if (dropped.length > 0) setPaperFiles((prev) => [...prev, ...dropped]);
                  }}
                  onClick={() => fileInputRef.current?.click()}
                  className="cursor-pointer rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50/70 p-8 text-center hover:border-indigo-400 hover:bg-indigo-50/30 transition"
                >
                  <Upload className="mx-auto h-8 w-8 text-indigo-500 mb-2" />
                  <div className="text-sm font-bold text-slate-800">拖拽试卷文件到此处，或点击批量选择</div>
                  <p className="text-xs text-slate-500 mt-1">
                    支持 PDF（文字/扫描/混合）、DOCX/DOC、PPTX/PPT、XLSX/XLS/CSV、TXT/MD/LaTeX、HTML/RTF、JSON 与 ZIP 试卷包
                  </p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    data-testid="import-file-input"
                    accept=".pdf,.docx,.doc,.pptx,.ppt,.txt,.md,.markdown,.tex,.xlsx,.xls,.csv,.html,.htm,.rtf,.json,.zip,.png,.jpg,.jpeg,.webp"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []);
                      if (picked.length > 0) setPaperFiles((prev) => [...prev, ...picked]);
                    }}
                    className="hidden"
                  />
                </div>

                {paperFiles.length > 0 && (
                  <div className="space-y-1.5">
                    {paperFiles.map((f, idx) => (
                      <div key={`${f.name}-${idx}`} className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                        <span className="font-semibold text-slate-800 truncate">
                          {idx + 1}. {f.name} ({(f.size / 1024).toFixed(1)} KB)
                        </span>
                        <div className="flex items-center gap-1">
                          <button type="button" onClick={() => setPaperFiles((p) => moveItemInList(p, idx, -1))} className="p-1 text-slate-500 hover:text-slate-800"><ArrowUp className="h-3.5 w-3.5" /></button>
                          <button type="button" onClick={() => setPaperFiles((p) => moveItemInList(p, idx, 1))} className="p-1 text-slate-500 hover:text-slate-800"><ArrowDown className="h-3.5 w-3.5" /></button>
                          <button type="button" onClick={() => setPaperFiles((p) => p.filter((_, i) => i !== idx))} className="p-1 text-rose-500 hover:text-rose-700"><Trash2 className="h-3.5 w-3.5" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Mode 2: Image / Screenshot / Mobile Camera */}
            {entryMode === 'image' && (
              <div className="space-y-3">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700"
                  >
                    <ImageIcon className="h-4 w-4" /> 选择多张试卷图片
                  </button>
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100"
                  >
                    <Camera className="h-4 w-4" /> 手机拍照录题
                  </button>
                  <span className="inline-flex items-center text-xs text-slate-500">
                    也可直接按 <kbd className="mx-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px]">Ctrl+V</kbd> /{' '}
                    <kbd className="mx-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px]">⌘+V</kbd> 粘贴屏幕截图
                  </span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept="image/*,.heic,.tif,.tiff"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []);
                      if (picked.length > 0) setPaperFiles((prev) => [...prev, ...picked]);
                    }}
                    className="hidden"
                  />
                  <input
                    ref={cameraInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []);
                      if (picked.length > 0) setPaperFiles((prev) => [...prev, ...picked]);
                    }}
                    className="hidden"
                  />
                </div>

                {pastedImages.length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {pastedImages.map((img, idx) => (
                      <div key={idx} className="rounded-xl border border-slate-200 p-2 space-y-1">
                        <img src={img.dataUrl} alt={img.name} className="h-28 w-full object-contain rounded bg-slate-50" />
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="truncate">{idx + 1}. {img.name}</span>
                          <div className="flex gap-0.5">
                            <button type="button" onClick={() => setPastedImages((p) => moveItemInList(p, idx, -1))}><ArrowUp className="h-3 w-3" /></button>
                            <button type="button" onClick={() => setPastedImages((p) => moveItemInList(p, idx, 1))}><ArrowDown className="h-3 w-3" /></button>
                            <button type="button" onClick={() => setPastedImages((p) => p.filter((_, i) => i !== idx))} className="text-rose-500"><Trash2 className="h-3 w-3" /></button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Mode 3: Paste Question Text */}
            {entryMode === 'text' && (
              <div className="space-y-2">
                <label className="block text-xs font-bold text-slate-700">
                  粘贴一道题或整份试卷原文（支持大题分组、题号、选项、LaTeX 公式、STL 代码块、材料分析多问与文末集中参考答案）
                </label>
                <textarea
                  rows={10}
                  data-testid="import-paste-textarea"
                  value={rawPastedText}
                  onChange={(e) => setRawPastedText(e.target.value)}
                  placeholder={`示例：\n一、单选题（每题2分）\n1. 子网掩码 /26 对应的点分十进制形式是？\nA. 255.255.255.192\nB. 255.255.255.224\nC. 255.255.255.128\nD. 255.255.255.240\n答案：A\n解析：/26 表示前26位为1，最后字节 11000000 = 192。`}
                  className="w-full rounded-xl border border-slate-300 p-3 font-mono text-xs leading-relaxed"
                />
              </div>
            )}

            {/* Mode 4: Manual Single Question Entry */}
            {entryMode === 'manual' && (
              <div className="space-y-3 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-500 mb-1">题型</label>
                    <select
                      value={manualType}
                      onChange={(e) => setManualType(e.target.value as QuestionType)}
                      className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2"
                    >
                      {(Object.keys(QUESTION_TYPE_META) as QuestionType[]).map((t) => (
                        <option key={t} value={t}>{QUESTION_TYPE_META[t].label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-500 mb-1">难度</label>
                    <select
                      value={manualDifficulty}
                      onChange={(e) => setManualDifficulty(e.target.value as QuestionDifficulty)}
                      className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2"
                    >
                      <option value="easy">基础</option>
                      <option value="medium">中等</option>
                      <option value="hard">压轴/综合</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-500 mb-1">原始分值</label>
                    <input
                      type="number"
                      value={manualScore}
                      onChange={(e) => setManualScore(e.target.value)}
                      placeholder="如 2 或 10"
                      className="w-full rounded-xl border border-slate-300 px-3 py-2"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 mb-1">题干 *</label>
                  <textarea
                    rows={4}
                    value={manualStem}
                    onChange={(e) => setManualStem(e.target.value)}
                    placeholder="输入题干内容（支持 Markdown、LaTeX 与代码块）"
                    className="w-full rounded-xl border border-slate-300 p-2.5"
                  />
                </div>
                {(manualType === 'single_choice' || manualType === 'multiple_choice') && (
                  <div>
                    <label className="block text-[11px] font-bold text-slate-500 mb-1">选项（每行一个）</label>
                    <textarea
                      rows={4}
                      value={manualOptionsText}
                      onChange={(e) => setManualOptionsText(e.target.value)}
                      className="w-full rounded-xl border border-slate-300 p-2 font-mono"
                    />
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-500 mb-1">标准答案</label>
                    <input
                      type="text"
                      value={manualAnswer}
                      onChange={(e) => setManualAnswer(e.target.value)}
                      placeholder="如 A 或完整解答"
                      className="w-full rounded-xl border border-slate-300 px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-500 mb-1">答案解析（选填）</label>
                    <input
                      type="text"
                      value={manualExplanation}
                      onChange={(e) => setManualExplanation(e.target.value)}
                      placeholder="可留空进入工作台后一键 AI 补全"
                      className="w-full rounded-xl border border-slate-300 px-3 py-2"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Mode 5: Extract From Existing Course Material */}
            {entryMode === 'material' && (
              <div className="space-y-2 text-xs">
                <label className="block font-bold text-slate-700">
                  从「{selectedCourse?.name || '当前课程'}」已上传的资料中完整提取全部题目（不受旧版 15 题上限约束）
                </label>
                {courseMaterials.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-slate-400">
                    当前课程尚无已上传资料，可切换至「上传文件」直接导入试卷。
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {courseMaterials.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          setSourceMaterialId(m.id);
                          if (!paperName) setPaperName(m.title);
                        }}
                        className={`rounded-xl border p-3 text-left transition ${
                          sourceMaterialId === m.id ? 'border-indigo-500 bg-indigo-50/70' : 'border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <div className="font-bold text-slate-800 truncate">{m.title}</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          {m.file_name || m.file_type} · {m.char_count.toLocaleString()} 字
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Optional Separate Answer File / Answer Text Slot */}
            {hasSeparateAnswerFile && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-emerald-900">配套独立答案文件 / 答案文本（自动按题号配对）</span>
                  <button
                    type="button"
                    onClick={() => answerInputRef.current?.click()}
                    className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700"
                  >
                    + 上传答案文件
                  </button>
                  <input
                    ref={answerInputRef}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.txt,.md,.xlsx,.csv,.png,.jpg,.jpeg"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []);
                      if (picked.length > 0) setAnswerFiles((prev) => [...prev, ...picked]);
                    }}
                    className="hidden"
                  />
                </div>
                {answerFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {answerFiles.map((af, idx) => (
                      <span key={idx} className="inline-flex items-center gap-1 rounded-md bg-white border border-emerald-200 px-2 py-0.5">
                        {af.name}
                        <button type="button" onClick={() => setAnswerFiles((p) => p.filter((_, i) => i !== idx))} className="text-rose-500">×</button>
                      </span>
                    ))}
                  </div>
                )}
                <textarea
                  rows={3}
                  value={rawAnswerText}
                  onChange={(e) => setRawAnswerText(e.target.value)}
                  placeholder="也可直接粘贴答案文本，如：1-5 ABCDA 或 1. A  2. C..."
                  className="w-full rounded-lg border border-emerald-200 bg-white p-2 font-mono text-xs"
                />
              </div>
            )}

            {/* Excel Column Mapping Preview (when spreadsheet parsed) */}
            {tabularPreview && (
              <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 space-y-2 text-xs">
                <div className="font-bold text-indigo-900 flex items-center gap-1.5">
                  <FileSpreadsheet className="h-4 w-4" /> Excel / CSV 字段映射确认
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(
                    [
                      ['stem', '题干列'],
                      ['type', '题型列'],
                      ['answer', '答案列'],
                      ['explanation', '解析列'],
                      ['optionA', '选项A'],
                      ['optionB', '选项B'],
                      ['optionC', '选项C'],
                      ['optionD', '选项D'],
                    ] as Array<[keyof ImportExcelColumnMapping, string]>
                  ).map(([key, label]) => (
                    <div key={key}>
                      <span className="text-[10px] text-slate-500">{label}</span>
                      <select
                        value={excelMapping[key] || ''}
                        onChange={(e) => setExcelMapping((m) => ({ ...m, [key]: e.target.value || undefined }))}
                        className="w-full rounded border border-slate-200 bg-white px-2 py-1 text-[11px]"
                      >
                        <option value="">自动/忽略</option>
                        {tabularPreview.headers.map((h) => (
                          <option key={h} value={h}>{h}</option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Pre-Run Cost Estimate & Submit CTA */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
              <div className="text-[11px] text-slate-500 space-y-0.5">
                {costEst && (
                  <div>
                    预估规模：{costEst.estimatedPages} 页 / 约 {costEst.estimatedQuestions} 题 · 本地免费解析{' '}
                    <strong className="text-emerald-700">{costEst.localFreePages} 页</strong> · 预估 AI 消耗{' '}
                    <strong className="text-indigo-700">{costEst.estimatedTokens.toLocaleString()} Tokens</strong>（约 ¥{costEst.estimatedCostCny.toFixed(4)}）
                  </div>
                )}
                {costEst?.warnings[0] && <div className="text-[10px] text-slate-400">{costEst.warnings[0]}</div>}
              </div>

              <button
                type="button"
                data-testid="start-import-btn"
                disabled={submitting}
                onClick={handleStartImport}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-extrabold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-50"
              >
                {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                {entryMode === 'manual' ? '保存并进入审核工作台' : '开始智能解析并进入审核工作台'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: SPLIT-SCREEN REVIEW WORKBENCH */}
      {subTab === 'workbench' && (
        activeJobId ? (
          <ImportReviewWorkbench
            jobId={activeJobId}
            currentUserId={currentUser.id}
            isAdmin={isAdmin}
            onBack={() => setSubTab('contributions')}
            onPublished={() => {
              void loadContributions();
              if (isAdmin) void loadAdminData();
              onQuestionsPublished?.();
            }}
            onOpenPublishedPaperAction={onOpenPublishedPaperAction}
          />
        ) : (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center space-y-2 text-xs text-slate-500">
            <FileText className="mx-auto h-10 w-10 text-slate-300" />
            <div className="text-sm font-bold text-slate-700">请先发起一个录题任务，或从「我的贡献 / 管理员审核」中选择一个批次打开工作台</div>
            <button
              type="button"
              onClick={() => setSubTab('import')}
              className="mt-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white"
            >
              去录题
            </button>
          </div>
        )
      )}

      {/* TAB 3: MY CONTRIBUTIONS */}
      {subTab === 'contributions' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-center">
            {[
              { label: '提交批次', val: contributions?.totalJobs ?? 0, cls: 'text-slate-900' },
              { label: '累计题目', val: contributions?.totalSubmittedItems ?? 0, cls: 'text-indigo-700' },
              { label: '已通过入库', val: contributions?.publishedItems ?? 0, cls: 'text-emerald-600' },
              { label: '待管理员审核', val: contributions?.pendingAdminItems ?? 0, cls: 'text-amber-600' },
              { label: '需修改/退回', val: (contributions?.needsRevisionItems ?? 0) + (contributions?.rejectedItems ?? 0), cls: 'text-rose-600' },
            ].map((s) => (
              <div key={s.label} className="rounded-2xl border border-slate-200 bg-white p-3.5">
                <div className={`text-xl font-extrabold ${s.cls}`}>{s.val}</div>
                <div className="text-[11px] text-slate-500 mt-0.5">{s.label}</div>
              </div>
            ))}
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-bold">试卷/批次名称</th>
                  <th className="px-3 py-3 font-bold">课程</th>
                  <th className="px-3 py-3 font-bold">题量 / 已入库</th>
                  <th className="px-3 py-3 font-bold">状态 / 审核意见</th>
                  <th className="px-3 py-3 font-bold">提交时间</th>
                  <th className="px-4 py-3 font-bold text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(contributions?.jobs || []).length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                      你还没有贡献过题目，点击「快速录题 / 批量导入」开始共建公共题库吧！
                    </td>
                  </tr>
                ) : (
                  (contributions?.jobs || []).map((j) => (
                    <tr key={j.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-bold text-slate-800">{j.paperName || `录题批次 (${j.entryMode})`}</td>
                      <td className="px-3 py-3 text-slate-600">{j.courseName}</td>
                      <td className="px-3 py-3">
                        <span className="font-bold text-slate-800">{j.stats.totalExtracted}</span> /{' '}
                        <span className="font-bold text-emerald-600">{j.stats.publishedCount}</span>
                      </td>
                      <td className="px-3 py-3">
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-700">{j.status}</span>
                        {j.reviewNote && <div className="text-[10px] text-amber-700 mt-0.5">{j.reviewNote}</div>}
                      </td>
                      <td className="px-3 py-3 text-slate-400">{j.createdAt.slice(0, 16).replace('T', ' ')}</td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setActiveJobId(j.id);
                            setSubTab('workbench');
                          }}
                          className="rounded-lg bg-indigo-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-indigo-700"
                        >
                          打开工作台
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: ADMIN REVIEW QUEUE & IMPORT LIMITS CONFIG */}
      {subTab === 'admin' && isAdmin && (
        <div className="space-y-4">
          {/* Review Queue */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" /> 全平台录题审核队列
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                {['all', 'submitted', 'review_ready', 'partially_published', 'published'].map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setAdminFilterStatus(st)}
                    className={`rounded-lg px-2.5 py-1 font-semibold ${
                      adminFilterStatus === st ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    {st === 'all' ? '全部' : st === 'submitted' ? '待审核' : st === 'review_ready' ? '草稿就绪' : st === 'partially_published' ? '部分入库' : '已发布'}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                  <tr>
                    <th className="px-3 py-2.5 font-bold">贡献者</th>
                    <th className="px-3 py-2.5 font-bold">课程与试卷</th>
                    <th className="px-3 py-2.5 font-bold">识别/缺图/已入库</th>
                    <th className="px-3 py-2.5 font-bold">状态</th>
                    <th className="px-3 py-2.5 font-bold text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {adminQueue.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-slate-400">当前筛选下暂无待审核录题批次。</td>
                    </tr>
                  ) : (
                    adminQueue.map((j) => (
                      <tr key={j.id} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2.5 font-semibold text-slate-700">{j.contributorName || j.contributorUserId.slice(0, 8)}</td>
                        <td className="px-3 py-2.5">
                          <div className="font-bold text-slate-900">{j.paperName || '未命名试卷'}</div>
                          <div className="text-[10px] text-slate-400">{j.courseName}{j.courseSchool ? ` · ${j.courseSchool}` : ''}</div>
                        </td>
                        <td className="px-3 py-2.5">
                          {j.stats.totalExtracted} 题 / <span className="text-amber-600">{j.stats.missingImage} 缺图</span> /{' '}
                          <span className="text-emerald-600 font-bold">{j.stats.publishedCount} 已入库</span>
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700">{j.status}</span>
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5 justify-end">
                            {j.stats.publishedCount > 0 && !j.publishedTemplateId && (
                              <button
                                type="button"
                                disabled={buildingTemplateJobId === j.id}
                                data-testid={`admin-build-template-${j.id}`}
                                onClick={async () => {
                                  setBuildingTemplateJobId(j.id);
                                  try {
                                    const tpl = await api.post<{ id: string; title: string; questionCount: number }>(
                                      `/api/exams/past-papers/from-import-job/${j.id}`,
                                      {}
                                    );
                                    setBanner({
                                      type: 'ok',
                                      text: `已零 Token 建立历年真题原卷模板《${tpl.title}》（${tpl.questionCount} 题），现可在「整套模拟考试 → 历年真题」直接开考或练习。`,
                                    });
                                    void loadAdminData();
                                    void loadContributions();
                                  } catch (err) {
                                    setBanner({ type: 'err', text: `建卷失败：${(err as Error).message}` });
                                  } finally {
                                    setBuildingTemplateJobId(null);
                                  }
                                }}
                                className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
                              >
                                {buildingTemplateJobId === j.id ? '建卷中...' : '建立原卷模板'}
                              </button>
                            )}
                            {j.publishedTemplateId && onOpenPublishedPaperAction && (
                              <button
                                type="button"
                                onClick={() => onOpenPublishedPaperAction('view', j.courseId, j.publishedTemplateId!)}
                                className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-700 hover:bg-emerald-100"
                              >
                                查看原卷
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`admin-open-job-${j.id}`}
                              onClick={() => {
                                setActiveJobId(j.id);
                                setSubTab('workbench');
                              }}
                              className="rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-emerald-700"
                            >
                              进入审核工作台
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Admin Limits & Model Routing Config */}
          {config && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3 text-xs">
              <div className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
                <Settings2 className="h-4 w-4 text-indigo-600" /> 录题限额与模型路由配置
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-1">学生每日导入上限</label>
                  <input
                    type="number"
                    value={config.dailyImportsPerStudent}
                    onChange={(e) => setConfig({ ...config, dailyImportsPerStudent: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-1">单文件上限 (MB)</label>
                  <input
                    type="number"
                    value={config.maxFileSizeMb}
                    onChange={(e) => setConfig({ ...config, maxFileSizeMb: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-1">单次最大页数</label>
                  <input
                    type="number"
                    value={config.maxPagesPerJob}
                    onChange={(e) => setConfig({ ...config, maxPagesPerJob: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-1">单次最大题量</label>
                  <input
                    type="number"
                    value={config.maxQuestionsPerJob}
                    onChange={(e) => setConfig({ ...config, maxQuestionsPerJob: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={async () => {
                    const saved = await questionImportApi.updateConfig(config);
                    setConfig(saved);
                    setBanner({ type: 'ok', text: '已保存智能录题中心限额与路由配置。' });
                  }}
                  className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800"
                >
                  保存配置
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
