import React, { useEffect, useState } from 'react';
import { BookMarked, GitBranch, HelpCircle, Lightbulb, Sparkles, Wand2 } from 'lucide-react';
import { useAiPageContext } from '../context/PageContextProvider';
import type { TeachingMode } from '../../../shared/types';

interface PopoverState {
  text: string;
  x: number;
  y: number;
  questionId: string | null;
}

const SELECTION_ACTIONS: Array<{
  id: string;
  label: string;
  prompt: string;
  mode: TeachingMode;
  autoSend: boolean;
  icon: React.FC<{ className?: string }>;
}> = [
  { id: 'ask', label: '询问AI', prompt: '', mode: 'auto', autoSend: false, icon: Sparkles },
  { id: 'explain', label: '解释这一步', prompt: '请重点解释我选中的这一步是什么意思，为什么这样写？', mode: 'detailed', autoSend: true, icon: HelpCircle },
  { id: 'derive', label: '详细推导', prompt: '请对我选中的内容进行逐步详细推导，不要跳步。', mode: 'detailed', autoSend: true, icon: Wand2 },
  { id: 'example', label: '举个例子', prompt: '请结合期末考试常见场景，给我举一个直观的具体例子说明选中内容。', mode: 'detailed', autoSend: true, icon: Lightbulb },
  { id: 'diagram', label: '画图解释', prompt: '请用清晰的流程图、结构图或对比表格帮我图解选中的内容。', mode: 'diagram', autoSend: true, icon: GitBranch },
  { id: 'note', label: '加入笔记', prompt: '请帮我把选中的核心考点整理成精炼的复习笔记（并提示我确认保存到个人笔记）。', mode: 'detailed', autoSend: true, icon: BookMarked },
];

function findQuestionIdFromNode(node: Node | null): string | null {
  if (!node) return null;
  const el = node instanceof HTMLElement ? node : node.parentElement;
  return el?.closest('[data-qid]')?.getAttribute('data-qid') || null;
}

function isNodeInsideHandwritingRestrictedZone(node: Node | null): boolean {
  if (!node) return false;
  const el = node instanceof HTMLElement ? node : node.parentElement;
  if (!el) return false;
  if (el.tagName === 'CANVAS') return true;
  if (el.closest('[data-handwriting-allow-select="true"]')) return false;
  if (
    el.closest('[data-handwriting-no-select="true"]') ||
    el.closest('[data-handwriting-canvas-zone="true"]') ||
    el.closest('[data-testid="handwriting-workbench-modal"]')
  ) {
    return true;
  }
  return false;
}

export const GlobalSelectionPopover: React.FC = () => {
  const { openTeacher } = useAiPageContext();
  const [pop, setPop] = useState<PopoverState | null>(null);

  useEffect(() => {
    const handleSelectionEnd = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-global-selection-popover="true"]')) return;
      if (isNodeInsideHandwritingRestrictedZone(target)) {
        setPop(null);
        return;
      }
      if (
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable ||
        target?.closest('[data-ai-composer="true"]')
      ) {
        setPop(null);
        return;
      }

      window.setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          setPop(null);
          return;
        }
        // Guard against Safari Apple Pencil strokes leaking selection onto handwriting chrome
        if (
          isNodeInsideHandwritingRestrictedZone(sel.anchorNode) ||
          isNodeInsideHandwritingRestrictedZone(sel.focusNode)
        ) {
          setPop(null);
          return;
        }
        const text = sel.toString().trim();
        if (text.length < 2 || text.length > 900) {
          setPop(null);
          return;
        }
        const range = sel.getRangeAt(0);
        if (isNodeInsideHandwritingRestrictedZone(range.commonAncestorContainer)) {
          setPop(null);
          return;
        }
        const rect = range.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) {
          setPop(null);
          return;
        }
        const x = Math.min(Math.max(rect.left + rect.width / 2, 180), window.innerWidth - 180);
        const y = Math.max(rect.top - 10, 56);
        const detectedQuestionId =
          findQuestionIdFromNode(sel.anchorNode) ||
          findQuestionIdFromNode(sel.focusNode) ||
          findQuestionIdFromNode(range.commonAncestorContainer);
        setPop({ text, x, y, questionId: detectedQuestionId });
      }, 20);
    };

    const handleScrollOrKey = () => setPop(null);
    const handleHandwritingState = (ev: Event) => {
      const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
      if (detail?.active) setPop(null);
    };

    document.addEventListener('mouseup', handleSelectionEnd);
    document.addEventListener('touchend', handleSelectionEnd);
    window.addEventListener('scroll', handleScrollOrKey, true);
    document.addEventListener('keydown', handleScrollOrKey);
    window.addEventListener('ec:handwriting-active', handleHandwritingState);
    return () => {
      document.removeEventListener('mouseup', handleSelectionEnd);
      document.removeEventListener('touchend', handleSelectionEnd);
      window.removeEventListener('scroll', handleScrollOrKey, true);
      document.removeEventListener('keydown', handleScrollOrKey);
      window.removeEventListener('ec:handwriting-active', handleHandwritingState);
    };
  }, []);

  if (!pop) return null;

  return (
    <div
      data-global-selection-popover="true"
      data-testid="global-selection-popover"
      data-detected-qid={pop.questionId || ''}
      style={{
        left: `${pop.x}px`,
        top: `${pop.y}px`,
        transform: 'translate(-50%, -100%)',
      }}
      className="no-print fixed z-[75] flex flex-wrap items-center gap-0.5 rounded-xl border border-slate-700/80 bg-slate-900/95 px-1.5 py-1 text-white shadow-xl backdrop-blur-xs"
    >
      {SELECTION_ACTIONS.map((act) => {
        const Icon = act.icon;
        return (
          <button
            key={act.id}
            type="button"
            data-testid={`selection-action-${act.id}`}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onClick={() => {
              const quoted = pop.text;
              const qid = pop.questionId;
              setPop(null);
              window.getSelection()?.removeAllRanges();
              openTeacher({
                quotedText: quoted,
                message: act.prompt,
                teachingMode: act.mode,
                autoSend: act.autoSend,
                targetQuestionId: qid,
                fromSelection: true,
              });
            }}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-100 hover:bg-indigo-600 transition whitespace-nowrap"
          >
            <Icon className="h-3 w-3" />
            {act.label}
          </button>
        );
      })}
    </div>
  );
};
