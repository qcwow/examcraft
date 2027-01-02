import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Compass,
  Eraser,
  Hand,
  Highlighter,
  Lasso,
  MoreHorizontal,
  Network,
  PenTool,
  Pencil,
  Redo2,
  Shapes,
  Trash2,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  BasicShapeKind,
  HandwritingBrushProfile,
  HandwritingBrushTool,
  HandwritingShapeKind,
  HandwritingTool,
  InputModePolicy,
  PaperOrientation,
  PaperTemplateStyle,
  PencilHardwareAction,
  StylusSideButtonAction,
  UmlShapeKind,
} from '../../../../shared/contracts/index.ts';
import {
  computeToolbarPopoverLayout,
  type FloatingPopoverLayout,
} from '../engine/popoverPosition';
import { detectStylusHardwareSupport } from '../engine/pencilBridge';

const BASIC_SHAPES: Array<{ kind: BasicShapeKind; label: string }> = [
  { kind: 'line', label: '直线' },
  { kind: 'dashed_line', label: '虚线' },
  { kind: 'arrow', label: '单箭头' },
  { kind: 'double_arrow', label: '双箭头' },
  { kind: 'rect', label: '矩形' },
  { kind: 'round_rect', label: '圆角框' },
  { kind: 'circle', label: '圆形' },
  { kind: 'ellipse', label: '椭圆' },
  { kind: 'diamond', label: '菱形' },
  { kind: 'triangle', label: '三角形' },
  { kind: 'polyline', label: '折线' },
];

const UML_SHAPES: Array<{ kind: UmlShapeKind; label: string }> = [
  { kind: 'uml_actor', label: '参与者' },
  { kind: 'uml_usecase', label: '用例椭圆' },
  { kind: 'uml_boundary', label: '系统边界' },
  { kind: 'uml_class', label: '类图框' },
  { kind: 'uml_association', label: '关联线' },
  { kind: 'uml_dependency', label: '依赖虚线' },
  { kind: 'uml_generalization', label: '泛化' },
  { kind: 'uml_aggregation', label: '聚合' },
  { kind: 'uml_composition', label: '组合' },
  { kind: 'uml_include', label: '«include»' },
  { kind: 'uml_extend', label: '«extend»' },
  { kind: 'uml_lifeline', label: '生命线' },
];

const PEN_HARDWARE_ACTION_LABELS: Array<[PencilHardwareAction, string]> = [
  ['toggle_eraser', '画笔与橡皮互换'],
  ['toggle_last_tool', '切换上一工具'],
  ['open_quick_bar', '打开弧形快捷栏'],
  ['open_color_panel', '打开画笔设置'],
  ['off', '关闭'],
];

