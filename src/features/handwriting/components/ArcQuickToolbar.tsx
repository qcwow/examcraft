import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Eraser,
  Highlighter,
  Lasso,
  PenTool,
  Pencil,
  Shapes,
  Undo2,
} from 'lucide-react';
import type { HandwritingShapeKind, HandwritingTool } from '../../../../shared/contracts/index.ts';
import type { ArcToolbarLayout } from '../engine/arcLayout';

export interface ArcPrimaryAction {
  id: 'pen' | 'ballpoint' | 'highlighter' | 'eraser' | 'lasso' | 'shape' | 'undo';
  label: string;
}

export interface ArcSecondaryAction {
  id: string;
  kind: 'color' | 'width' | 'eraser_mode' | 'eraser_size' | 'shape_kind';
  label: string;
  value: string | number;
  colorHex?: string;
}

export const ARC_PRIMARY_ITEMS: ArcPrimaryAction[] = [
  { id: 'pen', label: '钢笔' },
  { id: 'ballpoint', label: '圆珠笔' },
  { id: 'highlighter', label: '荧光笔' },
  { id: 'eraser', label: '橡皮' },
  { id: 'lasso', label: '套索' },
  { id: 'shape', label: '图形' },
  { id: 'undo', label: '撤销' },
];

export function buildArcSecondaryItems(params: {
  tool: HandwritingTool;
  eraserMode: 'eraser_stroke' | 'eraser_pixel';
  presetColors: string[];
}): ArcSecondaryAction[] {
  const { tool, presetColors } = params;
  if (tool === 'eraser_stroke' || tool === 'eraser_pixel') {
    return [
      { id: 'emode_stroke', kind: 'eraser_mode', label: '整笔', value: 'eraser_stroke' },
      { id: 'emode_pixel', kind: 'eraser_mode', label: '局部', value: 'eraser_pixel' },
      { id: 'esize_s', kind: 'eraser_size', label: '小', value: 10 },
      { id: 'esize_m', kind: 'eraser_size', label: '中', value: 18 },
      { id: 'esize_l', kind: 'eraser_size', label: '大', value: 28 },
    ];
  }
  if (tool === 'shape') {
    return [
      { id: 'sh_arrow', kind: 'shape_kind', label: '箭头', value: 'arrow' },
      { id: 'sh_line', kind: 'shape_kind', label: '直线', value: 'line' },
      { id: 'sh_rect', kind: 'shape_kind', label: '矩形', value: 'rect' },
      { id: 'sh_circle', kind: 'shape_kind', label: '圆形', value: 'circle' },
      { id: 'sh_uml_class', kind: 'shape_kind', label: '类图', value: 'uml_class' },
    ];
  }
  // Brush colors (4) + 2 quick stroke widths
  const colors = (presetColors.length > 0 ? presetColors : ['#0f172a', '#1d4ed8', '#dc2626', '#15803d']).slice(0, 4);
  return [
    ...colors.map((c, idx) => ({
      id: `col_${idx}`,
      kind: 'color' as const,
      label: c,
      value: c,
      colorHex: c,
    })),
    { id: 'w_s', kind: 'width' as const, label: '细', value: tool === 'highlighter' ? 3.8 : 1.8 },
    { id: 'w_l', kind: 'width' as const, label: '粗', value: tool === 'highlighter' ? 6.5 : 4.2 },
  ];
}

export interface ArcQuickToolbarProps {
  open: boolean;
  layout: ArcToolbarLayout | null;
  activeTool: HandwritingTool;
  eraserMode: 'eraser_stroke' | 'eraser_pixel';
  activeColor: string;
  activeStrokeWidth: number;
  activeEraserWidth: number;
  activeShapeKind: HandwritingShapeKind;
  canUndo: boolean;
  secondaryItems: ArcSecondaryAction[];
  /** Highlighted item during continuous slide-to-select gesture */
  hoveredTarget: { ring: 'primary' | 'secondary'; index: number } | null;
  /** True while user is still sliding from the long-press (backdrop lets pointer events pass cleanly to canvas) */
  isSliding: boolean;
  onSelectPrimary: (id: ArcPrimaryAction['id']) => void;
  onSelectSecondary: (item: ArcSecondaryAction) => void;
  onClose: () => void;
}

