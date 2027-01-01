import React, { useEffect, useState } from 'react';
import {
  Upload,
  FileText,
  Trash2,
  ClipboardPaste,
  Sparkles,
  Loader2,
  Plus,
  Save,
  CheckCircle2,
  Eye,
  X,
  BookOpen,
  RefreshCw,
} from 'lucide-react';
import { api } from '../lib/api';
import {
  MATERIAL_CATEGORY_META,
  QUESTION_TYPE_META,
  type BlueprintSection,
  type Course,
  type ExamBlueprint,
  type MaterialCategory,
  type MaterialItem,
  type QuestionType,
} from '../types';

interface MaterialsViewProps {
  course: Course;
  isAdmin?: boolean;
  canManageCourse?: boolean;
  onCourseUpdated: (course: Course) => void;
  onOpenImportFromMaterial?: (materialId?: string) => void;
}

const CATEGORIES: MaterialCategory[] = ['textbook', 'past_exam', 'key_points', 'question_types'];
const QUESTION_TYPES: QuestionType[] = [
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'analysis',
  'calculation',
  'programming',
  'modeling',
  'material_analysis',
  'code_reading',
  'code_fill',
  'proof',
];

export const MaterialsView: React.FC<MaterialsViewProps> = ({
  course,
  isAdmin = false,
  canManageCourse = false,
  onCourseUpdated,
  onOpenImportFromMaterial,
}) => {
  const canManageResources = Boolean(isAdmin || canManageCourse);
  const [activeCat, setActiveCat] = useState<MaterialCategory>('textbook');
  const [materials, setMaterials] = useState<MaterialItem[]>([]);
  const [resourceSummary, setResourceSummary] = useState<{
    materials: { sharedTextbooks: number; privateTextbooks: number; keyPointsDocs: number; blueprintDocs: number; pastExamDocs: number; myPrivateMaterials: number };
    questions: { publicQuestions: number; privateQuestions: number; aiQuestions: number; pastExamQuestions: number };
    chapters: { totalChapters: number; aiGuideChapters: number };
    knowledgePoints: { totalKps: number; highImportanceKps: number };
  } | null>(null);
  const [uploadVisibility, setUploadVisibility] = useState<'course_shared' | 'private'>(
    canManageResources ? 'course_shared' : 'private'
  );
  const [uploading, setUploading] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [previewItem, setPreviewItem] = useState<MaterialItem | null>(null);
  const [pdfPreviewItem, setPdfPreviewItem] = useState<MaterialItem | null>(null);
  const [rangeOcrItem, setRangeOcrItem] = useState<MaterialItem | null>(null);
  const [ocrStartPage, setOcrStartPage] = useState(1);
  const [ocrEndPage, setOcrEndPage] = useState(50);
  const [extractingId, setExtractingId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Blueprint editor state
  const [blueprint, setBlueprint] = useState<ExamBlueprint>(course.examBlueprint);
  const [savingBp, setSavingBp] = useState(false);
  const [parsingBp, setParsingBp] = useState(false);

  useEffect(() => {
    setBlueprint(course.examBlueprint);
  }, [course.id, course.examBlueprint]);

  const loadMaterials = () => {
    api.get<MaterialItem[]>(`/api/materials/course/${course.id}`).then(setMaterials).catch(() => {});
    api
      .get<typeof resourceSummary>(`/api/materials/course/${course.id}/resources-summary`)
      .then(setResourceSummary)
      .catch(() => {});
  };

  useEffect(() => {
    loadMaterials();
  }, [course.id]);

  // Auto-poll live OCR progress every 4 seconds while any material is queued or running
  const hasRunningOcr = materials.some((m) => m.ocr_status === 'queued' || m.ocr_status === 'running');
  useEffect(() => {
    if (!hasRunningOcr) return;
    const timer = setInterval(() => {
      loadMaterials();
    }, 4000);
    return () => clearInterval(timer);
  }, [hasRunningOcr, course.id]);

  const refreshCourse = async () => {
    const updated = await api.get<Course>(`/api/courses/${course.id}`);
    onCourseUpdated(updated);
  };

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setStatusMsg(null);
    let okCount = 0;
    let totalChapters = 0;
    let ocrStartedCount = 0;
    const errors: string[] = [];

    for (const file of Array.from(files)) {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('category', activeCat);
      formData.append('title', file.name);
      formData.append('visibility', canManageResources ? uploadVisibility : 'private');
      try {
        const res = await api.post<{ chapterCount: number; ocrQueued?: boolean; ocrTotalPages?: number }>(
          `/api/materials/course/${course.id}/upload`,
          formData
        );
        okCount += 1;
        totalChapters += res.chapterCount || 0;
        if (res.ocrQueued) ocrStartedCount += 1;
      } catch (err) {
        errors.push(`${file.name}: ${(err as Error).message}`);
      }
    }

    setUploading(false);
    loadMaterials();
    await refreshCourse();

    if (errors.length > 0) {
      setStatusMsg({ type: 'err', text: errors.join('；') });
    } else if (ocrStartedCount > 0) {
      setStatusMsg({
        type: 'ok',
        text: `已导入 ${okCount} 份资料！检测到扫描版图片 PDF，已自动启动后台中文 OCR 识别（边识别边写入章节），现在就可直接点「查看原 PDF」看书！`,
      });
    } else {
      setStatusMsg({
        type: 'ok',
        text: `成功导入 ${okCount} 份资料${totalChapters > 0 ? `，并自动拆分为 ${totalChapters} 个可精讲章节` : ''}！`,
      });
    }
  };

  const handlePasteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pasteText.trim()) return;
    setUploading(true);
    setStatusMsg(null);
    try {
      const res = await api.post<{ chapterCount: number }>(`/api/materials/course/${course.id}/paste`, {
        category: activeCat,
        title: pasteTitle.trim() || `${MATERIAL_CATEGORY_META[activeCat].label}（粘贴）`,
        rawText: pasteText,
        visibility: canManageResources ? uploadVisibility : 'private',
      });
      setPasteOpen(false);
      setPasteTitle('');
      setPasteText('');
      loadMaterials();
      await refreshCourse();
      setStatusMsg({
        type: 'ok',
        text: `导入成功${res.chapterCount > 0 ? `，已自动拆分 ${res.chapterCount} 个章节` : ''}！`,
      });
    } catch (err) {
      setStatusMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteMaterial = async (id: string) => {
    if (!confirm('删除这份资料将同时移除由它自动拆分的章节，确定删除？')) return;
    await api.delete(`/api/materials/${id}`);
    loadMaterials();
    await refreshCourse();
  };

  const handlePreview = async (id: string) => {
    const full = await api.get<MaterialItem>(`/api/materials/${id}`);
    setPreviewItem(full);
  };

  const handleExtractQuestions = async (id: string) => {
    setExtractingId(id);
    setStatusMsg(null);
    try {
      const res = await api.post<{ extractedCount: number }>(`/api/materials/${id}/extract-questions`);
      setStatusMsg({ type: 'ok', text: `已从往年试题中成功抽取 ${res.extractedCount} 道题并补全解析入库！` });
      await refreshCourse();
    } catch (err) {
      setStatusMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setExtractingId(null);
    }
  };

  const updateSection = (idx: number, patch: Partial<BlueprintSection>) => {
    setBlueprint((prev) => ({
      ...prev,
      sections: prev.sections.map((s, i) => (i === idx ? { ...s, ...patch } : s)),
    }));
  };

  const addSection = () => {
    setBlueprint((prev) => ({
      ...prev,
      sections: [
        ...prev.sections,
        { type: 'single_choice', label: '单选题', count: 5, scorePerQuestion: 2, notes: '' },
      ],
    }));
  };

  const removeSection = (idx: number) => {
    setBlueprint((prev) => ({
      ...prev,
      sections: prev.sections.filter((_, i) => i !== idx),
    }));
  };

  const handleSaveBlueprint = async () => {
    setSavingBp(true);
    setStatusMsg(null);
    try {
      const updated = await api.put<Course>(`/api/courses/${course.id}`, { examBlueprint: blueprint });
      onCourseUpdated(updated);
      setStatusMsg({ type: 'ok', text: '试卷题型与分值蓝图已保存，后续整套模拟卷将严格按此结构生成！' });
    } catch (err) {
      setStatusMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setSavingBp(false);
    }
  };

  const handleAIParseBlueprint = async () => {
    setParsingBp(true);
    setStatusMsg(null);
    try {
      const res = await api.post<{ examBlueprint: ExamBlueprint }>(`/api/courses/${course.id}/parse-blueprint`, {});
      setBlueprint(res.examBlueprint);
      await refreshCourse();
      setStatusMsg({ type: 'ok', text: 'AI 已根据你导入的题型说明/真题自动识别出试卷蓝图！' });
    } catch (err) {
      setStatusMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setParsingBp(false);
    }
  };

  const filteredMaterials = materials.filter((m) => m.category === activeCat);
  const totalScore = blueprint.sections.reduce((s, x) => s + x.count * x.scorePerQuestion, 0);
  const totalCount = blueprint.sections.reduce((s, x) => s + x.count, 0);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold text-slate-900">课程知识库、题库资源与试卷蓝图</h1>
        <p className="text-sm text-slate-500 mt-1">
          支持上传 <span className="font-medium text-slate-700">文字 PDF / 扫描图片 PDF（自动中文 OCR）/ PPTX / DOCX / Markdown / TXT / 拍照图片</span> 或直接粘贴文本；个人上传的资料默认仅自己可见，不会泄露给其他用户。
        </p>
      </div>

      {/* Course Knowledge & Question Bank Resource Overview */}
      {resourceSummary && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2">
          {[
            { label: '共享教材', value: resourceSummary.materials.sharedTextbooks, cls: 'text-indigo-700' },
            { label: '私人资料', value: resourceSummary.materials.myPrivateMaterials, cls: 'text-slate-700' },
            { label: '老师重点', value: resourceSummary.materials.keyPointsDocs, cls: 'text-amber-700' },
            { label: '历年真题卷', value: resourceSummary.materials.pastExamDocs, cls: 'text-rose-700' },
            { label: '公共题库', value: resourceSummary.questions.publicQuestions, cls: 'text-emerald-700' },
            { label: '个人题库', value: resourceSummary.questions.privateQuestions, cls: 'text-violet-700' },
            { label: 'AI精讲/题', value: `${resourceSummary.chapters.aiGuideChapters}/${resourceSummary.questions.aiQuestions}`, cls: 'text-sky-700' },
            { label: '知识点图谱', value: resourceSummary.knowledgePoints.totalKps, cls: 'text-indigo-700' },
          ].map((item) => (
            <div key={item.label} className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-center shadow-xs">
              <div className={`text-sm font-extrabold ${item.cls}`}>{item.value}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">{item.label}</div>
            </div>
          ))}
        </div>
      )}

      {statusMsg && (
        <div
          className={`flex items-center justify-between rounded-xl border px-4 py-3 text-sm ${
            statusMsg.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusMsg.type === 'ok' && <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />}
            <span>{statusMsg.text}</span>
          </div>
          <button onClick={() => setStatusMsg(null)} className="text-slate-400 hover:text-slate-600">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Category Tabs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {CATEGORIES.map((cat) => {
          const meta = MATERIAL_CATEGORY_META[cat];
          const count = materials.filter((m) => m.category === cat).length;
          const active = activeCat === cat;
          return (
            <button
              key={cat}
              onClick={() => setActiveCat(cat)}
              className={`rounded-2xl border p-4 text-left transition ${
                active
                  ? 'border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-100'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-slate-900">{meta.label}</span>
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">
                  {count}
                </span>
              </div>
              <p className="mt-1.5 text-xs text-slate-500 line-clamp-2">{meta.subtitle}</p>
            </button>
          );
        })}
      </div>

      {/* Upload & Paste Panel */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              当前分类：{MATERIAL_CATEGORY_META[activeCat].label}
            </h2>
            <p className="text-xs text-slate-500">{MATERIAL_CATEGORY_META[activeCat].subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canManageResources ? (
              <select
                value={uploadVisibility}
                onChange={(e) => setUploadVisibility(e.target.value as 'course_shared' | 'private')}
                className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs text-slate-700"
                title="选择上传资料的可见范围"
              >
                <option value="course_shared">可见范围：课程共享</option>
                <option value="private">可见范围：仅自己私有</option>
              </select>
            ) : (
              <span className="rounded-lg bg-slate-100 px-2.5 py-1.5 text-[11px] text-slate-600">
                普通成员上传默认仅自己可见（私有资料）
              </span>
            )}
            <button
              onClick={() => setPasteOpen(true)}
              data-testid="materials-paste-btn"
              className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <ClipboardPaste className="h-4 w-4" />
              直接粘贴文本
            </button>
            <label
              data-ai-target="upload-material-btn"
              className="cursor-pointer inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              上传文件 (可多选)
              <input
                type="file"
                multiple
                accept=".pdf,.docx,.pptx,.md,.markdown,.txt,.tex,.png,.jpg,.jpeg,.webp"
                className="hidden"
                disabled={uploading}
                onChange={(e) => {
                  handleFileUpload(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        </div>

        {/* File List */}
        {filteredMaterials.length === 0 ? (
          <div className="rounded-xl border-2 border-dashed border-slate-200 bg-slate-50/70 p-10 text-center">
            <FileText className="h-8 w-8 text-slate-300 mx-auto mb-2" />
            <div className="text-sm font-medium text-slate-600">还没有导入「{MATERIAL_CATEGORY_META[activeCat].label}」</div>
            <p className="text-xs text-slate-400 mt-1">支持 PDF、PPTX、DOCX、Markdown、TXT，课本类资料会自动按章节切分</p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 overflow-hidden">
            {filteredMaterials.map((m) => {
              const isOcrActive = m.ocr_status === 'queued' || m.ocr_status === 'running';
              const ocrPct =
                m.ocr_total_pages && m.ocr_total_pages > 0
                  ? Math.min(100, Math.round(((m.ocr_progress || 0) / m.ocr_total_pages) * 100))
                  : 0;
              return (
                <div key={m.id} className="p-4 bg-white hover:bg-slate-50/70 space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-mono uppercase text-slate-600">
                          {m.file_type}
                        </span>
                        <span className="text-sm font-semibold text-slate-800 truncate">{m.title}</span>
                        {m.visibility === 'private' ? (
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                            仅自己可见
                          </span>
                        ) : (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                            课程共享
                          </span>
                        )}
                        {isOcrActive && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            OCR 识别中 {m.ocr_progress || 0}/{m.ocr_total_pages || '?'} 页 ({ocrPct}%)
                          </span>
                        )}
                        {m.ocr_status === 'done' && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                            ✓ OCR 完成 ({m.ocr_total_pages} 页)
                          </span>
                        )}
                        {m.ocr_status === 'failed' && (
                          <span className="rounded-md bg-rose-50 border border-rose-200 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                            OCR 异常：{m.ocr_error || '请重试'}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center gap-3 text-xs text-slate-500">
                        <span>已提取约 {m.char_count.toLocaleString()} 字</span>
                        {m.chapter_count > 0 && <span className="text-indigo-600 font-medium">已拆分为 {m.chapter_count} 章</span>}
                        <span>{new Date(m.created_at).toLocaleString('zh-CN')}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {onOpenImportFromMaterial && (
                        <button
                          onClick={() => onOpenImportFromMaterial(m.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 border border-indigo-200 px-2.5 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100"
                          title="通过智能录题中心完整提取本资料中的全部题目（无 15 题上限）"
                        >
                          <Sparkles className="h-3.5 w-3.5" /> 智能录题提取全部
                        </button>
                      )}
                      {canManageResources && m.category === 'past_exam' && (
                        <button
                          onClick={() => handleExtractQuestions(m.id)}
                          disabled={extractingId === m.id || isOcrActive}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                        >
                          {extractingId === m.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Sparkles className="h-3.5 w-3.5" />
                          )}
                          AI 抽取试题入库
                        </button>
                      )}
                      {m.file_path && m.file_type === 'pdf' && (
                        <>
                          <button
                            onClick={() => setPdfPreviewItem(m)}
                            className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                          >
                            <BookOpen className="h-3.5 w-3.5" /> 查看原 PDF
                          </button>
                          {isAdmin && (
                            <button
                              onClick={() => {
                                setRangeOcrItem(m);
                                setOcrStartPage(Math.max(1, (m.ocr_progress || 0) + 1));
                                setOcrEndPage(Math.min(m.ocr_total_pages || 50, Math.max(1, (m.ocr_progress || 0) + 40)));
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-violet-200 bg-violet-50 px-2.5 py-1.5 text-xs font-medium text-violet-700 hover:bg-violet-100"
                              title="使用 MinerU 云端高精度引擎（已配 Token 时自动启用）或本地 OCR 按指定页码范围解析"
                            >
                              <RefreshCw className="h-3.5 w-3.5" /> 云端/页码解析
                            </button>
                          )}
                        </>
                      )}
                      {canManageResources && isOcrActive && (
                        <button
                          onClick={async () => {
                            await api.post(`/api/materials/${m.id}/stop-ocr`, {});
                            loadMaterials();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-100"
                        >
                          暂停 OCR
                        </button>
                      )}
                      <button
                        onClick={() => handlePreview(m.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100"
                      >
                        <Eye className="h-3.5 w-3.5" /> 查看文字
                      </button>
                      {(canManageResources || m.canManage) && (
                        <button
                          onClick={() => handleDeleteMaterial(m.id)}
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>

                  {isOcrActive && (
                    <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-indigo-600 transition-all duration-500"
                        style={{ width: `${Math.max(3, ocrPct)}%` }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Exam Blueprint Editor */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">期末整套模拟卷 · 题型与分值蓝图</h2>
            <p className="text-xs text-slate-500">
              当前配置共 <strong className="text-slate-800">{totalCount} 题</strong>，总分{' '}
              <strong className="text-indigo-600">{totalScore} 分</strong>，限时{' '}
              <strong className="text-slate-800">{blueprint.durationMinutes} 分钟</strong>
            </p>
          </div>
          {isAdmin && (
            <div className="flex items-center gap-2">
              <button
                onClick={handleAIParseBlueprint}
                disabled={parsingBp}
                className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
              >
                {parsingBp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                从题型/真题资料 AI 自动识别
              </button>
              <button
                onClick={handleSaveBlueprint}
                disabled={savingBp}
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {savingBp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                保存蓝图
              </button>
            </div>
          )}
        </div>

        <div className="space-y-2.5">
          {blueprint.sections.map((sec, idx) => (
            <div
              key={idx}
              className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center rounded-xl border border-slate-200 bg-slate-50/70 p-3"
            >
              <div className="md:col-span-3">
                <select
                  value={sec.type}
                  onChange={(e) => {
                    const t = e.target.value as QuestionType;
                    updateSection(idx, { type: t, label: QUESTION_TYPE_META[t].label });
                  }}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                >
                  {QUESTION_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {QUESTION_TYPE_META[t].label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-slate-500 shrink-0">题数</span>
                  <input
                    type="number"
                    min={0}
                    max={30}
                    value={sec.count}
                    onChange={(e) => updateSection(idx, { count: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm text-center"
                  />
                </div>
              </div>
              <div className="md:col-span-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-slate-500 shrink-0">每题分</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={sec.scorePerQuestion}
                    onChange={(e) => updateSection(idx, { scorePerQuestion: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm text-center"
                  />
                </div>
              </div>
              <div className="md:col-span-4">
                <input
                  type="text"
                  value={sec.notes || ''}
                  onChange={(e) => updateSection(idx, { notes: e.target.value })}
                  placeholder="考查侧重点说明（可选）"
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                />
              </div>
              <div className="md:col-span-1 flex items-center justify-between md:justify-end gap-2">
                <span className="text-xs font-semibold text-indigo-700">{sec.count * sec.scorePerQuestion}分</span>
                <button
                  onClick={() => removeSection(idx)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
          <button
            onClick={addSection}
            className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-indigo-400 hover:text-indigo-600"
          >
            <Plus className="h-3.5 w-3.5" /> 添加题型大题
          </button>

          <div className="flex items-center gap-3 text-xs">
            <label className="flex items-center gap-1.5 text-slate-600">
              考试时长（分钟）：
              <input
                type="number"
                min={15}
                max={240}
                value={blueprint.durationMinutes}
                onChange={(e) => setBlueprint({ ...blueprint, durationMinutes: Number(e.target.value) || 120 })}
                className="w-20 rounded-lg border border-slate-300 px-2 py-1 text-center"
              />
            </label>
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">命题总要求（给 AI 出卷时的额外指令）</label>
          <input
            type="text"
            value={blueprint.extraInstructions}
            onChange={(e) => setBlueprint({ ...blueprint, extraInstructions: e.target.value })}
            className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm"
            placeholder="例如：必须包含一道动态规划算法设计题、一道主定理复杂度推导题..."
          />
        </div>
      </div>

      {/* Paste Modal */}
      {pasteOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <h3 className="text-base font-bold text-slate-900">
                粘贴导入 · {MATERIAL_CATEGORY_META[activeCat].label}
              </h3>
              <button onClick={() => setPasteOpen(false)} className="text-slate-400 hover:text-slate-600">
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handlePasteSubmit} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">资料标题</label>
                <input
                  type="text"
                  value={pasteTitle}
                  onChange={(e) => setPasteTitle(e.target.value)}
                  placeholder="例如：老师最后一节课划的期末重点"
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">内容文本（支持 Markdown 与 LaTeX）</label>
                <textarea
                  rows={12}
                  required
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder="把课本章节文本、老师划的重点清单、往年试卷或题型要求直接粘贴到这里..."
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-mono"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setPasteOpen(false)} className="rounded-xl px-4 py-2 text-sm text-slate-600 hover:bg-slate-100">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={uploading}
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
                >
                  {uploading && <Loader2 className="h-4 w-4 animate-spin" />}
                  确认导入
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Page-Range Priority OCR Modal */}
      {rangeOcrItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <h3 className="text-sm font-bold text-slate-900">指定页码范围优先 OCR</h3>
              <button onClick={() => setRangeOcrItem(null)} className="text-slate-400 hover:text-slate-600">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                await api.post(`/api/materials/${rangeOcrItem.id}/re-ocr`, {
                  startPage: ocrStartPage,
                  endPage: ocrEndPage,
                  replaceExisting: false,
                });
                setRangeOcrItem(null);
                setStatusMsg({
                  type: 'ok',
                  text: `已切换为优先识别第 ${ocrStartPage} ~ ${ocrEndPage} 页（极速字库，每页仅需数秒）！`,
                });
                loadMaterials();
              }}
              className="p-5 space-y-4"
            >
              <p className="text-xs text-slate-500">
                大部头扫描教材不必从第 1 页慢慢等！直接填你现在要复习的章节页码范围（总页数：{rangeOcrItem.ocr_total_pages || '未知'} 页），立刻优先识别并追加到章节中。
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">起始页码</label>
                  <input
                    type="number"
                    min={1}
                    max={rangeOcrItem.ocr_total_pages || 9999}
                    value={ocrStartPage}
                    onChange={(e) => setOcrStartPage(Number(e.target.value) || 1)}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-center"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">结束页码</label>
                  <input
                    type="number"
                    min={ocrStartPage}
                    max={rangeOcrItem.ocr_total_pages || 9999}
                    value={ocrEndPage}
                    onChange={(e) => setOcrEndPage(Number(e.target.value) || ocrStartPage)}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-center"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRangeOcrItem(null)}
                  className="rounded-xl px-4 py-2 text-xs text-slate-600 hover:bg-slate-100"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  立即优先识别
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Original PDF Viewer Modal */}
      {pdfPreviewItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4">
          <div className="w-full max-w-5xl h-[88vh] flex flex-col rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-3.5">
              <h3 className="text-sm font-bold text-slate-900 truncate">原版 PDF 阅读 · {pdfPreviewItem.title}</h3>
              <button onClick={() => setPdfPreviewItem(null)} className="text-slate-400 hover:text-slate-600">
                <X className="h-5 w-5" />
              </button>
            </div>
            <iframe
              src={`/api/materials/${pdfPreviewItem.id}/file`}
              title={pdfPreviewItem.title}
              className="flex-1 w-full bg-slate-100"
            />
          </div>
        </div>
      )}

      {/* Raw Text Preview Modal */}
      {previewItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-3xl max-h-[85vh] flex flex-col rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <h3 className="text-base font-bold text-slate-900 truncate">{previewItem.title}</h3>
              <button onClick={() => setPreviewItem(null)} className="text-slate-400 hover:text-slate-600">
                <X className="h-5 w-5" />
              </button>
            </div>
            <pre className="p-6 overflow-y-auto text-xs leading-relaxed text-slate-700 whitespace-pre-wrap font-mono bg-slate-50">
              {previewItem.raw_text}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