export interface HandwritingToolbarProps {
  tool: HandwritingTool;
  lastBrushTool: HandwritingBrushTool;
  activeBrushProfile: HandwritingBrushProfile;
  shapeKind: HandwritingShapeKind;
  eraserMode: 'eraser_stroke' | 'eraser_pixel';
  eraserWidth: number;
  eraserAutoReturnToPen: boolean;
  inputMode: InputModePolicy;
  handedness: 'right' | 'left';
  paperStyle: PaperTemplateStyle;
  orientation: PaperOrientation;
  keepWhitePaper: boolean;
  toolbarPosition: 'top' | 'left' | 'right';
  longPressQuickBarEnabled: boolean;
  longPressDelayMs: number;
  twoFingerTapUndo: boolean;
  threeFingerTapRedo: boolean;
  hoverPreviewEnabled: boolean;
  sideButtonAction: StylusSideButtonAction;
  barrelDoubleTapAction: PencilHardwareAction;
  squeezeAction: PencilHardwareAction;
  zoom: number;
  canUndo: boolean;
  canRedo: boolean;
  stylusDetected: boolean;
  onToolChange: (t: HandwritingTool) => void;
  onSelectBrushTool: (brush: HandwritingBrushTool) => void;
  onUpdateActiveBrush: (patch: Partial<HandwritingBrushProfile>) => void;
  onSelectEraserMode: (mode: 'eraser_stroke' | 'eraser_pixel') => void;
  onEraserWidthChange: (w: number) => void;
  onEraserAutoReturnToggle: () => void;
  onShapeKindChange: (s: HandwritingShapeKind) => void;
  onInputModeChange: (m: InputModePolicy) => void;
  onHandednessChange: (h: 'right' | 'left') => void;
  onPaperStyleChange: (s: PaperTemplateStyle) => void;
  onOrientationChange: (o: PaperOrientation) => void;
  onKeepWhitePaperToggle: () => void;
  onToolbarPositionChange: (pos: 'top' | 'left' | 'right') => void;
  onGesturePrefChange: (patch: {
    longPressQuickBarEnabled?: boolean;
    longPressDelayMs?: number;
    twoFingerTapUndo?: boolean;
    threeFingerTapRedo?: boolean;
    hoverPreviewEnabled?: boolean;
    sideButtonAction?: StylusSideButtonAction;
    barrelDoubleTapAction?: PencilHardwareAction;
    squeezeAction?: PencilHardwareAction;
  }) => void;
  onOpenArcQuickBarCenter?: () => void;
  onZoomChange: (z: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClearPage: () => void;
}

type ActivePopoverKind = 'none' | 'brush' | 'eraser' | 'more';

export const HandwritingToolbar: React.FC<HandwritingToolbarProps> = ({
  tool,
  lastBrushTool,
  activeBrushProfile,
  shapeKind,
  eraserMode,
  eraserWidth,
  eraserAutoReturnToPen,
  inputMode,
  handedness,
  paperStyle,
  orientation,
  keepWhitePaper,
  toolbarPosition,
  longPressQuickBarEnabled,
  longPressDelayMs,
  twoFingerTapUndo,
  threeFingerTapRedo,
  hoverPreviewEnabled,
  sideButtonAction,
  barrelDoubleTapAction,
  squeezeAction,
  zoom,
  canUndo,
  canRedo,
  stylusDetected,
  onToolChange,
  onSelectBrushTool,
  onUpdateActiveBrush,
  onSelectEraserMode,
  onEraserWidthChange,
  onEraserAutoReturnToggle,
  onShapeKindChange,
  onInputModeChange,
  onHandednessChange,
  onPaperStyleChange,
  onOrientationChange,
  onKeepWhitePaperToggle,
  onToolbarPositionChange,
  onGesturePrefChange,
  onOpenArcQuickBarCenter,
  onZoomChange,
  onUndo,
  onRedo,
  onClearPage,
}) => {
  const [popover, setPopover] = useState<ActivePopoverKind>('none');
  const [moreTab, setMoreTab] = useState<'tools' | 'shapes' | 'settings'>('tools');
  const [menuLayout, setMenuLayout] = useState<FloatingPopoverLayout | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const penBtnRef = useRef<HTMLButtonElement | null>(null);
  const eraserBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const hwCaps = useMemo(() => detectStylusHardwareSupport(), []);
  const isVertical = toolbarPosition === 'left' || toolbarPosition === 'right';
  const isPenGroup = tool === 'pen' || tool === 'ballpoint' || tool === 'highlighter';
  const isEraserGroup = tool === 'eraser_stroke' || tool === 'eraser_pixel';
  const isExtraToolActive =
    tool === 'lasso' || tool === 'pan' || tool === 'shape' || tool === 'text';
  const activeBrush: HandwritingBrushTool = isPenGroup ? (tool as HandwritingBrushTool) : lastBrushTool;

  const getActiveTriggerEl = useCallback((): HTMLButtonElement | null => {
    if (popover === 'brush') return penBtnRef.current;
    if (popover === 'eraser') return eraserBtnRef.current;
    if (popover === 'more') return moreBtnRef.current;
    return null;
  }, [popover]);

  const recomputePopoverPosition = useCallback(() => {
    const trigger = getActiveTriggerEl();
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const prefW = popover === 'more' ? 316 : 284;
    const measuredH = popoverRef.current?.scrollHeight
      ? Math.min(popoverRef.current.scrollHeight + 2, 480)
      : popover === 'eraser'
        ? 250
        : 360;
    const layout = computeToolbarPopoverLayout({
      anchor: {
        top: rect.top,
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      },
      toolbarPosition,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      preferredWidth: prefW,
      measuredHeight: measuredH,
      maxAllowedHeight: 480,
    });
    setMenuLayout(layout);
  }, [getActiveTriggerEl, popover, toolbarPosition]);

  useLayoutEffect(() => {
    if (popover === 'none') {
      setMenuLayout(null);
      return;
    }
    recomputePopoverPosition();
    const raf = window.requestAnimationFrame(recomputePopoverPosition);
    return () => window.cancelAnimationFrame(raf);
  }, [popover, moreTab, toolbarPosition, activeBrush, recomputePopoverPosition]);

  useEffect(() => {
    if (popover === 'none') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopover('none');
    };
    const scrollEl = rootRef.current;
    window.addEventListener('resize', recomputePopoverPosition);
    window.addEventListener('orientationchange', recomputePopoverPosition);
    window.addEventListener('keydown', onKeyDown);
    scrollEl?.addEventListener('scroll', recomputePopoverPosition, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
      ro = new ResizeObserver(recomputePopoverPosition);
      ro.observe(popoverRef.current);
    }
    return () => {
      window.removeEventListener('resize', recomputePopoverPosition);
      window.removeEventListener('orientationchange', recomputePopoverPosition);
      window.removeEventListener('keydown', onKeyDown);
      scrollEl?.removeEventListener('scroll', recomputePopoverPosition);
      ro?.disconnect();
    };
  }, [popover, recomputePopoverPosition]);

  const btnCls = (active: boolean) =>
    `relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
      active
        ? 'bg-[#EEF0FF] text-[#5546F5] dark:bg-indigo-500/20 dark:text-indigo-300'
        : 'text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
    }`;

  const ActivePenIcon =
    activeBrush === 'highlighter' ? Highlighter : activeBrush === 'ballpoint' ? Pencil : PenTool;

  const quickColors = activeBrushProfile.presetColors.slice(0, 4);

  // Live stroke preview path width & opacity for the Brush Settings Popover
  const previewStrokePx = Math.max(
    1.5,
    Math.min(20, activeBrush === 'highlighter' ? activeBrushProfile.width * 2.6 : activeBrushProfile.width * 1.3)
  );

