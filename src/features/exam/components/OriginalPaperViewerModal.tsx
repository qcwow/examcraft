import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Eye,
  FileText,
  Lock,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  SlidersHorizontal,
  X,
  ZoomIn,
  ZoomOut,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { QUESTION_TYPE_META, type ExamTemplateItemSummary, type PastPaperViewPayload } from '../../../shared/types';
import { RichContent } from '../../../components/RichContent';
import { QuestionMedia } from '../../../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../../../shared/components/StructuredTableRenderer';
import { examApi } from '../api';

interface OriginalPaperViewerModalProps {
  templateId: string;
  onClose: () => void;
  onStartExam?: (tpl: ExamTemplateItemSummary, timingMode: 'timed' | 'untimed', options?: { allowPartial?: boolean }) => void;
  onStartDrill?: (tpl: ExamTemplateItemSummary, mode: 'normal' | 'skim') => void;
}

export const OriginalPaperViewerModal: React.FC<OriginalPaperViewerModalProps> = ({
  templateId,
  onClose,
  onStartExam,
  onStartDrill,
}) => {
  const [payload, setPayload] = useState<PastPaperViewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [fullscreen, setFullscreen] = useState(false);
  const [activeImageIdx, setActiveImageIdx] = useState(0);
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(null);
  const [showAnswersMap, setShowAnswersMap] = useState<Record<string, boolean>>({});
  const [splitMode, setSplitMode] = useState<'split' | 'original' | 'structured'>('split');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    examApi
      .getPastPaperView(templateId)
      .then((res) => {
        if (!active) return;
        setPayload(res);
        if (res.questions[0]) setSelectedQuestionId(res.questions[0].question.id);
        if (!res.template.originalFile.hasOriginalFile) {
          setSplitMode('structured');
        }
      })
      .catch((err) => {
        if (!active) return;
        setError((err as Error).message || '加载原卷失败');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [templateId]);

  useEffect(() => {
    if (!payload?.template.originalFile.previewUrl || payload.originalFileBlockedDuringExam) {
      setBlobUrl(null);
      return;
    }
    let revokedUrl: string | null = null;
    let active = true;
    setFileLoading(true);

    fetch(payload.template.originalFile.previewUrl, {
      credentials: 'include',
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`原卷加载失败 (${res.status})`);
        return res.blob();
      })
      .then((blob) => {
        if (!active) return;
        const url = URL.createObjectURL(blob);
        revokedUrl = url;
        setBlobUrl(url);
      })
      .catch(() => {
        if (active) setBlobUrl(null);
      })
      .finally(() => {
        if (active) setFileLoading(false);
      });

    return () => {
      active = false;
      if (revokedUrl) URL.revokeObjectURL(revokedUrl);
    };
  }, [payload?.template.originalFile.previewUrl, payload?.originalFileBlockedDuringExam]);

  const scrollToQuestion = (qid: string) => {
    setSelectedQuestionId(qid);
    const el = document.getElementById(`paper-view-q-${qid}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const tpl = payload?.template;
  const origFile = tpl?.originalFile;

  return (
    <div
      data-testid="original-paper-viewer-modal"
      className={`fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-xs ${
        fullscreen ? 'p-0' : 'p-3 sm:p-5'
      }`}
    >
      <div
        className={`flex flex-col bg-white shadow-2xl overflow-hidden border border-slate-200 ${
          fullscreen ? 'h-screen w-screen rounded-none' : 'h-[92vh] w-full max-w-[1440px] rounded-2xl'
        }`}
      >
        {/* Top Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-900 px-4 py-3 text-white">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileText className="h-4 w-4 text-indigo-300 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-bold truncate">{tpl?.title || '原卷对照预览'}</div>
              <div className="text-[11px] text-slate-300 flex flex-wrap items-center gap-2">
                {tpl && (
                  <>
                    <span>已还原 {tpl.questionCount} 题</span>
                    {tpl.examYear && <span>· {tpl.examYear}</span>}
                    {tpl.paperVariant && <span>· {tpl.paperVariant}卷</span>}
                    {origFile?.fileName && <span className="truncate max-w-[260px]">· 原文件：{origFile.fileName}</span>}
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {origFile?.hasOriginalFile && (
              <div className="inline-flex rounded-lg bg-slate-800 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setSplitMode('split')}
                  className={`rounded-md px-2.5 py-1 font-semibold ${
                    splitMode === 'split' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  并排对照
                </button>
                <button
                  type="button"
                  onClick={() => setSplitMode('original')}
                  className={`rounded-md px-2.5 py-1 font-semibold ${
                    splitMode === 'original' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  仅看原卷
                </button>
                <button
                  type="button"
                  onClick={() => setSplitMode('structured')}
                  className={`rounded-md px-2.5 py-1 font-semibold ${
                    splitMode === 'structured' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  仅看题目
                </button>
              </div>
            )}

            {tpl && onStartExam && !payload?.activeInProgressExamId && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onStartExam(tpl, 'timed');
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                <Play className="h-3.5 w-3.5" /> 原卷考试
              </button>
            )}
            {tpl && onStartDrill && !payload?.activeInProgressExamId && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onStartDrill(tpl, 'normal');
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" /> 逐题练习
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onStartDrill(tpl, 'skim');
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-500"
                >
                  <Eye className="h-3.5 w-3.5" /> 原卷看刷
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setFullscreen((v) => !v)}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
              title={fullscreen ? '退出全屏' : '全屏查看'}
            >
              {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
              title="关闭"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        {loading ? (
          <div className="flex-1 flex items-center justify-center text-sm text-slate-500 gap-2">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-600" /> 正在加载原卷与结构化题目...
          </div>
        ) : error || !payload || !tpl ? (
          <div className="flex-1 flex items-center justify-center p-8 text-sm text-rose-600">
            {error || '未能加载试卷数据'}
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col lg:flex-row divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            {/* Left Pane: Original PDF / Scan Images */}
            {splitMode !== 'structured' && (
              <div
                className={`flex flex-col bg-slate-100 min-h-[320px] ${
                  splitMode === 'original' ? 'flex-1' : 'lg:w-1/2'
                }`}
              >
                <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-white px-3.5 py-2 text-xs">
                  <span className="font-semibold text-slate-700 truncate">
                    原始试卷视图 {origFile?.containsAnswers ? '（原文件含答案）' : ''}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setZoom((z) => Math.max(60, z - 15))}
                      className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-50"
                      title="缩小"
                    >
                      <ZoomOut className="h-3.5 w-3.5" />
                    </button>
                    <span className="font-mono text-[11px] w-10 text-center text-slate-600">{zoom}%</span>
                    <button
                      type="button"
                      onClick={() => setZoom((z) => Math.min(200, z + 15))}
                      className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-50"
                      title="放大"
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="flex-1 overflow-auto p-3 flex flex-col items-center justify-center">
                  {payload.originalFileBlockedDuringExam ? (
                    <div
                      data-testid="original-file-exam-lock-notice"
                      className="max-w-md rounded-2xl border border-amber-200 bg-amber-50 p-6 text-center space-y-2.5"
                    >
                      <Lock className="h-8 w-8 text-amber-600 mx-auto" />
                      <div className="text-sm font-bold text-amber-900">正式考试防泄题保护中</div>
                      <p className="text-xs text-amber-800 leading-relaxed">
                        检测到该原始试卷文件（{origFile?.fileName}）包含参考答案，而你当前正在进行该卷的正式考试。作答期间已自动锁定原文件查看，提交试卷后即可完整对照。
                      </p>
                    </div>
                  ) : !origFile?.hasOriginalFile ? (
                    <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center space-y-2">
                      <BookOpen className="h-7 w-7 text-slate-400 mx-auto" />
                      <div className="text-sm font-bold text-slate-700">当前试卷未关联原始 PDF/图片文件</div>
                      <p className="text-xs text-slate-500">
                        右侧已按原卷顺序完整还原全部结构化题目，可直接用于原卷考试、逐题练习与原卷看刷。
                      </p>
                    </div>
                  ) : fileLoading ? (
                    <div className="flex items-center gap-2 text-xs text-slate-500">
                      <Loader2 className="h-4 w-4 animate-spin text-indigo-600" /> 正在加载原始文件...
                    </div>
                  ) : origFile.fileType === 'pdf' && blobUrl ? (
                    <div className="w-full h-full overflow-auto">
                      <iframe
                        src={`${blobUrl}#zoom=${zoom}`}
                        title={origFile.fileName}
                        className="w-full h-full min-h-[520px] rounded-xl border border-slate-200 bg-white"
                      />
                    </div>
                  ) : origFile.fileType === 'image' && (blobUrl || origFile.imageUrls.length > 0) ? (
                    <div className="w-full space-y-3">
                      {origFile.imageUrls.length > 1 && (
                        <div className="flex items-center justify-center gap-2 text-xs">
                          <button
                            type="button"
                            disabled={activeImageIdx <= 0}
                            onClick={() => setActiveImageIdx((i) => Math.max(0, i - 1))}
                            className="rounded-lg border border-slate-200 bg-white px-2 py-1 disabled:opacity-40"
                          >
                            <ChevronLeft className="h-3.5 w-3.5" />
                          </button>
                          <span className="font-mono text-slate-600">
                            第 {activeImageIdx + 1} / {origFile.imageUrls.length} 页
                          </span>
                          <button
                            type="button"
                            disabled={activeImageIdx >= origFile.imageUrls.length - 1}
                            onClick={() => setActiveImageIdx((i) => Math.min(origFile.imageUrls.length - 1, i + 1))}
                            className="rounded-lg border border-slate-200 bg-white px-2 py-1 disabled:opacity-40"
                          >
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                      <div className="overflow-auto rounded-xl border border-slate-200 bg-white p-2 text-center">
                        <img
                          src={origFile.imageUrls[activeImageIdx] || blobUrl || ''}
                          alt={origFile.fileName}
                          style={{ width: `${zoom}%` }}
                          className="mx-auto max-w-none rounded"
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center space-y-2">
                      <FileText className="h-7 w-7 text-indigo-500 mx-auto" />
                      <div className="text-sm font-bold text-slate-800">{origFile.fileName}</div>
                      <p className="text-xs text-slate-500">该格式暂不支持浏览器内嵌预览，可下载原文件或直接查看右侧结构化原卷题目。</p>
                      {blobUrl && (
                        <a
                          href={blobUrl}
                          download={origFile.fileName}
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                        >
                          下载原始文件
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Right Pane: Ordered Structured Questions with Quick Jump */}
            {splitMode !== 'original' && (
              <div className={`flex flex-col min-h-0 bg-slate-50/70 ${splitMode === 'structured' ? 'flex-1' : 'lg:w-1/2'}`}>
                {/* Quick Question Number Anchor Bar */}
                <div className="border-b border-slate-200 bg-white px-4 py-2.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-bold text-slate-800">
                      结构化原卷清单（共 {(payload.slots || payload.questions).length} 题
                      {payload.missingItems?.length > 0 ? `，缺 ${payload.missingItems.length} 题已留占位` : ''}）
                    </span>
                    {payload.activeInProgressExamId && (
                      <span className="rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                        正式考试进行中 · 已隐藏标准答案与解析
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1 max-h-16 overflow-y-auto">
                    {(payload.slots && payload.slots.length > 0
                      ? payload.slots
                      : payload.questions.map((q) => ({ status: 'ok' as const, ...q }))
                    ).map((slot) => {
                      const targetId = slot.status === 'ok' ? slot.question.id : `missing-${slot.order}-${slot.questionId}`;
                      return (
                        <button
                          key={targetId}
                          type="button"
                          onClick={() => scrollToQuestion(targetId)}
                          className={`rounded-md px-2 py-0.5 text-[11px] font-mono border transition-colors ${
                            slot.status === 'missing'
                              ? 'border-dashed border-amber-400 bg-amber-50 text-amber-800 font-bold hover:bg-amber-100'
                              : selectedQuestionId === targetId
                                ? 'bg-indigo-600 text-white border-indigo-600 font-bold'
                                : slot.outOfScope
                                  ? 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
                                  : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-indigo-50'
                          }`}
                        >
                          {slot.rawNumber || slot.order}
                          {slot.status === 'missing' ? '缺' : ''}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Questions & Missing Placeholders List */}
                <div className="flex-1 overflow-y-auto p-4 space-y-3">
                  {tpl.audit.warnings.length > 0 && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 space-y-1">
                      <div className="font-bold flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-600" /> 原卷完整性提示
                      </div>
                      {tpl.audit.warnings.map((w, i) => (
                        <div key={i}>• {w}</div>
                      ))}
                    </div>
                  )}

                  {(payload.slots && payload.slots.length > 0
                    ? payload.slots
                    : payload.questions.map((q) => ({ status: 'ok' as const, ...q }))
                  ).map((slot, idx, arr) => {
                    const prevSec = idx > 0 ? arr[idx - 1].sectionTitle : '';
                    const showSectionBanner = slot.sectionTitle && slot.sectionTitle !== prevSec;
                    if (slot.status === 'missing') {
                      const targetId = `missing-${slot.order}-${slot.questionId}`;
                      return (
                        <React.Fragment key={targetId}>
                          {showSectionBanner && (
                            <div className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-bold text-white">
                              {slot.sectionTitle}
                            </div>
                          )}
                          <div
                            id={`paper-view-q-${targetId}`}
                            data-testid={`paper-view-missing-slot-${slot.rawNumber}`}
                            className="rounded-xl border border-dashed border-amber-300 bg-amber-50/70 p-4 space-y-1.5 text-xs text-amber-900"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded-md bg-amber-200 px-2 py-0.5 font-bold text-amber-950">
                                原题号 {slot.rawNumber || slot.order} · 缺题占位
                              </span>
                              {slot.scoreSource !== 'none' && slot.maxScore > 0 && (
                                <span className="rounded bg-white/80 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">
                                  {slot.maxScore} 分（
                                  {slot.scoreSource === 'original_paper'
                                    ? '原卷标注'
                                    : slot.scoreSource === 'manual_confirmed'
                                      ? '人工确认'
                                      : '题型估算'}
                                  ）
                                </span>
                              )}
                            </div>
                            <div className="text-amber-900/90">{slot.missingReason}</div>
                          </div>
                        </React.Fragment>
                      );
                    }
                    const item = slot;
                    const ansVisible = Boolean(showAnswersMap[item.question.id]);
                    const scoreSourceLabel =
                      item.scoreSource === 'original_paper'
                        ? '原卷标注'
                        : item.scoreSource === 'manual_confirmed'
                          ? '人工确认'
                          : item.scoreSource === 'none'
                            ? '暂无分值'
                            : '系统估算';
                    return (
                      <React.Fragment key={item.question.id}>
                        {showSectionBanner && (
                          <div className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-bold text-white">
                            {item.sectionTitle}
                          </div>
                        )}
                        <div
                          id={`paper-view-q-${item.question.id}`}
                          onClick={() => setSelectedQuestionId(item.question.id)}
                          className={`rounded-xl border bg-white p-4 space-y-2.5 transition-all ${
                            selectedQuestionId === item.question.id
                              ? 'border-indigo-400 ring-2 ring-indigo-100'
                              : 'border-slate-200'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-bold text-indigo-700">
                                原题号 {item.rawNumber || item.order}
                              </span>
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                                {QUESTION_TYPE_META[item.question.type]?.label || item.question.type}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                                  item.scoreSource === 'original_paper' || item.scoreSource === 'manual_confirmed'
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : 'bg-amber-50 text-amber-800'
                                }`}
                              >
                                {item.scoreSource === 'none' ? '暂无分值' : `${item.maxScore} 分 · ${scoreSourceLabel}`}
                              </span>
                              {item.outOfScope && (
                                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                                  超纲题（原卷保留）
                                </span>
                              )}
                            </div>

                            {!payload.activeInProgressExamId && item.question.answer && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setShowAnswersMap((prev) => ({
                                    ...prev,
                                    [item.question.id]: !prev[item.question.id],
                                  }));
                                }}
                                className="text-[11px] font-semibold text-indigo-600 hover:text-indigo-800"
                              >
                                {ansVisible ? '收起答案解析' : '查看参考答案'}
                              </button>
                            )}
                          </div>

                          <div className="text-sm text-slate-800">
                            <RichContent content={item.question.stem} />
                            <StructuredTableRenderer
                              tables={item.question.structuredTables}
                              readOnly
                              showAnswers={ansVisible && !payload.activeInProgressExamId}
                            />
                          </div>

                          {item.question.media && item.question.media.length > 0 && (
                            <QuestionMedia
                              media={item.question.media}
                              hideAnswerMedia={!ansVisible || Boolean(payload.activeInProgressExamId)}
                            />
                          )}

                          {item.question.options && item.question.options.length > 0 && (
                            <div className="space-y-1 pl-1">
                              {item.question.options.map((opt, oi) => (
                                <div key={oi} className="text-xs text-slate-700 rounded-lg bg-slate-50 px-2.5 py-1.5">
                                  <RichContent content={opt} className="text-xs" />
                                </div>
                              ))}
                            </div>
                          )}

                          {ansVisible && !payload.activeInProgressExamId && (
                            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 space-y-1.5 text-xs">
                                <div className="font-bold text-emerald-900">参考答案：</div>
                                <RichContent content={item.question.answer || '暂无'} className="text-xs text-emerald-900" />
                              {item.question.explanation && (
                                <div className="text-emerald-950/90">
                                  <RichContent content={item.question.explanation} />
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </React.Fragment>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
