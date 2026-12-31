import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Brain,
  CalendarPlus,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  GitBranch,
  Loader2,
  MessageSquareText,
  NotebookPen,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Star,
  Target,
  Trash2,
  X,
} from 'lucide-react';
import type {
  KpGraphCommunity,
  KpGraphEdge,
  KpGraphNode,
  KpLightingStage,
  KpRelationType,
} from '../../../shared/types';
import { RichContent } from '../../../components/RichContent';
import { notesApi, type PersonalNoteHubItem } from '../../../shared/api/notes';
import { masteryApi } from '../api';
import { cleanKnowledgeTitle } from '../graph/clusterNaming';
import { getClusterColor } from '../graph/constellationRenderer';

const STAGE_BADGE: Record<KpLightingStage, { label: string; cls: string }> = {
  unlearned: { label: '未学习', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  read: { label: '已阅读讲义', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  skimmed: { label: '已看刷题目', cls: 'bg-violet-50 text-violet-700 border-violet-200' },
  practiced: { label: '已正式练习', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  basic_mastery: { label: '基本掌握', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  proficient: { label: '熟练掌握', cls: 'bg-emerald-600 text-white border-emerald-600' },
};

const REL_LABELS: Record<KpRelationType, string> = {
  prerequisite: '前置知识',
  followup: '后续知识',
  related: '同类相关',
  confusable: '易混淆对比',
  cross_chapter: '跨章关联',
};

interface KpDetailDrawerProps {
  courseId: string;
  courseName: string;
  node: KpGraphNode | null;
  community?: KpGraphCommunity | null;
  isBridgeNode?: boolean;
  allNodes: KpGraphNode[];
  edges: KpGraphEdge[];
  isAdmin?: boolean;
  onClose: () => void;
  onFocusNode: (kpId: string) => void;
  onFocusCommunity?: (communityId: string) => void;
  onJumpToChapter: (chapterId: string) => void;
  onJumpToDrill: (params: { kpId?: string; chapterId?: string; mode?: 'normal' | 'skim' }) => void;
  onJumpToMistakes: () => void;
  onJumpToMemorize?: () => void;
  onAddToTodayPlan?: (node: KpGraphNode) => void;
  onAskAiTeacher: (node: KpGraphNode) => void;
  onRefreshGraph: () => Promise<void> | void;
}

export const KpDetailDrawer: React.FC<KpDetailDrawerProps> = ({
  courseId,
  courseName,
  node,
  community,
  isBridgeNode = false,
  allNodes,
  edges,
  isAdmin = false,
  onClose,
  onFocusNode,
  onFocusCommunity,
  onJumpToChapter,
  onJumpToDrill,
  onJumpToMistakes,
  onJumpToMemorize,
  onAddToTodayPlan,
  onAskAiTeacher,
  onRefreshGraph,
}) => {
  const [markingRead, setMarkingRead] = useState(false);
  const [readDoneMsg, setReadDoneMsg] = useState('');

  // Personal notes for this KP (direct KP note + question notes linked to this KP)
  const [kpNoteLoading, setKpNoteLoading] = useState(false);
  const [kpNoteMarkdown, setKpNoteMarkdown] = useState('');
  const [kpNoteDraft, setKpNoteDraft] = useState('');
  const [kpNoteEditing, setKpNoteEditing] = useState(false);
  const [kpNoteSaving, setKpNoteSaving] = useState(false);
  const [linkedQuestionNotes, setLinkedQuestionNotes] = useState<PersonalNoteHubItem[]>([]);

  useEffect(() => {
    if (!node) return;
    let cancelled = false;
    setKpNoteLoading(true);
    setKpNoteEditing(false);
    Promise.all([
      notesApi.getBookmarkItem('kp', node.id).catch(() => null),
      notesApi.queryMyNotesHub({ courseId, kpId: node.id, hasNoteOnly: true }).catch(() => null),
    ])
      .then(([directRes, hubRes]) => {
        if (cancelled) return;
        const directMd = directRes?.item?.noteMarkdown || '';
        setKpNoteMarkdown(directMd);
        setKpNoteDraft(directMd);
        const qNotes = (hubRes?.items || []).filter(
          (item) => !(item.targetType === 'kp' && item.targetId === node.id) && item.noteMarkdown.trim().length > 0
        );
        setLinkedQuestionNotes(qNotes);
      })
      .finally(() => {
        if (!cancelled) setKpNoteLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [node?.id, courseId]);

  const handleSaveKpNote = async () => {
    if (!node) return;
    setKpNoteSaving(true);
    try {
      const res = await notesApi.upsertBookmark({
        courseId,
        targetType: 'kp',
        targetId: node.id,
        noteMarkdown: kpNoteDraft,
        mode: 'replace',
        confirmClear: kpNoteDraft.trim() === '' && kpNoteMarkdown.trim() !== '',
      });
      const saved = res.noteMarkdown ?? kpNoteDraft;
      setKpNoteMarkdown(saved);
      setKpNoteDraft(saved);
      setKpNoteEditing(false);
    } finally {
      setKpNoteSaving(false);
    }
  };

  // Admin relation editor state
  const [relEditorOpen, setRelEditorOpen] = useState(false);
  const [relTargetId, setRelTargetId] = useState('');
  const [relDirection, setRelDirection] = useState<'outgoing' | 'incoming'>('outgoing');
  const [relType, setRelType] = useState<KpRelationType>('prerequisite');
  const [relDesc, setRelDesc] = useState('');
  const [relBusy, setRelBusy] = useState(false);

  const nodeMap = useMemo(() => new Map(allNodes.map((n) => [n.id, n])), [allNodes]);

  const neighborGroups = useMemo(() => {
    if (!node) return { prerequisites: [], followups: [], confusables: [], related: [], allEdges: [] as KpGraphEdge[] };
    const prerequisites: Array<{ edge: KpGraphEdge; other: KpGraphNode }> = [];
    const followups: Array<{ edge: KpGraphEdge; other: KpGraphNode }> = [];
    const confusables: Array<{ edge: KpGraphEdge; other: KpGraphNode }> = [];
    const related: Array<{ edge: KpGraphEdge; other: KpGraphNode }> = [];
    const allEdges: KpGraphEdge[] = [];

    for (const e of edges) {
      if (e.sourceKpId !== node.id && e.targetKpId !== node.id) continue;
      allEdges.push(e);
      if (e.targetKpId === node.id && e.relationType === 'prerequisite') {
        const s = nodeMap.get(e.sourceKpId);
        if (s) prerequisites.push({ edge: e, other: s });
      } else if (e.sourceKpId === node.id && e.relationType === 'prerequisite') {
        const t = nodeMap.get(e.targetKpId);
        if (t) followups.push({ edge: e, other: t });
      } else {
        const otherId = e.sourceKpId === node.id ? e.targetKpId : e.sourceKpId;
        const o = nodeMap.get(otherId);
        if (!o) continue;
        if (e.relationType === 'confusable') confusables.push({ edge: e, other: o });
        else related.push({ edge: e, other: o });
      }
    }
    return { prerequisites, followups, confusables, related, allEdges };
  }, [node, edges, nodeMap]);

  if (!node) return null;

  const stageMeta = STAGE_BADGE[node.lightingStage] || STAGE_BADGE.unlearned;

  const handleMarkGuideRead = async () => {
    setMarkingRead(true);
    setReadDoneMsg('');
    try {
      await masteryApi.recordKpLearningEvent(node.id, 'guide_read', node.chapterId || '');
      setReadDoneMsg('已记录本考点讲义阅读，节点已点亮（不会虚增掌握率）');
      await onRefreshGraph();
    } finally {
      setMarkingRead(false);
    }
  };

  const handleCreateRelation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!relTargetId) return;
    setRelBusy(true);
    try {
      const sourceKpId = relDirection === 'outgoing' ? node.id : relTargetId;
      const targetKpId = relDirection === 'outgoing' ? relTargetId : node.id;
      await masteryApi.createRelation(courseId, {
        sourceKpId,
        targetKpId,
        relationType: relType,
        description: relDesc.trim(),
      });
      setRelTargetId('');
      setRelDesc('');
      await onRefreshGraph();
    } finally {
      setRelBusy(false);
    }
  };

  const handleConfirmEdge = async (edgeId: string) => {
    setRelBusy(true);
    try {
      await masteryApi.updateRelation(edgeId, { reviewStatus: 'confirmed' });
      await onRefreshGraph();
    } finally {
      setRelBusy(false);
    }
  };

  const handleDeleteEdge = async (edgeId: string) => {
    setRelBusy(true);
    try {
      await masteryApi.deleteRelation(edgeId);
      await onRefreshGraph();
    } finally {
      setRelBusy(false);
    }
  };

  return (
    <div
      data-testid="kp-detail-drawer"
      className="fixed inset-x-0 bottom-0 z-40 max-h-[80vh] lg:static lg:z-auto lg:max-h-[720px] lg:w-[370px] shrink-0 flex flex-col rounded-t-2xl lg:rounded-2xl border border-slate-200 bg-white shadow-2xl lg:shadow-xs overflow-hidden dark:border-slate-800 dark:bg-slate-900"
    >
      {/* Mobile Bottom-Sheet Drag Handle */}
      <div className="flex justify-center pt-2 pb-0.5 lg:hidden bg-slate-50/90 dark:bg-slate-900">
        <div className="h-1 w-10 rounded-full bg-slate-300 dark:bg-slate-700" />
      </div>

      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-slate-100 bg-slate-50/90 px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {community && (
              <button
                type="button"
                onClick={() => onFocusCommunity?.(community.communityId)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold text-white hover:opacity-90"
                style={{ backgroundColor: getClusterColor(community.colorIndex).hex }}
                title="点击聚焦整个知识主题"
              >
                {isAdmin ? `#${community.index} ` : ''}
                {community.label}
              </button>
            )}
            {isAdmin && isBridgeNode && (
              <span className="rounded-md bg-cyan-50 border border-cyan-200 px-1.5 py-0.5 text-[10px] font-bold text-cyan-800">
                桥接节点
              </span>
            )}
            {node.isMustExam && (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                <Star className="h-3 w-3 fill-amber-500 text-amber-500" /> 必考点
              </span>
            )}
            {node.isHighFreq && !node.isMustExam && (
              <span className="rounded-md bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700">高频考点</span>
            )}
            <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${stageMeta.cls}`}>
              {stageMeta.label}
            </span>
            {node.needsReview && (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-orange-100 px-1.5 py-0.5 text-[10px] font-bold text-orange-800">
                <Clock className="h-3 w-3" /> 待复习
              </span>
            )}
            {node.isWeak && (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-700">
                <AlertTriangle className="h-3 w-3" /> 薄弱
              </span>
            )}
          </div>
          <h3 data-testid="kp-detail-title" className="text-base font-extrabold text-slate-900 dark:text-white leading-snug">
            {cleanKnowledgeTitle(node.name)}
          </h3>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            {courseName}
            {node.chapterTitle && node.chapterTitle !== '待归类知识点' ? ` · ${node.chapterTitle}` : ''}
            {node.textbookRef ? ` · ${node.textbookRef}` : ''}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
          title="关闭详情"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
        {readDoneMsg && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] font-medium text-emerald-800">
            {readDoneMsg}
          </div>
        )}

        {/* Metrics & Mastery Basis */}
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-bold text-slate-700">有效掌握度</span>
            <span className="text-base font-extrabold text-indigo-700">{node.masteryLevel}%</span>
          </div>
          <div className="h-2 w-full rounded-full bg-slate-200 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                node.masteryLevel >= 80 ? 'bg-emerald-500' : node.masteryLevel >= 60 ? 'bg-indigo-500' : 'bg-amber-500'
              }`}
              style={{ width: `${Math.min(100, node.masteryLevel)}%` }}
            />
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-center pt-1">
            <div className="rounded-lg bg-white border border-slate-100 py-1.5">
              <div className="font-extrabold text-slate-800">
                {node.distinctQuestionsPracticed}/{node.linkedQuestionCount}
              </div>
              <div className="text-[10px] text-slate-400">已练/关联题</div>
            </div>
            <div className="rounded-lg bg-white border border-slate-100 py-1.5">
              <div className="font-extrabold text-sky-700">
                {node.distinctQuestionsPracticed > 0 ? `${node.accuracyRate}%` : '--'}
              </div>
              <div className="text-[10px] text-slate-400">做题正确率</div>
            </div>
            <div className="rounded-lg bg-white border border-slate-100 py-1.5">
              <div className={`font-extrabold ${node.activeMistakeCount > 0 ? 'text-rose-600' : 'text-slate-700'}`}>
                {node.activeMistakeCount}
              </div>
              <div className="text-[10px] text-slate-400">活跃错题</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 pt-1 border-t border-slate-200/70">
            <span>看刷题数：<strong className="text-violet-700">{node.skimmedCount}</strong></span>
            <span>真题数：<strong className="text-amber-700">{node.pastExamCount}</strong></span>
            <span>阅读/背诵：<strong className="text-sky-700">{node.readCount + node.memorizeCount}</strong></span>
          </div>
          {node.masteryExplanation && (
            <div className="text-[11px] text-slate-500 leading-relaxed bg-white rounded-lg px-2.5 py-1.5 border border-slate-100">
              <strong>掌握率依据：</strong>
              {node.masteryExplanation}
            </div>
          )}
          {(node.lastPracticedAt || node.nextReviewAt) && (
            <div className="flex flex-wrap justify-between gap-1 text-[10px] text-slate-400">
              {node.lastPracticedAt && <span>最近复习：{node.lastPracticedAt.slice(0, 10)}</span>}
              {node.nextReviewAt && <span className="text-orange-600">下次复测：{node.nextReviewAt.slice(0, 10)}</span>}
            </div>
          )}
        </div>

        {/* Core Concept & Formulas */}
        {(node.summary || node.formulas) && (
          <div className="space-y-2">
            {node.summary && (
              <div>
                <div className="font-bold text-slate-700 mb-1">核心概念摘要</div>
                <p className="text-slate-600 leading-relaxed">{node.summary}</p>
              </div>
            )}
            {node.formulas && (
              <div className="rounded-xl border border-indigo-100 bg-indigo-50/40 p-2.5">
                <div className="font-bold text-indigo-800 mb-1">关键公式</div>
                <RichContent content={node.formulas} className="text-xs" />
              </div>
            )}
          </div>
        )}

        {/* Direct Action Buttons (Section 8) */}
        <div className="space-y-2">
          <div className="font-bold text-slate-700">直接进入复习（建议：{node.suggestedAction}）</div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              data-testid="kp-action-drill"
              onClick={() => onJumpToDrill({ kpId: node.id, chapterId: node.chapterId || undefined, mode: 'normal' })}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700"
            >
              <Target className="h-3.5 w-3.5" /> 专项刷题
            </button>
            <button
              type="button"
              data-testid="kp-action-skim"
              onClick={() => onJumpToDrill({ kpId: node.id, chapterId: node.chapterId || undefined, mode: 'skim' })}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700"
            >
              <Eye className="h-3.5 w-3.5" /> 快速看刷
            </button>
            {neighborGroups.prerequisites.some(
              (p) => p.other.lightingStage !== 'proficient' && p.other.lightingStage !== 'basic_mastery'
            ) && (
              <button
                type="button"
                data-testid="kp-action-prereq"
                onClick={() => {
                  const nextPrereq =
                    neighborGroups.prerequisites.find(
                      (p) => p.other.lightingStage !== 'proficient' && p.other.lightingStage !== 'basic_mastery'
                    ) || neighborGroups.prerequisites[0];
                  if (nextPrereq) onFocusNode(nextPrereq.other.id);
                }}
                className="col-span-2 inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800 hover:bg-amber-100"
              >
                <GitBranch className="h-3.5 w-3.5" /> 前置知识补习（先攻克：
                {(
                  neighborGroups.prerequisites.find(
                    (p) => p.other.lightingStage !== 'proficient' && p.other.lightingStage !== 'basic_mastery'
                  ) || neighborGroups.prerequisites[0]
                )?.other.name}
                ）
              </button>
            )}
            {node.chapterId && (
              <button
                type="button"
                data-testid="kp-action-guide"
                onClick={() => onJumpToChapter(node.chapterId!)}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <BookOpen className="h-3.5 w-3.5 text-sky-600" /> 查看章节精讲
              </button>
            )}
            <button
              type="button"
              data-testid="kp-action-mark-read"
              disabled={markingRead}
              onClick={() => void handleMarkGuideRead()}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-800 hover:bg-sky-100 disabled:opacity-50"
            >
              {markingRead ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
              已读本考点讲义
            </button>
            <button
              type="button"
              data-testid="kp-action-mistakes"
              onClick={onJumpToMistakes}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100"
            >
              <RotateCcw className="h-3.5 w-3.5" /> 复测错题 ({node.activeMistakeCount})
            </button>
            {onJumpToMemorize && (
              <button
                type="button"
                onClick={onJumpToMemorize}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-violet-200 bg-violet-50 px-3 py-2 text-xs font-semibold text-violet-700 hover:bg-violet-100"
              >
                <Brain className="h-3.5 w-3.5" /> 背诵知识点
              </button>
            )}
            <button
              type="button"
              data-testid="kp-action-ask-ai"
              onClick={() => onAskAiTeacher(node)}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-bold text-indigo-700 hover:bg-indigo-100"
            >
              <MessageSquareText className="h-3.5 w-3.5" /> 询问 AI 老师
            </button>
            {onAddToTodayPlan && (
              <button
                type="button"
                onClick={() => onAddToTodayPlan(node)}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100"
              >
                <CalendarPlus className="h-3.5 w-3.5" /> 加入今日计划
              </button>
            )}
          </div>
        </div>

        {/* Personal Notes Section (Per-User Isolated KP & Related Question Notes) */}
        <div
          data-testid="kp-personal-notes-section"
          className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800"
        >
          <div className="flex items-center justify-between">
            <span className="font-bold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5">
              <NotebookPen className="h-3.5 w-3.5 text-indigo-600" /> 个人笔记
            </span>
            <button
              type="button"
              onClick={() => setKpNoteEditing((v) => !v)}
              className="text-[11px] font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
            >
              {kpNoteEditing ? '取消编辑' : kpNoteMarkdown.trim() ? '编辑笔记' : '+ 写笔记'}
            </button>
          </div>

          {kpNoteLoading ? (
            <div className="text-[11px] text-slate-400">加载个人笔记中...</div>
          ) : kpNoteEditing ? (
            <div className="space-y-2">
              <textarea
                rows={4}
                value={kpNoteDraft}
                onChange={(e) => setKpNoteDraft(e.target.value)}
                placeholder="记录本考点的易错点、口诀或推导步骤（支持 Markdown 与公式）..."
                className="w-full rounded-xl border border-slate-200 bg-white p-2.5 text-xs text-slate-800 focus:border-indigo-400 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
              <button
                type="button"
                disabled={kpNoteSaving}
                onClick={() => void handleSaveKpNote()}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {kpNoteSaving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                保存笔记
              </button>
            </div>
          ) : kpNoteMarkdown.trim() ? (
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-2.5 dark:border-slate-700 dark:bg-slate-800/60">
              <RichContent content={kpNoteMarkdown} className="text-xs" />
            </div>
          ) : (
            <div className="text-[11px] text-slate-400">
              暂无本考点个人笔记，点击右上角「+ 写笔记」记录复习要点。
            </div>
          )}

          {linkedQuestionNotes.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <div className="text-[10px] font-semibold text-slate-500">
                关联题目笔记 ({linkedQuestionNotes.length})
              </div>
              {linkedQuestionNotes.slice(0, 2).map((item) => (
                <div
                  key={item.id}
                  className="rounded-lg border border-slate-200/80 bg-white p-2 text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800/50 dark:text-slate-300"
                >
                  <div className="line-clamp-3 whitespace-pre-wrap">{item.noteMarkdown}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Connected Knowledge Network (Prerequisites / Followups / Confusables / Related) */}
        <div className="space-y-2.5 pt-2 border-t border-slate-100">
          <div className="flex items-center justify-between">
            <span className="font-bold text-slate-700 inline-flex items-center gap-1.5">
              <GitBranch className="h-3.5 w-3.5 text-indigo-600" /> 知识关联网络 ({neighborGroups.allEdges.length})
            </span>
            {isAdmin && (
              <button
                type="button"
                onClick={() => setRelEditorOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 hover:underline"
              >
                <Plus className="h-3 w-3" /> {relEditorOpen ? '收起关系编辑' : '编辑关系'}
              </button>
            )}
          </div>

          {(
            [
              ['前置知识（建议先掌握）', neighborGroups.prerequisites, 'bg-indigo-50 text-indigo-800 border-indigo-200'],
              ['后续知识（学完可进阶）', neighborGroups.followups, 'bg-sky-50 text-sky-800 border-sky-200'],
              ['易混淆对比知识点', neighborGroups.confusables, 'bg-rose-50 text-rose-800 border-rose-200'],
              ['同类 / 跨章关联', neighborGroups.related, 'bg-slate-50 text-slate-700 border-slate-200'],
            ] as const
          ).map(([title, list, pillCls]) =>
            list.length > 0 ? (
              <div key={title} className="space-y-1">
                <div className="text-[11px] font-semibold text-slate-500">{title}</div>
                <div className="space-y-1">
                  {list.map(({ edge, other }) => (
                    <div
                      key={edge.id}
                      className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 ${pillCls}`}
                    >
                      <button
                        type="button"
                        onClick={() => onFocusNode(other.id)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-center gap-1.5 font-bold truncate">
                          <span className="truncate">{other.name}</span>
                          <ArrowRight className="h-3 w-3 shrink-0 opacity-60" />
                        </div>
                        {edge.description && <div className="text-[10px] opacity-80 truncate">{edge.description}</div>}
                      </button>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="text-[10px] font-mono opacity-75">{other.masteryLevel}%</span>
                        {isAdmin && edge.reviewStatus === 'pending' && (
                          <button
                            type="button"
                            disabled={relBusy}
                            onClick={() => void handleConfirmEdge(edge.id)}
                            className="rounded p-1 bg-emerald-600 text-white hover:bg-emerald-700"
                            title="确认 AI 提取的关系"
                          >
                            <Check className="h-3 w-3" />
                          </button>
                        )}
                        {isAdmin && (
                          <button
                            type="button"
                            disabled={relBusy}
                            onClick={() => void handleDeleteEdge(edge.id)}
                            className="rounded p-1 opacity-60 hover:opacity-100 hover:bg-rose-100 hover:text-rose-700"
                            title="删除该关联"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null
          )}

          {neighborGroups.allEdges.length === 0 && (
            <div className="text-[11px] text-slate-400">暂无显式关联连线，可通过章节聚群或管理员编辑添加。</div>
          )}

          {/* Admin Inline Relation Creator */}
          {isAdmin && relEditorOpen && (
            <form onSubmit={handleCreateRelation} className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 space-y-2">
              <div className="font-bold text-indigo-900 flex items-center gap-1">
                <Sparkles className="h-3 w-3" /> 手动新增知识关联
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  value={relDirection}
                  onChange={(e) => setRelDirection(e.target.value as 'outgoing' | 'incoming')}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px]"
                >
                  <option value="outgoing">本节点 → 目标</option>
                  <option value="incoming">目标 → 本节点</option>
                </select>
                <select
                  value={relType}
                  onChange={(e) => setRelType(e.target.value as KpRelationType)}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px]"
                >
                  {Object.entries(REL_LABELS).map(([k, lbl]) => (
                    <option key={k} value={k}>
                      {lbl}
                    </option>
                  ))}
                </select>
              </div>
              <select
                required
                value={relTargetId}
                onChange={(e) => setRelTargetId(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px]"
              >
                <option value="">选择关联知识点...</option>
                {allNodes
                  .filter((n) => n.id !== node.id)
                  .map((n) => (
                    <option key={n.id} value={n.id}>
                      [{n.chapterTitle}] {n.name}
                    </option>
                  ))}
              </select>
              <input
                type="text"
                value={relDesc}
                onChange={(e) => setRelDesc(e.target.value)}
                placeholder="关系说明（选填，如：子网划分是 CIDR 聚合的前置）"
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px]"
              />
              <button
                type="submit"
                disabled={relBusy || !relTargetId}
                className="w-full rounded-lg bg-indigo-600 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {relBusy ? '保存中...' : '确认添加关系'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
