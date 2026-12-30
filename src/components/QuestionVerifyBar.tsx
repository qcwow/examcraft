import React, { useState } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  Copy,
  Check,
  Edit3,
  SearchCheck,
  Loader2,
  X,
  Database,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { api } from '../lib/api';
import type { Question } from '../types';
import { RichContent } from './RichContent';

interface QuestionVerifyBarProps {
  question: Question;
  isAdmin?: boolean;
  hasExternalTiku?: boolean;
  onQuestionUpdated?: (updated: Question) => void;
}

export const QuestionVerifyBar: React.FC<QuestionVerifyBarProps> = ({
  question,
  isAdmin = false,
  hasExternalTiku = false,
  onQuestionUpdated,
}) => {
  const [copied, setCopied] = useState(false);
  const [checking, setChecking] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResult, setLookupResult] = useState<string>('');
  const [error, setError] = useState('');
  const [showNote, setShowNote] = useState(false);

  // Manual correction modal
  const [editOpen, setEditOpen] = useState(false);
  const [answerInput, setAnswerInput] = useState(question.answer || '');
  const [noteInput, setNoteInput] = useState('已在大学搜题酱/教材习题全解核验');
  const [regenExp, setRegenExp] = useState(true);
  const [savingEdit, setSavingEdit] = useState(false);

  const status = question.verifiedStatus || 'unverified';

  const handleCopy = async () => {
    const cleanStem = question.stem.replace(/\$+/g, '');
    const opts = question.options.length > 0 ? `\n${question.options.join('\n')}` : '';
    const text = `${cleanStem}${opts}`.trim();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleCrossCheck = async () => {
    setChecking(true);
    setError('');
    try {
      const res = await api.post<{ question: Question }>(`/api/questions/${question.id}/cross-check`);
      onQuestionUpdated?.(res.question);
      setShowNote(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const handleExternalLookup = async () => {
    setLookupLoading(true);
    setError('');
    try {
      const res = await api.post<{ result: unknown }>(`/api/questions/${question.id}/external-lookup`);
      setLookupResult(typeof res.result === 'string' ? res.result : JSON.stringify(res.result, null, 2));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLookupLoading(false);
    }
  };

  const handleSaveVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!answerInput.trim()) return;
    setSavingEdit(true);
    setError('');
    try {
      const updated = await api.put<Question>(`/api/questions/${question.id}/verify`, {
        answer: answerInput.trim(),
        verifyNote: noteInput.trim(),
        regenerateExplanation: regenExp,
      });
      onQuestionUpdated?.(updated);
      setEditOpen(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div className="no-print rounded-xl border border-slate-200 bg-slate-50/90 px-3.5 py-2.5 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Status Badge */}
        <div className="flex items-center gap-2">
          {status === 'human_verified' && (
            <span className="inline-flex items-center gap-1 rounded-md bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
              <ShieldCheck className="h-3.5 w-3.5" /> 人工/搜题已核验
            </span>
          )}
          {status === 'ai_consistent' && (
            <span className="inline-flex items-center gap-1 rounded-md bg-teal-100 px-2 py-0.5 text-[11px] font-bold text-teal-800">
              <ShieldCheck className="h-3.5 w-3.5" /> AI 双重验算一致
            </span>
          )}
          {status === 'ai_conflict' && (
            <span className="inline-flex items-center gap-1 rounded-md bg-rose-100 px-2 py-0.5 text-[11px] font-bold text-rose-800">
              <ShieldAlert className="h-3.5 w-3.5" /> 验算有分歧·建议搜题核对
            </span>
          )}
          {status === 'unverified' && (
            <span className="inline-flex items-center gap-1 rounded-md bg-slate-200/80 px-2 py-0.5 text-[11px] font-medium text-slate-600">
              待核验（谨防 AI 偶发算错）
            </span>
          )}

          {question.verifyNote && (
            <button
              type="button"
              onClick={() => setShowNote((v) => !v)}
              className="inline-flex items-center gap-0.5 text-[11px] font-medium text-indigo-600 hover:underline"
            >
              {showNote ? (
                <>
                  收起核验详情 <ChevronUp className="h-3 w-3" />
                </>
              ) : (
                <>
                  查看核验记录 <ChevronDown className="h-3 w-3" />
                </>
              )}
            </button>
          )}
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
            title="复制纯文本题干与选项，方便在大学搜题酱插件或 App 里一键搜原题"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
            {copied ? '已复制题干' : '复制去搜题酱'}
          </button>

          <button
            type="button"
            onClick={handleCrossCheck}
            disabled={checking}
            className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
            title="隐藏原答案让 AI 从零独立盲测重算一遍，自动比对是否一致"
          >
            {checking ? <Loader2 className="h-3 w-3 animate-spin" /> : <SearchCheck className="h-3 w-3" />}
            {checking ? '盲测验算中...' : 'AI 独立复核'}
          </button>

          {hasExternalTiku && (
            <button
              type="button"
              onClick={handleExternalLookup}
              disabled={lookupLoading}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-[11px] font-semibold text-sky-700 hover:bg-sky-100 disabled:opacity-50"
            >
              {lookupLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Database className="h-3 w-3" />}
              外部题库核验
            </button>
          )}

          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                setAnswerInput(question.answer || '');
                setEditOpen(true);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-100"
              title="在搜题酱/课本答案查到正确答案后，直接修正标准答案并让 AI 重写解析"
            >
              <Edit3 className="h-3 w-3" /> 修正答案
            </button>
          )}
        </div>
      </div>

      {error && <div className="text-xs text-rose-600">{error}</div>}

      {showNote && question.verifyNote && (
        <div className="rounded-lg border border-slate-200 bg-white p-3 text-xs">
          <RichContent content={question.verifyNote} />
        </div>
      )}

      {lookupResult && (
        <div className="rounded-lg border border-sky-200 bg-white p-3 text-xs">
          <div className="font-bold text-sky-800 mb-1">外部题库接口返回结果：</div>
          <pre className="whitespace-pre-wrap font-mono text-[11px] text-slate-700 max-h-48 overflow-y-auto">
            {lookupResult}
          </pre>
        </div>
      )}

      {/* Manual Answer Correction Modal */}
      {editOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
              <h3 className="text-sm font-bold text-slate-900">核验并修正标准答案</h3>
              <button onClick={() => setEditOpen(false)} className="text-slate-400 hover:text-slate-600">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleSaveVerify} className="p-5 space-y-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  核验后的正确答案（单选填如 B，多选填如 ABC，大题填完整结论/步骤）
                </label>
                <textarea
                  rows={3}
                  required
                  value={answerInput}
                  onChange={(e) => setAnswerInput(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm font-mono focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">核验来源备注</label>
                <input
                  type="text"
                  value={noteInput}
                  onChange={(e) => setNoteInput(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={regenExp}
                  onChange={(e) => setRegenExp(e.target.checked)}
                  className="rounded border-slate-300 text-indigo-600"
                />
                保存同时让 AI 严格依据这个正确答案重新推导解析
              </label>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditOpen(false)}
                  className="rounded-xl px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {savingEdit && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {savingEdit ? '保存并重写解析中...' : '保存并标为「已核验」'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
