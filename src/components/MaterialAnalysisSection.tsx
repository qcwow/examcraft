import React from 'react';
import type { SubQuestionDef } from '../types';
import { RichContent } from './RichContent';

export function parseMaterialAnswers(
  raw: string,
  subQuestions: SubQuestionDef[]
): { map: Record<string, string>; legacyText: string } {
  const trimmed = (raw || '').trim();
  const emptyMap: Record<string, string> = {};
  for (const sq of subQuestions) emptyMap[sq.id] = '';

  if (!trimmed) return { map: emptyMap, legacyText: '' };
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = { ...emptyMap };
        for (const sq of subQuestions) {
          out[sq.id] = typeof parsed[sq.id] === 'string' ? (parsed[sq.id] as string) : '';
        }
        return { map: out, legacyText: '' };
      }
    } catch {
      // fall through to legacy plain text
    }
  }
  return { map: emptyMap, legacyText: trimmed };
}

export function serializeMaterialAnswers(map: Record<string, string>): string {
  return JSON.stringify(map);
}

interface MaterialAnalysisInputProps {
  subQuestions: SubQuestionDef[];
  rawValue: string;
  disabled?: boolean;
  onChange: (nextRawJson: string, nextMap: Record<string, string>) => void;
}

export const MaterialAnalysisInput: React.FC<MaterialAnalysisInputProps> = ({
  subQuestions,
  rawValue,
  disabled = false,
  onChange,
}) => {
  const { map, legacyText } = parseMaterialAnswers(rawValue, subQuestions);

  return (
    <div className="space-y-3">
      {legacyText && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs space-y-1">
          <div className="font-bold text-amber-800">历史整段作答记录（兼容展示）：</div>
          <RichContent content={legacyText} />
        </div>
      )}
      {subQuestions.map((sq, idx) => (
        <div key={sq.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-2">
          <div className="flex items-start justify-between gap-2 text-xs">
            <div className="font-bold text-slate-900 leading-relaxed">
              第({idx + 1})问：{sq.prompt}
            </div>
            <span className="shrink-0 rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-bold text-indigo-700">
              {sq.score} 分
            </span>
          </div>
          {disabled ? (
            <div className="rounded-xl border border-slate-200 bg-white p-3 text-xs">
              <div className="text-[11px] text-slate-400 mb-1">你的作答：</div>
              <RichContent content={map[sq.id]?.trim() || (legacyText ? '（见上方历史整段作答）' : '（未作答）')} />
            </div>
          ) : (
            <textarea
              rows={4}
              value={map[sq.id] || ''}
              onChange={(e) => {
                const nextMap = { ...map, [sq.id]: e.target.value };
                onChange(serializeMaterialAnswers(nextMap), nextMap);
              }}
              placeholder={`请针对第(${idx + 1})问作答（建议结构：核心原理/观点 + 结合材料分析 + 总结）...`}
              className="w-full rounded-xl border border-slate-300 bg-white p-3 text-xs leading-relaxed focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
          )}
        </div>
      ))}
    </div>
  );
};

interface MaterialSubScoresViewProps {
  subQuestions: SubQuestionDef[];
  subScores?: Array<{ subId: string; prompt: string; earned: number; max: number; comment: string }>;
  showReferenceAnswers?: boolean;
}

export const MaterialSubScoresView: React.FC<MaterialSubScoresViewProps> = ({
  subQuestions,
  subScores = [],
  showReferenceAnswers = true,
}) => {
  if (subQuestions.length === 0 && subScores.length === 0) return null;
  const scoreMap = new Map(subScores.map((s) => [s.subId, s]));

  return (
    <div className="space-y-2.5">
      {subQuestions.map((sq, idx) => {
        const sc = scoreMap.get(sq.id);
        return (
          <div key={sq.id} className="rounded-xl border border-slate-200 bg-white p-3.5 text-xs space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="font-bold text-slate-900">
                第({idx + 1})问：{sq.prompt}
              </div>
              {sc ? (
                <span className="shrink-0 rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 font-extrabold text-indigo-700">
                  {sc.earned} / {sc.max} 分
                </span>
              ) : (
                <span className="shrink-0 rounded-md bg-slate-100 px-2 py-0.5 font-semibold text-slate-600">
                  满分 {sq.score} 分
                </span>
              )}
            </div>

            {sc?.comment && (
              <div className="rounded-lg bg-indigo-50/60 border border-indigo-100 px-2.5 py-1.5 text-slate-700">
                <strong className="text-indigo-800">本问点评：</strong> {sc.comment}
              </div>
            )}

            {showReferenceAnswers && (
              <>
                <div className="rounded-lg bg-emerald-50/50 border border-emerald-100 p-2.5 space-y-1">
                  <div className="font-bold text-emerald-800">参考答案：</div>
                  <RichContent content={sq.answer} />
                </div>
                {sq.rubric && sq.rubric.length > 0 && (
                  <div className="text-[11px] text-slate-600">
                    <strong className="text-slate-700">采分点：</strong> {sq.rubric.join(' ｜ ')}
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
};