  const renderPortalPopover = () => {
    if (popover === 'none' || typeof document === 'undefined') return null;

    const testId =
      popover === 'brush'
        ? 'hw-brush-settings-popover'
        : popover === 'eraser'
          ? 'hw-eraser-settings-popover'
          : 'hw-more-menu';

    return createPortal(
      <>
        <div
          data-testid="hw-more-backdrop"
          data-handwriting-no-select="true"
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setPopover('none');
          }}
          onTouchStart={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onContextMenu={(e) => e.preventDefault()}
          className="ec-hw-noselect fixed inset-0 z-[84] bg-transparent"
        />

        <div
          ref={popoverRef}
          role="dialog"
          aria-label={popover === 'brush' ? '画笔设置' : popover === 'eraser' ? '橡皮擦设置' : '更多工具与设置'}
          data-testid={testId}
          data-placement={menuLayout?.placement || 'bottom'}
          data-toolbar-position={toolbarPosition}
          data-handwriting-no-select="true"
          onPointerDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          style={{
            position: 'fixed',
            top: `${menuLayout?.top ?? 56}px`,
            left: `${menuLayout?.left ?? 16}px`,
            width: `${menuLayout?.width ?? 290}px`,
            maxHeight: `${menuLayout?.maxHeight ?? 460}px`,
          }}
          className="ec-hw-noselect z-[85] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 shadow-2xl text-xs overflow-hidden"
        >
          {/* === 1. Dedicated Professional Brush Settings Popover === */}
          {popover === 'brush' && (
            <div className="flex-1 min-h-0 overflow-y-auto space-y-3">
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 dark:bg-slate-800 p-0.5 font-bold">
                {(
                  [
                    ['pen', '钢笔', PenTool],
                    ['ballpoint', '圆珠笔', Pencil],
                    ['highlighter', '荧光笔', Highlighter],
                  ] as Array<[HandwritingBrushTool, string, React.FC<{ className?: string }>]>
                ).map(([bKey, lbl, Icon]) => (
                  <button
                    key={bKey}
                    type="button"
                    data-testid={`hw-brush-type-${bKey}`}
                    onClick={() => onSelectBrushTool(bKey)}
                    className={`inline-flex items-center justify-center gap-1 rounded-lg py-1.5 text-[11px] transition ${
                      activeBrush === bKey
                        ? 'bg-white dark:bg-slate-700 text-indigo-700 dark:text-indigo-300 shadow-2xs'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {lbl}
                  </button>
                ))}
              </div>

              {/* Real-Time Stroke Preview */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/60 px-3 py-2 flex items-center justify-center">
                <svg viewBox="0 0 220 44" className="h-10 w-full">
                  <path
                    d="M 14 28 C 46 6, 76 38, 112 20 C 146 4, 174 36, 206 18"
                    fill="none"
                    stroke={activeBrushProfile.color}
                    strokeWidth={previewStrokePx}
                    strokeOpacity={activeBrush === 'highlighter' ? activeBrushProfile.opacity : 1}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>

              {/* Width Presets + Continuous Slider */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  <span>笔迹粗细</span>
                  <span className="font-mono text-indigo-600 dark:text-indigo-400">
                    {activeBrushProfile.width.toFixed(1)}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {(activeBrush === 'highlighter' ? [3.5, 5.0, 7.5] : [1.6, 2.8, 4.6]).map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => onUpdateActiveBrush({ width: w })}
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                        Math.abs(activeBrushProfile.width - w) < 0.5
                          ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/60'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <span
                        style={{
                          width: Math.min(13, Math.max(3, w * 1.8)),
                          height: Math.min(13, Math.max(3, w * 1.8)),
                          backgroundColor: activeBrushProfile.color,
                        }}
                        className="rounded-full block"
                      />
                    </button>
                  ))}
                  <input
                    type="range"
                    min={activeBrush === 'highlighter' ? 2.5 : 1.0}
                    max={activeBrush === 'highlighter' ? 10.0 : 8.0}
                    step={0.2}
                    value={activeBrushProfile.width}
                    onChange={(e) => onUpdateActiveBrush({ width: Number(e.target.value) })}
                    className="flex-1 accent-indigo-600"
                  />
                </div>
              </div>

              {/* Colors */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">常用颜色</div>
                <div className="flex items-center gap-2">
                  {activeBrushProfile.presetColors.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => onUpdateActiveBrush({ color: c })}
                      style={{ backgroundColor: c }}
                      className={`h-6 w-6 rounded-full border-2 transition-transform ${
                        activeBrushProfile.color === c
                          ? 'border-indigo-500 scale-110 ring-2 ring-indigo-200'
                          : 'border-white dark:border-slate-700 shadow-xs'
                      }`}
                    />
                  ))}
                  <label
                    className="h-6 w-6 rounded-full overflow-hidden border border-slate-300 cursor-pointer shrink-0"
                    title="自定义颜色"
                  >
                    <input
                      type="color"
                      value={activeBrushProfile.color}
                      onChange={(e) => onUpdateActiveBrush({ color: e.target.value })}
                      className="h-8 w-8 -m-1 cursor-pointer"
                    />
                  </label>
                </div>
              </div>

              {/* Brush-specific Physics Controls */}
              {activeBrush === 'pen' && (
                <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <label className="flex items-center justify-between text-slate-700 dark:text-slate-300 cursor-pointer">
                    <span className="font-semibold">压感笔锋</span>
                    <input
                      type="checkbox"
                      checked={activeBrushProfile.pressureEnabled}
                      onChange={() => onUpdateActiveBrush({ pressureEnabled: !activeBrushProfile.pressureEnabled })}
                    />
                  </label>
                  {activeBrushProfile.pressureEnabled && (
                    <div className="space-y-1">
                      <div className="flex justify-between text-[11px] text-slate-500">
                        <span>压感灵敏度</span>
                        <span className="font-mono">{Math.round(activeBrushProfile.pressureSensitivity * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0.25}
                        max={1.0}
                        step={0.05}
                        value={activeBrushProfile.pressureSensitivity}
                        onChange={(e) => onUpdateActiveBrush({ pressureSensitivity: Number(e.target.value) })}
                        className="w-full accent-indigo-600"
                      />
                    </div>
                  )}
                </div>
              )}

              {activeBrush === 'highlighter' && (
                <div className="space-y-1 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <div className="flex justify-between text-[11px] text-slate-500">
                    <span>透明度</span>
                    <span className="font-mono">{Math.round(activeBrushProfile.opacity * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0.18}
                    max={0.55}
                    step={0.02}
                    value={activeBrushProfile.opacity}
                    onChange={(e) => onUpdateActiveBrush({ opacity: Number(e.target.value) })}
                    className="w-full accent-indigo-600"
                  />
                </div>
              )}

              <div className="space-y-1 pt-1 border-t border-slate-100 dark:border-slate-800">
                <div className="flex justify-between text-[11px] text-slate-500">
                  <span>笔迹平滑度（保留数学尖角）</span>
                  <span className="font-mono">{Math.round(activeBrushProfile.smoothing * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.1}
                  value={activeBrushProfile.smoothing}
                  onChange={(e) => onUpdateActiveBrush({ smoothing: Number(e.target.value) })}
                  className="w-full accent-indigo-600"
                />
              </div>
            </div>
          )}

          {/* === 2. Dedicated Eraser Settings Popover === */}
          {popover === 'eraser' && (
            <div className="space-y-3">
              <div className="font-bold text-slate-800 dark:text-slate-100">橡皮擦</div>

              <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 p-1">
                <button
                  type="button"
                  data-testid="hw-eraser-mode-stroke"
                  onClick={() => onSelectEraserMode('eraser_stroke')}
                  className={`rounded-lg py-1.5 font-bold transition ${
                    eraserMode === 'eraser_stroke'
                      ? 'bg-white dark:bg-slate-700 text-rose-600 dark:text-rose-300 shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  整笔擦除
                </button>
                <button
                  type="button"
                  data-testid="hw-eraser-mode-pixel"
                  onClick={() => onSelectEraserMode('eraser_pixel')}
                  className={`rounded-lg py-1.5 font-bold transition ${
                    eraserMode === 'eraser_pixel'
                      ? 'bg-white dark:bg-slate-700 text-indigo-700 dark:text-indigo-300 shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  局部擦除
                </button>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                {eraserMode === 'eraser_stroke'
                  ? '触碰笔迹任意位置即可整条删除，不损伤网格线。'
                  : '矢量精准切割接触到的局部线段，保留未擦除部分与纸张底纹。'}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  <span>尺寸</span>
                  <span className="font-mono text-indigo-600 dark:text-indigo-400">{eraserWidth}px</span>
                </div>
                <div className="flex items-center gap-2">
                  {[
                    { w: 10, lbl: '小', dot: 7 },
                    { w: 18, lbl: '中', dot: 11 },
                    { w: 30, lbl: '大', dot: 15 },
                  ].map((p) => (
                    <button
                      key={p.w}
                      type="button"
                      data-testid={`hw-eraser-size-${p.w}`}
                      onClick={() => onEraserWidthChange(p.w)}
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${
                        Math.abs(eraserWidth - p.w) <= 3
                          ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/60'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                      title={p.lbl}
                    >
                      <span
                        style={{ width: p.dot, height: p.dot }}
                        className="rounded-full border-2 border-slate-500 dark:border-slate-300 block"
                      />
                    </button>
                  ))}
                  <input
                    type="range"
                    min={6}
                    max={44}
                    step={2}
                    value={eraserWidth}
                    onChange={(e) => onEraserWidthChange(Number(e.target.value))}
                    className="flex-1 accent-indigo-600"
                  />
                </div>
              </div>

              <label className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer">
                <span className="font-semibold">擦除后自动切回画笔</span>
                <input
                  type="checkbox"
                  data-testid="hw-eraser-auto-return"
                  checked={eraserAutoReturnToPen}
                  onChange={onEraserAutoReturnToggle}
                />
              </label>

              <button
                type="button"
                data-testid="hw-clear-page-btn"
                onClick={() => {
                  if (window.confirm('清空当前页笔迹？（可撤销）')) {
                    onClearPage();
                    setPopover('none');
                  }
                }}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 py-1.5 font-bold text-rose-700 hover:bg-rose-100 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" /> 清空当前页
              </button>
            </div>
          )}

          {/* === 3. Full More Menu (Tools / Shapes & UML / Palm, Gestures, Paper & Hardware) === */}
          {popover === 'more' && (
            <>
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px] font-bold shrink-0 mb-2.5">
                {(
                  [
                    ['tools', '工具'],
                    ['shapes', '图形/UML'],
                    ['settings', '手势/纸张'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    data-testid={`hw-more-tab-${k}`}
                    onClick={() => setMoreTab(k)}
                    className={`rounded-lg py-1 transition ${
                      moreTab === k
                        ? 'bg-white dark:bg-slate-700 text-indigo-700 dark:text-indigo-300 shadow-2xs'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto pr-0.5 space-y-3">
                {moreTab === 'tools' && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-3 gap-1.5">
                      {(
                        [
                          ['pen', '钢笔', PenTool],
                          ['ballpoint', '圆珠笔', Pencil],
                          ['highlighter', '荧光笔', Highlighter],
                          ['lasso', '套索', Lasso],
                          ['pan', '平移', Hand],
                          ['text', '文本框', Type],
                        ] as Array<[HandwritingTool, string, React.FC<{ className?: string }>]>
                      ).map(([tKey, label, Icon]) => (
                        <button
                          key={tKey}
                          type="button"
                          data-testid={`hw-tool-${tKey}`}
                          onClick={() => {
                            if (tKey === 'pen' || tKey === 'ballpoint' || tKey === 'highlighter') {
                              onSelectBrushTool(tKey);
                            } else {
                              onToolChange(tKey);
                            }
                            setPopover('none');
                          }}
                          className={`flex flex-col items-center gap-1 rounded-xl border py-2 font-semibold ${
                            tool === tKey
                              ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                              : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                          }`}
                        >
                          <Icon className="h-4 w-4" />
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>

                    {onOpenArcQuickBarCenter && (
                      <button
                        type="button"
                        data-testid="hw-open-arc-from-menu-btn"
                        onClick={() => {
                          setPopover('none');
                          onOpenArcQuickBarCenter();
                        }}
                        className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 py-1.5 font-bold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300"
                      >
                        <Compass className="h-3.5 w-3.5" /> 呼出弧形快捷工具栏
                      </button>
                    )}

                    {isVertical && (
                      <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-500 font-semibold">画布缩放</span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-label="缩小画布"
                              onClick={() => onZoomChange(Math.max(50, zoom - 15))}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
                            >
                              <ZoomOut className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onZoomChange(100)}
                              className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-200"
                            >
                              {zoom}%
                            </button>
                            <button
                              type="button"
                              aria-label="放大画布"
                              onClick={() => onZoomChange(Math.min(300, zoom + 15))}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
                            >
                              <ZoomIn className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    <button
                      type="button"
                      data-testid="hw-clear-page-btn-more"
                      onClick={() => {
                        if (window.confirm('清空当前页笔迹？（可撤销）')) {
                          onClearPage();
                          setPopover('none');
                        }
                      }}
                      className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 py-1.5 font-bold text-rose-700 hover:bg-rose-100 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> 清空当前页
                    </button>
                  </div>
                )}

                {moreTab === 'shapes' && (
                  <div className="space-y-2.5">
                    <div>
                      <div className="flex items-center gap-1 font-bold text-slate-700 dark:text-slate-200 mb-1.5">
                        <Shapes className="h-3.5 w-3.5 text-indigo-500" /> 几何图形
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        {BASIC_SHAPES.map((s) => (
                          <button
                            key={s.kind}
                            type="button"
                            onClick={() => {
                              onShapeKindChange(s.kind);
                              onToolChange('shape');
                              setPopover('none');
                            }}
                            className={`rounded-lg border px-1.5 py-1.5 font-medium ${
                              tool === 'shape' && shapeKind === s.kind
                                ? 'border-indigo-500 bg-indigo-50 text-indigo-700 font-bold'
                                : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            {s.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-1 font-bold text-slate-700 dark:text-slate-200 mb-1.5">
                        <Network className="h-3.5 w-3.5 text-violet-500" /> UML 建模
                      </div>
                      <div className="grid grid-cols-2 gap-1">
                        {UML_SHAPES.map((s) => (
                          <button
                            key={s.kind}
                            type="button"
                            onClick={() => {
                              onShapeKindChange(s.kind);
                              onToolChange('shape');
                              setPopover('none');
                            }}
                            className={`rounded-lg border px-2 py-1.5 text-left font-medium ${
                              tool === 'shape' && shapeKind === s.kind
                                ? 'border-indigo-500 bg-indigo-50 text-indigo-700 font-bold'
                                : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            {s.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {moreTab === 'settings' && (
                  <div className="space-y-3">
                    <div>
                      <div className="font-bold text-slate-800 dark:text-slate-100 mb-1">手写笔与防误触</div>
                      <div className="grid grid-cols-1 gap-1">
                        {(
                          [
                            ['smart', '智能识别', '检测到手写笔后自动防手掌'],
                            ['pen_only', '仅手写笔书写', '手掌/单指不落墨 · 双指缩放平移'],
                            ['pen_and_touch', '手指书写', '手写笔与单指均可书写'],
                            ['mouse_only', '鼠标 / 数位板', '触控仅平移缩放'],
                          ] as Array<[InputModePolicy, string, string]>
                        ).map(([m, title, desc]) => (
                          <button
                            key={m}
                            type="button"
                            data-testid={`hw-input-mode-${m}`}
                            onClick={() => onInputModeChange(m)}
                            className={`w-full text-left rounded-xl border px-2.5 py-1.5 ${
                              inputMode === m
                                ? 'border-indigo-500 bg-indigo-50 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-200'
                                : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            <div className="font-bold">{title}</div>
                            <div className="text-[10px] opacity-75">{desc}</div>
                          </button>
                        ))}
                      </div>
                      {stylusDetected && (
                        <div className="mt-1 text-[10px] text-emerald-600 dark:text-emerald-400 font-semibold">
                          ✓ 已检测到触控笔输入
                        </div>
                      )}
                    </div>

                    {/* Arc Quick Toolbar & Multi-Finger Gestures */}
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                      <div className="font-bold text-slate-800 dark:text-slate-100">快捷手势与弧形工具栏</div>
                      <label className="flex items-center justify-between text-slate-700 dark:text-slate-300 cursor-pointer">
                        <span>笔尖静止长按呼出弧形栏</span>
                        <input
                          type="checkbox"
                          checked={longPressQuickBarEnabled}
                          onChange={() =>
                            onGesturePrefChange({ longPressQuickBarEnabled: !longPressQuickBarEnabled })
                          }
                        />
                      </label>
                      {longPressQuickBarEnabled && (
                        <div className="space-y-1">
                          <div className="flex justify-between text-[11px] text-slate-500">
                            <span>长按触发时间</span>
                            <span className="font-mono">{longPressDelayMs}ms</span>
                          </div>
                          <input
                            type="range"
                            min={250}
                            max={800}
                            step={50}
                            value={longPressDelayMs}
                            onChange={(e) => onGesturePrefChange({ longPressDelayMs: Number(e.target.value) })}
                            className="w-full accent-indigo-600"
                          />
                        </div>
                      )}
                      <label className="flex items-center justify-between text-slate-700 dark:text-slate-300 cursor-pointer">
                        <span>双指轻点撤销</span>
                        <input
                          type="checkbox"
                          checked={twoFingerTapUndo}
                          onChange={() => onGesturePrefChange({ twoFingerTapUndo: !twoFingerTapUndo })}
                        />
                      </label>
                      <label className="flex items-center justify-between text-slate-700 dark:text-slate-300 cursor-pointer">
                        <span>三指轻点重做</span>
                        <input
                          type="checkbox"
                          checked={threeFingerTapRedo}
                          onChange={() => onGesturePrefChange({ threeFingerTapRedo: !threeFingerTapRedo })}
                        />
                      </label>
                      <label className="flex items-center justify-between text-slate-700 dark:text-slate-300 cursor-pointer">
                        <span>Apple Pencil 悬停预览</span>
                        <input
                          type="checkbox"
                          checked={hoverPreviewEnabled}
                          onChange={() => onGesturePrefChange({ hoverPreviewEnabled: !hoverPreviewEnabled })}
                        />
                      </label>

                      <div className="flex items-center justify-between gap-2 pt-1">
                        <span className="text-slate-600 dark:text-slate-300">握笔习惯</span>
                        <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 p-0.5">
                          <button
                            type="button"
                            onClick={() => onHandednessChange('right')}
                            className={`rounded-md px-2 py-0.5 font-semibold ${
                              handedness === 'right' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            右手
                          </button>
                          <button
                            type="button"
                            onClick={() => onHandednessChange('left')}
                            className={`rounded-md px-2 py-0.5 font-semibold ${
                              handedness === 'left' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            左手
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Stylus Hardware Capability & Honest Safari Status */}
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1.5">
                      <div className="font-bold text-slate-800 dark:text-slate-100">手写笔硬件快捷操作</div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-600 dark:text-slate-300">第三方笔侧键</span>
                        <select
                          value={sideButtonAction}
                          onChange={(e) =>
                            onGesturePrefChange({ sideButtonAction: e.target.value as StylusSideButtonAction })
                          }
                          className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-1.5 py-0.5 text-[11px]"
                        >
                          <option value="temp_eraser">按住临时擦除</option>
                          <option value="open_quick_bar">打开弧形快捷栏</option>
                          <option value="toggle_eraser">切换橡皮</option>
                          <option value="off">关闭</option>
                        </select>
                      </div>

                      {hwCaps.hasNativePencilBridge ? (
                        <>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-600 dark:text-slate-300">笔身双击</span>
                            <select
                              value={barrelDoubleTapAction}
                              onChange={(e) =>
                                onGesturePrefChange({ barrelDoubleTapAction: e.target.value as PencilHardwareAction })
                              }
                              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-1.5 py-0.5 text-[11px]"
                            >
                              {PEN_HARDWARE_ACTION_LABELS.map(([k, l]) => (
                                <option key={k} value={k}>
                                  {l}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-600 dark:text-slate-300">Pencil Pro 捏压</span>
                            <select
                              value={squeezeAction}
                              onChange={(e) =>
                                onGesturePrefChange({ squeezeAction: e.target.value as PencilHardwareAction })
                              }
                              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-1.5 py-0.5 text-[11px]"
                            >
                              {PEN_HARDWARE_ACTION_LABELS.map(([k, l]) => (
                                <option key={k} value={k}>
                                  {l}
                                </option>
                              ))}
                            </select>
                          </div>
                        </>
                      ) : (
                        <div className="rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700 p-2 text-[10px] leading-relaxed text-slate-500 dark:text-slate-400">
                          Safari 网页支持压感、倾斜、悬停及橡皮端；Apple Pencil 笔身双击/捏压属系统 UIKit 独占事件，网页端请使用「笔尖静止长按」呼出弧形快捷栏（已预留原生桥接接口）。
                        </div>
                      )}
                    </div>

                    {/* Paper & Toolbar Position */}
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                      <div className="font-bold text-slate-800 dark:text-slate-100">纸张</div>
                      <div className="grid grid-cols-4 gap-1">
                        {(
                          [
                            ['blank', '空白'],
                            ['ruled', '横线'],
                            ['grid', '方格'],
                            ['dot', '点阵'],
                          ] as Array<[PaperTemplateStyle, string]>
                        ).map(([k, lbl]) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => onPaperStyleChange(k)}
                            className={`rounded-lg border py-1 font-semibold ${
                              paperStyle === k
                                ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                                : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <div className="grid grid-cols-2 gap-1">
                        <button
                          type="button"
                          onClick={() => onOrientationChange('portrait')}
                          className={`rounded-lg border py-1 font-semibold ${
                            orientation === 'portrait'
                              ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          纵向 A4
                        </button>
                        <button
                          type="button"
                          onClick={() => onOrientationChange('landscape')}
                          className={`rounded-lg border py-1 font-semibold ${
                            orientation === 'landscape'
                              ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          横向 A4
                        </button>
                      </div>
                      <label className="flex items-center justify-between text-slate-700 dark:text-slate-300 cursor-pointer">
                        <span>深色模式保持白纸</span>
                        <input type="checkbox" checked={keepWhitePaper} onChange={onKeepWhitePaperToggle} />
                      </label>
                    </div>

                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                      <div className="font-bold text-slate-800 dark:text-slate-100 mb-1">工具栏位置</div>
                      <div className="grid grid-cols-3 gap-1">
                        {(
                          [
                            ['top', '顶部'],
                            ['left', '左侧'],
                            ['right', '右侧'],
                          ] as Array<['top' | 'left' | 'right', string]>
                        ).map(([pos, lbl]) => (
                          <button
                            key={pos}
                            type="button"
                            data-testid={`hw-toolbar-pos-${pos}`}
                            onClick={() => {
                              setPopover('none');
                              onToolbarPositionChange(pos);
                            }}
                            className={`rounded-lg border py-1 font-semibold ${
                              toolbarPosition === pos
                                ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                                : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </>,
      document.body
    );
  };

  return (
    <>
      <div
        ref={rootRef}
        data-testid="handwriting-toolbar"
        data-toolbar-position={toolbarPosition}
        data-handwriting-no-select="true"
        onContextMenu={(e) => e.preventDefault()}
        className={`ec-hw-noselect relative z-20 flex shrink-0 bg-white dark:bg-slate-900 ${
          isVertical
            ? `flex-col items-center w-12 py-2 px-1 gap-1.5 overflow-y-auto ${
                toolbarPosition === 'left'
                  ? 'border-r border-[#E5E7EB] dark:border-slate-800'
                  : 'border-l border-[#E5E7EB] dark:border-slate-800'
              }`
            : 'flex-nowrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[#E5E7EB] dark:border-slate-800'
        }`}
      >
        {/* Left Group: [Pen, Eraser, Lasso] | [Undo, Redo] */}
        <div className={`flex ${isVertical ? 'flex-col' : 'items-center'} gap-1 shrink-0`}>
          <button
            ref={penBtnRef}
            type="button"
            data-testid="hw-tool-pen"
            aria-label="画笔（再次点击调整画笔设置）"
            title="画笔（再次点击打开画笔设置）"
            onClick={() => {
              if (isPenGroup) {
                setPopover((p) => (p === 'brush' ? 'none' : 'brush'));
              } else {
                onSelectBrushTool(lastBrushTool);
                setPopover('none');
              }
            }}
            className={btnCls(isPenGroup)}
          >
            <ActivePenIcon className="h-4 w-4" />
            <span
              style={{ backgroundColor: activeBrushProfile.color }}
              className="absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full ring-1 ring-white dark:ring-slate-900"
            />
          </button>

          <button
            ref={eraserBtnRef}
            type="button"
            data-testid="hw-tool-eraser"
            data-eraser-mode={eraserMode}
            aria-label={eraserMode === 'eraser_pixel' ? '局部橡皮擦（再次点击设置）' : '整笔橡皮擦（再次点击设置）'}
            title={eraserMode === 'eraser_pixel' ? '局部橡皮（再点打开设置）' : '整笔橡皮（再点打开设置）'}
            onClick={() => {
              if (isEraserGroup) {
                setPopover((p) => (p === 'eraser' ? 'none' : 'eraser'));
              } else {
                onSelectEraserMode(eraserMode);
                setPopover('none');
              }
            }}
            className={btnCls(isEraserGroup)}
          >
            <Eraser className="h-4 w-4" />
            <span
              className={`absolute -bottom-0.5 -right-0.5 rounded px-0.5 text-[8px] font-bold leading-tight ${
                isEraserGroup
                  ? 'bg-[#5546F5] text-white'
                  : 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-200'
              }`}
            >
              {eraserMode === 'eraser_pixel' ? '局' : '整'}
            </span>
          </button>

          <button
            type="button"
            data-testid="hw-tool-lasso"
            aria-label="套索选择"
            title="套索选择（圈选移动、缩放、转存笔记或问 AI）"
            onClick={() => {
              onToolChange('lasso');
              setPopover('none');
            }}
            className={btnCls(tool === 'lasso')}
          >
            <Lasso className="h-4 w-4" />
          </button>

          <span
            className={
              isVertical
                ? 'h-px w-6 bg-[#E5E7EB] dark:bg-slate-800 my-0.5'
                : 'h-4 w-px bg-[#E5E7EB] dark:bg-slate-800 mx-1'
            }
          />

          <button
            type="button"
            data-testid="hw-undo-btn"
            aria-label="撤销"
            title="撤销（支持双指轻点）"
            disabled={!canUndo}
            onClick={onUndo}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <Undo2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            data-testid="hw-redo-btn"
            aria-label="重做"
            title="重做（支持三指轻点）"
            disabled={!canRedo}
            onClick={onRedo}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <Redo2 className="h-4 w-4" />
          </button>
        </div>

        {/* Center Group: [Colors] | [Stroke / Eraser Sizes] */}
        <div className={`flex ${isVertical ? 'flex-col' : 'items-center'} gap-2 shrink-0`}>
          <div className={`flex ${isVertical ? 'flex-col' : 'items-center'} gap-1.5`}>
            {quickColors.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`颜色 ${c}`}
                onClick={() => {
                  onUpdateActiveBrush({ color: c });
                  if (isEraserGroup) onSelectBrushTool(lastBrushTool);
                }}
                style={{ backgroundColor: c }}
                className={`h-5 w-5 shrink-0 rounded-full transition-transform ${
                  activeBrushProfile.color === c
                    ? 'scale-110 ring-2 ring-[#5546F5] ring-offset-2 ring-offset-white dark:ring-offset-slate-900'
                    : 'ring-1 ring-black/10 dark:ring-white/20 hover:scale-105'
                }`}
              />
            ))}
          </div>

          {!isVertical && (
            <div className="flex items-center gap-0.5 border-l border-[#E5E7EB] dark:border-slate-800 pl-2">
              {isEraserGroup
                ? [10, 18, 30].map((ew) => (
                    <button
                      key={ew}
                      type="button"
                      aria-label={`橡皮大小 ${ew}`}
                      onClick={() => onEraserWidthChange(ew)}
                      className={`flex h-7 w-7 items-center justify-center rounded-lg text-[11px] font-semibold transition ${
                        Math.abs(eraserWidth - ew) <= 3
                          ? 'bg-[#EEF0FF] text-[#5546F5] dark:bg-indigo-500/20 dark:text-indigo-300'
                          : 'text-[#64748B] hover:bg-[#F3F4F6] dark:text-slate-400 dark:hover:bg-slate-800'
                      }`}
                    >
                      {ew === 10 ? '小' : ew === 18 ? '中' : '大'}
                    </button>
                  ))
                : (activeBrush === 'highlighter' ? [3.5, 5.0, 7.5] : [1.6, 2.8, 4.6]).map((w) => (
                    <button
                      key={w}
                      type="button"
                      aria-label={`笔迹粗细 ${w}`}
                      onClick={() => onUpdateActiveBrush({ width: w })}
                      className={`flex h-7 w-7 items-center justify-center rounded-lg transition ${
                        Math.abs(activeBrushProfile.width - w) < 0.5
                          ? 'bg-[#EEF0FF] ring-1 ring-[#5546F5]/30 dark:bg-indigo-500/20'
                          : 'hover:bg-[#F3F4F6] dark:hover:bg-slate-800'
                      }`}
                    >
                      <span
                        style={{
                          width: Math.min(11, Math.max(3, w * 1.8)),
                          height: Math.min(11, Math.max(3, w * 1.8)),
                          backgroundColor: activeBrushProfile.color,
                        }}
                        className="rounded-full block"
                      />
                    </button>
                  ))}
            </div>
          )}
        </div>

        {/* Right Group: [Zoom] | [Arc Shortcut, More] */}
        <div className={`flex ${isVertical ? 'flex-col' : 'items-center'} gap-1 shrink-0`}>
          {!isVertical && (
            <div className="hidden sm:flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[11px] font-mono text-[#64748B] dark:text-slate-300">
              <button
                type="button"
                aria-label="缩小画布"
                onClick={() => onZoomChange(Math.max(50, zoom - 15))}
                className="rounded-md p-1 hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onZoomChange(100)}
                className="rounded-md px-1.5 py-0.5 font-semibold hover:bg-[#F3F4F6] dark:hover:bg-slate-800"
                title="点击重置 100%"
              >
                {zoom}%
              </button>
              <button
                type="button"
                aria-label="放大画布"
                onClick={() => onZoomChange(Math.min(300, zoom + 15))}
                className="rounded-md p-1 hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {onOpenArcQuickBarCenter && (
            <button
              type="button"
              data-testid="hw-arc-trigger-btn"
              aria-label="弧形快捷工具栏"
              title="呼出弧形快捷工具栏（亦可在纸面笔尖长按呼出）"
              onClick={() => {
                setPopover('none');
                onOpenArcQuickBarCenter();
              }}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Compass className="h-4 w-4" />
            </button>
          )}

          <button
            ref={moreBtnRef}
            type="button"
            data-testid="hw-more-menu-btn"
            aria-label="更多工具与设置"
            aria-expanded={popover === 'more'}
            title="更多工具、UML图形、手势与防误触设置"
            onClick={() => setPopover((p) => (p === 'more' ? 'none' : 'more'))}
            className={btnCls(popover === 'more' || (isExtraToolActive && tool !== 'lasso'))}
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </div>
      </div>

      {renderPortalPopover()}
    </>
  );
};
