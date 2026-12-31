import React, { useState } from 'react';
import { Check, Edit3, Eye, Play, Sparkles, Target, X } from 'lucide-react';
import type { KpGraphCommunity, KpGraphNode } from '../../../shared/types';
import { masteryApi } from '../api';
import { getClusterColor, STAGE_COLORS } from '../graph/constellationRenderer';

interface ClusterSummaryDrawerProps {
  courseId: string;
  community: KpGraphCommunity | null;
  members: KpGraphNode[];
  clusteringMethod: 'louvain' | 'chapter_fallback';
  isAdmin: boolean;
  onClose: () => void;
  onSelectNode: (kpId: string) => void;
  onJumpToDrill: (params: { kpId?: string; chapterId?: string; mode?: 'normal' | 'skim' }) => void;
  onClusterLabelSaved: (labels: Record<string, string>) => void;
}

export const ClusterSummaryDrawer: React.FC<ClusterSummaryDrawerProps> = ({
  courseId,
  community,
  members,
  clusteringMethod,
  isAdmin,
  onClose,
  onSelectNode,
  onJumpToDrill,
  onClusterLabelSaved,
}) => {
  const [editing, setEditing] = useState(false);
  const [draftLabel, setDraftLabel] = useState('');
  const [saving, setSaving] = useState(false);

  if (!community) return null;

  const pal = getClusterColor(community.colorIndex);
  const unmastered = members.filter(
    (m) => m.lightingStage !== 'proficient' && m.lightingStage !== 'basic_mastery'
  );
  const firstPriorityKp =
    unmastered.find((m) => m.isWeak) ||
    unmastered.find((m) => m.isMustExam) ||
    unmastered[0] ||
    members[0];

  const litPct = community.totalKps > 0 ? Math.round((community.litKps / community.totalKps) * 100) : 0;

  const handleSaveLabel = async () => {
    setSaving(true);
    try {
      const res = await masteryApi.saveClusterLabel(courseId, community.communityId, draftLabel);
      onClusterLabelSaved(res.customClusterLabels);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-testid="cluster-summary-drawer"
      className="fixed inset-x-0 bottom-0 z-40 max-h-[76vh] overflow-y-auto rounded-t-3xl border-t border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900 lg:static lg:z-10 lg:w-[350px] lg:shrink-0 lg:max-h-full lg:rounded-2xl lg:border"
    >
      <div className="sticky top-0 z-10 flex items-start justify-between gap-2 border-b border-slate-100 bg-white/95 px-4 py-3.5 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold text-white"
              style={{ backgroundColor: pal.hex }}
            >
              聚类 #{community.index}
            </span>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {clusteringMethod === 'louvain' ? 'Louvain 关系社区' : '章节分组'}
            </span>
          </div>

          {editing ? (
            <div className="flex items-center gap-1.5 pt-1">
              <input
                type="text"
                value={draftLabel}
                onChange={(e) => setDraftLabel(e.target.value)}
                placeholder="输入自定义聚类名称"
                className="flex-1 rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-xs text-slate-900 dark:border-indigo-700 dark:bg-slate-800 dark:text-slate-100"
              />
              <button
                type="button"
                disabled={saving}
                onClick={handleSaveLabel}
                className="rounded-lg bg-indigo-600 p-1.5 text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100 dark:border-slate-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <h3 className="text-base font-extrabold text-slate-900 dark:text-white truncate">
                {community.label}
              </h3>
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setDraftLabel(community.customLabel || community.label);
                    setEditing(true);
                  }}
                  className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 dark:hover:bg-slate-800"
                  title="管理员重命名聚类"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
          title="退出聚类聚焦"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-4 p-4 text-xs">
        {/* Progress Overview */}
        <div className="rounded-xl border border-slate-100 bg-slate-50/80 p-3 space-y-2.5 dark:border-slate-800 dark:bg-slate-800/50">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-slate-700 dark:text-slate-200">聚类点亮与掌握进度</span>
            <span className="font-extrabold" style={{ color: pal.hex }}>
              已点亮 {community.litKps}/{community.totalKps}（{litPct}%）
            </span>
          </div>
          <div className="h-2 w-full rounded-full bg-slate-200 overflow-hidden dark:bg-slate-700">
            <div className="h-full rounded-full transition-all" style={{ width: `${litPct}%`, backgroundColor: pal.hex }} />
          </div>
          <div className="grid grid-cols-4 gap-1.5 text-center pt-0.5">
            <div className="rounded-lg bg-white p-1.5 dark:bg-slate-900">
              <div className="text-sm font-extrabold text-amber-600">{community.mustExamCount}</div>
              <div className="text-[10px] text-slate-500">必考点</div>
            </div>
            <div className="rounded-lg bg-white p-1.5 dark:bg-slate-900">
              <div className="text-sm font-extrabold text-emerald-600">{community.masteredKps}</div>
              <div className="text-[10px] text-slate-500">已掌握</div>
            </div>
            <div className="rounded-lg bg-white p-1.5 dark:bg-slate-900">
              <div className="text-sm font-extrabold text-rose-600">{community.weakCount}</div>
              <div className="text-[10px] text-slate-500">薄弱点</div>
            </div>
            <div className="rounded-lg bg-white p-1.5 dark:bg-slate-900">
              <div className="text-sm font-extrabold text-indigo-600">{community.avgMastery}%</div>
              <div className="text-[10px] text-slate-500">平均掌握</div>
            </div>
          </div>
        </div>

        {/* Direct Cluster Training Actions */}
        {firstPriorityKp && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onJumpToDrill({ kpId: firstPriorityKp.id, mode: 'normal' })}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700"
            >
              <Target className="h-3.5 w-3.5" /> 专项训练本聚类
            </button>
            <button
              type="button"
              onClick={() => onJumpToDrill({ kpId: firstPriorityKp.id, mode: 'skim' })}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700"
            >
              <Eye className="h-3.5 w-3.5" /> 快速看刷本聚类
            </button>
          </div>
        )}

        {/* Unmastered Key KPs */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between font-bold text-slate-700 dark:text-slate-200">
            <span className="inline-flex items-center gap-1">
              <Sparkles className="h-3.5 w-3.5 text-amber-500" />
              尚未掌握的关键知识点 ({unmastered.length})
            </span>
          </div>
          {unmastered.length === 0 ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-[11px] font-semibold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
              本聚类内全部知识点已达标，考前速览保持手感即可！
            </div>
          ) : (
            <div className="space-y-1.5">
              {unmastered.map((kp) => (
                <button
                  key={kp.id}
                  type="button"
                  onClick={() => onSelectNode(kp.id)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-left hover:border-indigo-300 hover:bg-indigo-50/40 dark:border-slate-700 dark:bg-slate-800/60"
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-slate-800 dark:text-slate-100">
                      {kp.isMustExam ? '★ ' : ''}
                      {kp.name}
                    </div>
                    <div className="text-[10px] text-slate-400">
                      {STAGE_COLORS[kp.lightingStage]?.label} · 掌握 {kp.masteryLevel}% · {kp.linkedQuestionCount} 题
                    </div>
                  </div>
                  <Play className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                </button>
              ))}
            </div>
          )}
        </div>

        {/* All Members in Cluster */}
        <div className="space-y-1.5">
          <div className="font-bold text-slate-600 dark:text-slate-300">聚类全部节点 ({members.length})</div>
          <div className="flex flex-wrap gap-1.5">
            {members.map((kp) => (
              <button
                key={kp.id}
                type="button"
                onClick={() => onSelectNode(kp.id)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:text-indigo-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                {kp.name}
                <span className="ml-1 text-[10px] text-slate-400">{kp.masteryLevel}%</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