export const ArcQuickToolbar: React.FC<ArcQuickToolbarProps> = ({
  open,
  layout,
  activeTool,
  eraserMode,
  activeColor,
  activeStrokeWidth,
  activeEraserWidth,
  activeShapeKind,
  canUndo,
  secondaryItems,
  hoveredTarget,
  isSliding,
  onSelectPrimary,
  onSelectSecondary,
  onClose,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || !layout || typeof document === 'undefined') return null;

  const isEraserActive = activeTool === 'eraser_stroke' || activeTool === 'eraser_pixel';

  const renderPrimaryIcon = (id: ArcPrimaryAction['id']) => {
    switch (id) {
      case 'pen':
        return <PenTool className="h-4 w-4" />;
      case 'ballpoint':
        return <Pencil className="h-4 w-4" />;
      case 'highlighter':
        return <Highlighter className="h-4 w-4" />;
      case 'eraser':
        return <Eraser className="h-4 w-4" />;
      case 'lasso':
        return <Lasso className="h-4 w-4" />;
      case 'shape':
        return <Shapes className="h-4 w-4" />;
      case 'undo':
        return <Undo2 className="h-4 w-4" />;
    }
  };

  const isPrimarySelected = (id: ArcPrimaryAction['id']) => {
    if (id === 'eraser') return isEraserActive;
    return activeTool === id;
  };

  const hoveredLabel = (() => {
    if (!hoveredTarget) return null;
    if (hoveredTarget.ring === 'primary') {
      const item = ARC_PRIMARY_ITEMS[hoveredTarget.index];
      if (!item) return null;
      if (item.id === 'eraser') return eraserMode === 'eraser_pixel' ? '局部橡皮' : '整笔橡皮';
      return item.label;
    }
    const sec = secondaryItems[hoveredTarget.index];
    return sec ? (sec.kind === 'color' ? '切换颜色' : sec.label) : null;
  })();

  return createPortal(
    <>
      {/* Click-away backdrop (transparent; pointer-events-none during active slide so canvas keeps pointercapture!) */}
      <div
        data-testid="hw-arc-backdrop"
        data-handwriting-no-select="true"
        onPointerDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }}
        onTouchStart={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onContextMenu={(e) => e.preventDefault()}
        className={`ec-hw-noselect fixed inset-0 z-[89] bg-transparent ${isSliding ? 'pointer-events-none' : ''}`}
      />

      <div
        role="toolbar"
        aria-label="弧形快捷工具栏"
        data-testid="hw-arc-quick-toolbar"
        data-center-angle={Math.round(layout.centerAngleDeg)}
        data-handwriting-no-select="true"
        onContextMenu={(e) => e.preventDefault()}
        className={`ec-hw-noselect fixed inset-0 z-[90] pointer-events-none`}
      >
        {/* Translucent Curved Glass Arc Track (Goodnotes-inspired SVG ribbon) */}
        <svg className="fixed inset-0 h-full w-full pointer-events-none overflow-visible">
          <path
            d={layout.svgArcPath}
            fill="none"
            stroke="currentColor"
            strokeWidth={46}
            strokeLinecap="round"
            className="text-white/88 dark:text-slate-900/90 drop-shadow-[0_10px_24px_rgba(15,23,42,0.22)]"
          />
          <path
            d={layout.svgArcPath}
            fill="none"
            stroke="currentColor"
            strokeWidth={47.5}
            strokeLinecap="round"
            className="text-slate-200/75 dark:text-slate-700/75"
            style={{ mixBlendMode: 'normal', opacity: 0.35 }}
          />
          {/* Subtle pen-tip anchor dot */}
          <circle
            cx={layout.anchorX}
            cy={layout.anchorY}
            r={6}
            className="fill-indigo-500/80 stroke-white dark:stroke-slate-900"
            strokeWidth={2}
          />
        </svg>

        {/* Floating tooltip pill at anchor when sliding over an item */}
        {hoveredLabel && (
          <div
            style={{
              left: `${layout.anchorX}px`,
              top: `${layout.anchorY + 22}px`,
              transform: 'translate(-50%, 0)',
            }}
            className="fixed rounded-full bg-slate-900/90 px-2.5 py-0.5 text-[11px] font-bold text-white shadow-md whitespace-nowrap"
          >
            {hoveredLabel}
          </div>
        )}

        {/* Primary Circular Arc Tool Buttons */}
        {layout.primaryItems.map((coord, idx) => {
          const item = ARC_PRIMARY_ITEMS[idx];
          if (!item) return null;
          const selected = isPrimarySelected(item.id);
          const hovered = hoveredTarget?.ring === 'primary' && hoveredTarget.index === idx;
          const disabled = item.id === 'undo' && !canUndo;

          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              data-testid={`hw-arc-item-${item.id}`}
              data-hovered={hovered ? 'true' : 'false'}
              aria-label={item.label}
              title={item.label}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (!disabled) onSelectPrimary(item.id);
              }}
              style={{
                left: `${coord.x}px`,
                top: `${coord.y}px`,
                transform: `translate(-50%, -50%) scale(${hovered ? 1.18 : 1})`,
              }}
              className={`fixed pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full border transition-transform duration-100 ${
                selected
                  ? 'border-indigo-500 bg-indigo-600 text-white shadow-md'
                  : hovered
                    ? 'border-indigo-400 bg-indigo-50 text-indigo-700 shadow-lg dark:bg-indigo-900 dark:text-indigo-200'
                    : 'border-slate-200/80 bg-white/95 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/95 dark:text-slate-200'
              } ${disabled ? 'opacity-35 cursor-not-allowed' : ''}`}
            >
              {renderPrimaryIcon(item.id)}
              {item.id === 'eraser' && (
                <span
                  className={`absolute -bottom-1 -right-1 rounded-full px-1 text-[8px] font-extrabold leading-tight ${
                    selected ? 'bg-white text-indigo-700' : 'bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900'
                  }`}
                >
                  {eraserMode === 'eraser_pixel' ? '局' : '整'}
                </span>
              )}
            </button>
          );
        })}

        {/* Outer Secondary Micro-Arc (Colors / Widths / Eraser Mode / Shapes) */}
        {layout.secondaryItems.map((coord, idx) => {
          const item = secondaryItems[idx];
          if (!item) return null;
          const hovered = hoveredTarget?.ring === 'secondary' && hoveredTarget.index === idx;
          const selected =
            (item.kind === 'color' && activeColor === item.value) ||
            (item.kind === 'width' && Math.abs(activeStrokeWidth - Number(item.value)) < 0.7) ||
            (item.kind === 'eraser_mode' && eraserMode === item.value) ||
            (item.kind === 'eraser_size' && activeEraserWidth === Number(item.value)) ||
            (item.kind === 'shape_kind' && activeShapeKind === item.value);

          return (
            <button
              key={item.id}
              type="button"
              data-testid={`hw-arc-sec-${item.id}`}
              data-hovered={hovered ? 'true' : 'false'}
              aria-label={item.label}
              title={item.label}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSelectSecondary(item);
              }}
              style={{
                left: `${coord.x}px`,
                top: `${coord.y}px`,
                transform: `translate(-50%, -50%) scale(${hovered ? 1.18 : 1})`,
              }}
              className={`fixed pointer-events-auto flex h-8 min-w-[32px] px-1.5 items-center justify-center rounded-full border text-[10px] font-bold shadow-md backdrop-blur-md transition-transform duration-100 ${
                item.kind === 'color'
                  ? selected || hovered
                    ? 'border-indigo-500 ring-2 ring-indigo-300/70 bg-white dark:bg-slate-800'
                    : 'border-white/90 bg-white/90 dark:border-slate-700 dark:bg-slate-800/90'
                  : selected
                    ? 'border-indigo-500 bg-indigo-600 text-white'
                    : hovered
                      ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:bg-indigo-900 dark:text-indigo-200'
                      : 'border-slate-200/90 bg-white/95 text-slate-700 dark:border-slate-700 dark:bg-slate-800/95 dark:text-slate-200'
              }`}
            >
              {item.kind === 'color' ? (
                <span
                  style={{ backgroundColor: item.colorHex }}
                  className="h-4.5 w-4.5 rounded-full block border border-black/10"
                />
              ) : (
                <span className="whitespace-nowrap">{item.label}</span>
              )}
            </button>
          );
        })}
      </div>
    </>,
    document.body
  );
};
