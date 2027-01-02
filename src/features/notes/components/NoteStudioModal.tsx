import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudOff,
  Code2,
  Copy,
  Download,
  FileText,
  Flame,
  GripVertical,
  Heading,
  Image as ImageIcon,
  Layers,
  LayoutList,
  Loader2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PenTool,
  Plus,
  Sigma,
  Sparkles,
  Star,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type {
  HandwritingBrushProfile,
  HandwritingBrushTool,
  HandwritingPage,
  HandwritingShapeElement,
  HandwritingShapeKind,
  HandwritingStroke,
  HandwritingTextElement,
  HandwritingTool,
  PencilHardwareAction,
  PersonalNoteAiAction,
  PersonalNoteBlock,
  PersonalNoteDetail,
} from '../../../../shared/contracts/index.ts';
import { RichContent } from '../../../components/RichContent';
import { isPageNonBlank } from '../../handwriting/engine/geometry';
import {
  computeArcToolbarLayout,
  hitTestArcItems,
  type ArcToolbarLayout,
} from '../../handwriting/engine/arcLayout';
import { subscribeNativePencilEvents } from '../../handwriting/engine/pencilBridge';
import {
  loadHandwritingPrefs,
  makeLocalId,
  saveHandwritingPrefs,
} from '../../handwriting/storage/handwritingStorage';
import { HandwritingToolbar } from '../../handwriting/components/HandwritingToolbar';
import {
  HandwritingCanvasStage,
  type HandwritingCanvasStageHandle,
} from '../../handwriting/components/HandwritingCanvasStage';
import {
  ARC_PRIMARY_ITEMS,
  ArcQuickToolbar,
  buildArcSecondaryItems,
  type ArcPrimaryAction,
  type ArcSecondaryAction,
} from '../../handwriting/components/ArcQuickToolbar';
import { personalNotesApi } from '../api';
import { usePersonalNoteEditor } from '../hooks/usePersonalNoteEditor';
import {
  downloadNoteAsEditableBackup,
  downloadPageAsPng,
  exportNoteToPdfPrint,
  renderHandwritingPageThumbnail,
  renderPageToHdPngDataUrl,
  renderSelectionToVisionDataUrl,
} from '../utils/noteExporter';

export type NoteStudioMode = 'handwriting' | 'hybrid' | 'reading';

export interface NoteStudioModalProps {
  userId: string;
  noteId?: string | null;
  target?: {
    targetType: 'question' | 'chapter' | 'kp';
    targetId: string;
    courseId?: string | null;
    title?: string;
    ensureHandwritingPage?: boolean;
  } | null;
  initialMode?: NoteStudioMode;
  /** Optional explicit page index to open directly to */
  initialPageIndex?: number | null;
  /** Optional flag to append a blank page immediately upon load */
  appendBlankPageOnLoad?: boolean;
  /** Optional split-screen learning reference pane (Textbook chapter, KP summary, Question review) */
  leftReferencePane?: {
    title: string;
    subtitle?: string;
    content: React.ReactNode;
    quoteMarkdown?: string;
    questionNav?: {
      label: string;
      canPrev: boolean;
      canNext: boolean;
      onPrev: () => void;
      onNext: () => void;
    };
  } | null;
  onSaved?: (note: PersonalNoteDetail) => void;
  onClose: () => void;
}

const AI_ACTIONS: Array<{ id: PersonalNoteAiAction; label: string; needsImage?: boolean }> = [
  { id: 'ocr_text', label: '识别手写为文字', needsImage: true },
  { id: 'to_latex', label: '公式转 LaTeX', needsImage: true },
  { id: 'check_derivation', label: '检查推导过程', needsImage: true },
  { id: 'check_uml', label: '检查 UML 关系', needsImage: true },
  { id: 'explain_step', label: '解释选中步骤' },
  { id: 'summarize', label: '生成考前速记' },
  { id: 'generate_quiz', label: '基于笔记出题' },
];

export const NoteStudioModal: React.FC<NoteStudioModalProps> = ({
  userId,
  noteId = null,
  target = null,
  initialMode = 'handwriting',
  initialPageIndex = null,
  appendBlankPageOnLoad = false,
  leftReferencePane = null,
  onSaved,
  onClose,
}) => {
  const editor = usePersonalNoteEditor({
    userId,
    noteId,
    target,
    enabled: true,
    initialPageIndex,
    appendBlankPageOnLoad,
    onSaved,
  });

  const [prefs, setPrefs] = useState(() => loadHandwritingPrefs(userId));
  const [mode, setMode] = useState<NoteStudioMode>(initialMode);
  const [readingLayout, setReadingLayout] = useState<'scroll' | 'flip'>('scroll');
  const [tool, setTool] = useState<HandwritingTool>(() => loadHandwritingPrefs(userId).lastBrushTool || 'pen');
  const [prevTool, setPrevTool] = useState<HandwritingTool>('eraser_stroke');
  const [shapeKind, setShapeKind] = useState<HandwritingShapeKind>('arrow');
  const [zoom, setZoom] = useState(100);
  const [stylusDetected, setStylusDetected] = useState(false);
  const [thumbStripOpen, setThumbStripOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [exportIncludeBg, setExportIncludeBg] = useState(true);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [leftPct, setLeftPct] = useState(38);
  const [toast, setToast] = useState('');

  // AI Assist panel state (strictly explicit user-triggered — ZERO automatic Token usage!)
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [aiAction, setAiAction] = useState<PersonalNoteAiAction>('ocr_text');
  const [aiCustomPrompt, setAiCustomPrompt] = useState('');
  const [aiImageDataUrl, setAiImageDataUrl] = useState<string>('');
  const [aiRunning, setAiRunning] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiResult, setAiResult] = useState<{
    contentMarkdown: string;
    model: string;
    totalTokens: number;
  } | null>(null);

  // Arc Quick Toolbar state
  const [arcState, setArcState] = useState<{
    open: boolean;
    anchorX: number;
    anchorY: number;
    isSliding: boolean;
    hovered: { ring: 'primary' | 'secondary'; index: number } | null;
  }>({ open: false, anchorX: 0, anchorY: 0, isSliding: false, hovered: null });

  const [isLandscape, setIsLandscape] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 900 && window.innerWidth > window.innerHeight : true
  );

  const stageRef = useRef<HandwritingCanvasStageHandle | null>(null);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const draggingSplitRef = useRef(false);
  const imgInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onResize = () => setIsLandscape(window.innerWidth >= 900 && window.innerWidth > window.innerHeight);
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  // Broadcast handwriting active so GlobalAiTeacher FAB hides and GlobalSelectionPopover never interferes
  useEffect(() => {
    document.documentElement.dataset.handwritingActive = 'true';
    window.dispatchEvent(new CustomEvent('ec:handwriting-active', { detail: { active: true } }));
    return () => {
      delete document.documentElement.dataset.handwritingActive;
      window.dispatchEvent(new CustomEvent('ec:handwriting-active', { detail: { active: false } }));
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(''), 2500);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Resizable split divider when leftReferencePane is present
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!draggingSplitRef.current || !splitContainerRef.current) return;
      const r = splitContainerRef.current.getBoundingClientRect();
      const pct = ((e.clientX - r.left) / Math.max(1, r.width)) * 100;
      setLeftPct(Math.max(25, Math.min(55, Math.round(pct))));
    };
    const onUp = () => {
      draggingSplitRef.current = false;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  const updatePrefs = useCallback(
    (patch: Partial<typeof prefs> | ((prev: typeof prefs) => typeof prefs)) => {
      setPrefs((prev) => {
        const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
        saveHandwritingPrefs(userId, next);
        return next;
      });
    },
    [userId]
  );

  const switchTool = useCallback(
    (nextTool: HandwritingTool) => {
      setTool((cur) => {
        if (cur !== nextTool) setPrevTool(cur);
        return nextTool;
      });
      if (nextTool === 'pen' || nextTool === 'ballpoint' || nextTool === 'highlighter') {
        updatePrefs((prev) => ({ ...prev, lastBrushTool: nextTool }));
      } else if (nextTool === 'eraser_stroke' || nextTool === 'eraser_pixel') {
        updatePrefs((prev) => ({ ...prev, eraserMode: nextTool }));
      }
    },
    [updatePrefs]
  );

  const activeBrushKey: HandwritingBrushTool =
    tool === 'pen' || tool === 'ballpoint' || tool === 'highlighter' ? tool : prefs.lastBrushTool || 'pen';
  const activeBrushProfile: HandwritingBrushProfile = prefs.brushProfiles[activeBrushKey];

  const handleUpdateActiveBrush = useCallback(
    (patch: Partial<HandwritingBrushProfile>) => {
      updatePrefs((prev) => {
        const key: HandwritingBrushTool =
          tool === 'pen' || tool === 'ballpoint' || tool === 'highlighter'
            ? tool
            : prev.lastBrushTool || 'pen';
        const updatedProfile = { ...prev.brushProfiles[key], ...patch };
        return {
          ...prev,
          penColor: key === 'pen' ? updatedProfile.color : prev.penColor,
          penWidth: key === 'pen' ? updatedProfile.width : prev.penWidth,
          pressureEnabled: key === 'pen' ? updatedProfile.pressureEnabled : prev.pressureEnabled,
          brushProfiles: { ...prev.brushProfiles, [key]: updatedProfile },
        };
      });
    },
    [tool, updatePrefs]
  );

  // Arc Quick Toolbar wiring
  const arcSecondaryItems = useMemo(
    () =>
      buildArcSecondaryItems({
        tool,
        eraserMode: prefs.eraserMode,
        presetColors: activeBrushProfile.presetColors,
      }),
    [tool, prefs.eraserMode, activeBrushProfile.presetColors]
  );

  const arcLayout: ArcToolbarLayout | null = useMemo(() => {
    if (!arcState.open || typeof window === 'undefined') return null;
    const safeBounds = stageRef.current?.getSafeViewportBounds() || undefined;
    return computeArcToolbarLayout({
      anchorX: arcState.anchorX,
      anchorY: arcState.anchorY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      safeBounds,
      handedness: prefs.handedness,
      primaryCount: ARC_PRIMARY_ITEMS.length,
      secondaryCount: arcSecondaryItems.length,
    });
  }, [arcState.open, arcState.anchorX, arcState.anchorY, prefs.handedness, arcSecondaryItems.length]);

  const arcLayoutRef = useRef(arcLayout);
  arcLayoutRef.current = arcLayout;
  const arcSecRef = useRef(arcSecondaryItems);
  arcSecRef.current = arcSecondaryItems;

  const openArcAt = useCallback((pos: { clientX: number; clientY: number; viaSlide: boolean }) => {
    setArcState({ open: true, anchorX: pos.clientX, anchorY: pos.clientY, isSliding: pos.viaSlide, hovered: null });
  }, []);

  const openArcCenter = useCallback(() => {
    const b = stageRef.current?.getSafeViewportBounds();
    const cx = b ? Math.round((b.left + b.right) / 2) : Math.round(window.innerWidth * 0.5);
    const cy = b ? Math.round((b.top + b.bottom) / 2) : Math.round(window.innerHeight * 0.5);
    openArcAt({ clientX: cx, clientY: cy, viaSlide: false });
  }, [openArcAt]);

  const execArcPrimary = useCallback(
    (id: ArcPrimaryAction['id']) => {
      if (id === 'undo') editor.undo();
      else if (id === 'eraser') switchTool(prefs.eraserMode || 'eraser_stroke');
      else switchTool(id);
      setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }));
    },
    [editor, prefs.eraserMode, switchTool]
  );

  const execArcSecondary = useCallback(
    (item: ArcSecondaryAction) => {
      if (item.kind === 'color') {
        handleUpdateActiveBrush({ color: String(item.value) });
        if (tool === 'eraser_stroke' || tool === 'eraser_pixel') switchTool(prefs.lastBrushTool || 'pen');
      } else if (item.kind === 'width') {
        handleUpdateActiveBrush({ width: Number(item.value) });
      } else if (item.kind === 'eraser_mode') {
        updatePrefs({ eraserMode: item.value as 'eraser_stroke' | 'eraser_pixel' });
        switchTool(item.value as 'eraser_stroke' | 'eraser_pixel');
      } else if (item.kind === 'eraser_size') {
        updatePrefs({ eraserWidth: Number(item.value) });
      } else if (item.kind === 'shape_kind') {
        setShapeKind(item.value as HandwritingShapeKind);
        switchTool('shape');
      }
      setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }));
    },
    [handleUpdateActiveBrush, prefs.lastBrushTool, switchTool, tool, updatePrefs]
  );

  const handleArcSlideMove = useCallback((clientX: number, clientY: number) => {
    const lay = arcLayoutRef.current;
    if (!lay) return;
    const hit = hitTestArcItems(clientX, clientY, lay, 32);
    setArcState((prev) => {
      if (!prev.open) return prev;
      if (prev.hovered?.ring === hit?.ring && prev.hovered?.index === hit?.index) return prev;
      return { ...prev, hovered: hit };
    });
  }, []);

  const handleArcSlideEnd = useCallback(
    (clientX: number, clientY: number, cancelled: boolean) => {
      const lay = arcLayoutRef.current;
      if (cancelled || !lay) {
        setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }));
        return;
      }
      const hit = hitTestArcItems(clientX, clientY, lay, 34);
      if (hit) {
        if (hit.ring === 'primary') {
          const item = ARC_PRIMARY_ITEMS[hit.index];
          if (item) execArcPrimary(item.id);
        } else {
          const sec = arcSecRef.current[hit.index];
          if (sec) execArcSecondary(sec);
        }
        return;
      }
      if (Math.hypot(clientX - lay.anchorX, clientY - lay.anchorY) <= 46) {
        setArcState((prev) => ({ ...prev, isSliding: false, hovered: null }));
      } else {
        setArcState((prev) => ({ ...prev, open: false, isSliding: false, hovered: null }));
      }
    },
    [execArcPrimary, execArcSecondary]
  );

  // Native Apple Pencil bridge events
  useEffect(() => {
    const runAction = (action: PencilHardwareAction) => {
      if (action === 'off') return;
      if (action === 'toggle_eraser') {
        switchTool(
          tool === 'eraser_stroke' || tool === 'eraser_pixel'
            ? prefs.lastBrushTool || 'pen'
            : prefs.eraserMode || 'eraser_stroke'
        );
      } else if (action === 'toggle_last_tool') {
        switchTool(prevTool);
      } else if (action === 'open_quick_bar' || action === 'open_color_panel') {
        openArcCenter();
      }
    };
    return subscribeNativePencilEvents((detail) => {
      if (detail.type === 'double_tap') runAction(prefs.barrelDoubleTapAction);
      else if (detail.type === 'squeeze') runAction(prefs.squeezeAction);
    });
  }, [openArcCenter, prefs.barrelDoubleTapAction, prefs.eraserMode, prefs.lastBrushTool, prefs.squeezeAction, prevTool, switchTool, tool]);

  const handleCloseSafe = async () => {
    stageRef.current?.commitInProgressStroke();
    await editor.flushNow();
    onClose();
  };

  // Trigger AI Assist on active page OR lasso-selected region (strictly user-triggered!)
  const openAiAssistWithSelection = (selectionPayload?: {
    strokes: HandwritingStroke[];
    shapes: HandwritingShapeElement[];
    texts: HandwritingTextElement[];
  }) => {
    stageRef.current?.commitInProgressStroke();
    let img = '';
    if (selectionPayload && editor.activePage) {
      img = renderSelectionToVisionDataUrl(selectionPayload, editor.activePage.width, editor.activePage.height);
    } else if (editor.activePage && isPageNonBlank(editor.activePage)) {
      img = renderPageToHdPngDataUrl(editor.activePage, { includePaperBackground: false, maxEdgePx: 1200 });
    }
    setAiImageDataUrl(img);
    setAiAction(img ? 'ocr_text' : 'summarize');
    setAiError('');
    setAiResult(null);
    setAiPanelOpen(true);
  };

  const handleRunAiAssist = async () => {
    if (!editor.note || aiRunning) return;
    setAiRunning(true);
    setAiError('');
    try {
      await editor.flushNow();
      const res = await personalNotesApi.aiAssist(editor.note.id, {
        action: aiAction,
        imageDataUrl: aiImageDataUrl || undefined,
        textContext: editor.note.plainText,
        customPrompt: aiCustomPrompt.trim() || undefined,
      });
      setAiResult({
        contentMarkdown: res.contentMarkdown,
        model: res.model,
        totalTokens: res.usage.totalTokens,
      });
    } catch (err) {
      setAiError((err as Error).message || 'AI 识别/分析失败');
    } finally {
      setAiRunning(false);
    }
  };

  const handleApplyAiResult = (strategy: 'append' | 'replace_text') => {
    if (!aiResult) return;
    const actionLabel = AI_ACTIONS.find((a) => a.id === aiAction)?.label || 'AI 助教';
    if (strategy === 'replace_text') {
      if (!window.confirm('确认使用 AI 整理结果替换现有文字内容块？（原始手写笔迹将完整保留）')) return;
      editor.updateBlocks((blocks) => [
        ...blocks.filter((b) => b.type === 'handwriting' || b.type === 'image'),
        { id: makeLocalId('blk'), type: 'ai_quote', sourceLabel: `${actionLabel} · ${aiResult.model}`, markdown: aiResult.contentMarkdown },
      ]);
    } else {
      editor.updateBlocks((blocks) => [
        ...blocks,
        { id: makeLocalId('blk'), type: 'ai_quote', sourceLabel: `${actionLabel} · ${aiResult.model}`, markdown: aiResult.contentMarkdown },
      ]);
    }
    setToast(strategy === 'replace_text' ? '已替换文字块（保留原手写）' : '已追加到笔记内容块');
    setAiPanelOpen(false);
    setMode('hybrid');
  };

  // Hybrid block insertion helpers
  const insertBlock = (kind: PersonalNoteBlock['type']) => {
    if (kind === 'handwriting') {
      const pg = editor.addPage();
      if (pg) setMode('handwriting');
      return;
    }
    if (kind === 'image') {
      imgInputRef.current?.click();
      return;
    }
    editor.updateBlocks((blocks) => {
      if (kind === 'heading') return [...blocks, { id: makeLocalId('blk'), type: 'heading', level: 2, text: '小节标题' }];
      if (kind === 'formula') return [...blocks, { id: makeLocalId('blk'), type: 'formula', latex: '2^n - 2', caption: '' }];
      if (kind === 'code') return [...blocks, { id: makeLocalId('blk'), type: 'code', language: 'cpp', code: '// 在此输入代码' }];
      return [...blocks, { id: makeLocalId('blk'), type: 'text', markdown: '' }];
    });
  };

  const handleUploadImageBlock = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      if (dataUrl.startsWith('data:image/')) {
        editor.updateBlocks((blocks) => [
          ...blocks,
          { id: makeLocalId('blk'), type: 'image', dataUrl, caption: file.name },
        ]);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleInsertReferenceQuote = () => {
    if (!leftReferencePane?.quoteMarkdown) return;
    editor.updateBlocks((blocks) => [
      ...blocks,
      {
        id: makeLocalId('blk'),
        type: 'ai_quote',
        sourceLabel: leftReferencePane.title,
        markdown: leftReferencePane.quoteMarkdown!.slice(0, 1200),
      },
    ]);
    setToast('已引用到混合笔记');
  };

  const isDarkTheme =
    typeof document !== 'undefined' &&
    (document.documentElement.dataset.theme === 'dark' || document.documentElement.classList.contains('dark'));
  const darkPaper = isDarkTheme && !prefs.keepWhitePaperInDarkMode;

  const pages = editor.hwDoc?.pages || [];
  const activePageIdx = editor.activePage ? Math.max(0, pages.findIndex((p) => p.id === editor.activePage!.id)) : 0;
  const pageMap = useMemo(() => new Map<string, HandwritingPage>(pages.map((p) => [p.id, p])), [pages]);

  // Cached thumbnails for hybrid & thumbnail strip
  const pageThumbnails = useMemo(() => {
    const map = new Map<string, string | null>();
    if (!thumbStripOpen && mode !== 'hybrid' && mode !== 'reading') return map;
    for (const p of pages) {
      map.set(p.id, renderHandwritingPageThumbnail(p, mode === 'reading' ? 900 : 320));
    }
    return map;
  }, [pages, thumbStripOpen, mode]);

  const toolbarElement = (
    <HandwritingToolbar
      tool={tool}
      lastBrushTool={prefs.lastBrushTool || 'pen'}
      activeBrushProfile={activeBrushProfile}
      shapeKind={shapeKind}
      eraserMode={prefs.eraserMode}
      eraserWidth={prefs.eraserWidth}
      eraserAutoReturnToPen={prefs.eraserAutoReturnToPen}
      inputMode={prefs.inputMode}
      handedness={prefs.handedness}
      paperStyle={editor.activePage?.template || 'grid'}
      orientation={editor.activePage?.orientation || 'portrait'}
      keepWhitePaper={prefs.keepWhitePaperInDarkMode}
      toolbarPosition={prefs.toolbarPosition}
      longPressQuickBarEnabled={prefs.longPressQuickBarEnabled}
      longPressDelayMs={prefs.longPressDelayMs}
      twoFingerTapUndo={prefs.twoFingerTapUndo}
      threeFingerTapRedo={prefs.threeFingerTapRedo}
      hoverPreviewEnabled={prefs.hoverPreviewEnabled}
      sideButtonAction={prefs.sideButtonAction}
      barrelDoubleTapAction={prefs.barrelDoubleTapAction}
      squeezeAction={prefs.squeezeAction}
      zoom={zoom}
      canUndo={editor.canUndo}
      canRedo={editor.canRedo}
      stylusDetected={stylusDetected}
      onToolChange={switchTool}
      onSelectBrushTool={(b) => switchTool(b)}
      onUpdateActiveBrush={handleUpdateActiveBrush}
      onSelectEraserMode={(m) => {
        updatePrefs({ eraserMode: m });
        switchTool(m);
      }}
      onEraserWidthChange={(w) => updatePrefs({ eraserWidth: w })}
      onEraserAutoReturnToggle={() => updatePrefs({ eraserAutoReturnToPen: !prefs.eraserAutoReturnToPen })}
      onShapeKindChange={setShapeKind}
      onInputModeChange={(m) => updatePrefs({ inputMode: m })}
      onHandednessChange={(h) => updatePrefs({ handedness: h })}
      onPaperStyleChange={(tpl) => {
        updatePrefs({ defaultPaperStyle: tpl });
        editor.mutateActivePage((p) => ({ ...p, template: tpl }), false);
      }}
      onOrientationChange={(ori) => {
        updatePrefs({ defaultOrientation: ori });
        editor.mutateActivePage(
          (p) => ({
            ...p,
            orientation: ori,
            width: ori === 'landscape' ? 1414 : 1000,
            height: ori === 'landscape' ? 1000 : 1414,
          }),
          false
        );
      }}
      onKeepWhitePaperToggle={() => updatePrefs({ keepWhitePaperInDarkMode: !prefs.keepWhitePaperInDarkMode })}
      onToolbarPositionChange={(pos) => updatePrefs({ toolbarPosition: pos })}
      onGesturePrefChange={(patch) => updatePrefs(patch)}
      onOpenArcQuickBarCenter={openArcCenter}
      onZoomChange={setZoom}
      onUndo={editor.undo}
      onRedo={editor.redo}
      onClearPage={editor.clearActivePage}
    />
  );

  return (
    <div
      data-testid="note-studio-modal"
      data-note-mode={mode}
      className="fixed inset-0 h-[100dvh] z-[85] flex flex-col bg-[#F5F6F8] dark:bg-slate-950 overflow-hidden"
    >
      {/* Hidden file input for Image blocks */}
      <input
        ref={imgInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          handleUploadImageBlock(e.target.files?.[0] || null);
          e.target.value = '';
        }}
      />

      {/* Unified Calm Light-First Top Bar (matches HandwritingWorkbenchModal 1:1!) */}
      <div
        data-testid="note-studio-topbar"
        className="flex h-11 items-center justify-between gap-2 border-b border-[#E5E7EB] dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-[#1F2937] dark:text-slate-100 shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            data-testid="note-studio-back-btn"
            onClick={() => void handleCloseSafe()}
            className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white transition whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-4 w-4" /> 返回
          </button>

          <span className="h-4 w-px bg-[#E5E7EB] dark:bg-slate-800 shrink-0" />

          {editor.note ? (
            <input
              type="text"
              data-testid="note-studio-title-input"
              value={editor.note.title}
              readOnly={mode === 'reading'}
              onChange={(e) => editor.updateMeta({ title: e.target.value })}
              placeholder="输入笔记标题..."
              className="ec-hw-allow-select min-w-0 flex-1 max-w-sm rounded-lg bg-transparent hover:bg-[#F3F4F6] focus:bg-[#F9FAFB] dark:hover:bg-slate-800 dark:focus:bg-slate-800 px-2 py-1 text-xs font-semibold text-[#1F2937] dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-[#5546F5]/40 transition"
            />
          ) : (
            <span className="text-xs text-[#64748B]">加载笔记中...</span>
          )}
        </div>

        {/* Mode Switcher: 手写 | 混合 | 阅读 */}
        <div className="inline-flex items-center rounded-lg bg-[#F3F4F6] dark:bg-slate-800 p-0.5 text-xs shrink-0">
          {(
            [
              ['handwriting', '手写', PenTool],
              ['hybrid', '混合', LayoutList],
              ['reading', '阅读', BookOpen],
            ] as Array<[NoteStudioMode, string, React.FC<{ className?: string }>]>
          ).map(([mKey, lbl, Icon]) => (
            <button
              key={mKey}
              type="button"
              data-testid={`note-mode-${mKey}`}
              onClick={() => {
                stageRef.current?.commitInProgressStroke();
                setMode(mKey);
              }}
              className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 font-semibold transition whitespace-nowrap ${
                mode === mKey
                  ? 'bg-white dark:bg-slate-700 text-[#5546F5] dark:text-indigo-300 shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-black/5 dark:ring-white/10'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#1F2937] dark:hover:text-slate-200'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{lbl}</span>
            </button>
          ))}
        </div>

        {/* Right Quick Controls */}
        <div className="flex items-center gap-1 shrink-0">
          {/* Sync Status */}
          <span
            data-testid="note-sync-status"
            title={editor.syncError || editor.syncStatus}
            onClick={() => {
              if (editor.syncStatus === 'error' || editor.syncStatus === 'offline') editor.retrySync();
            }}
            className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium cursor-pointer ${
              editor.syncStatus === 'conflict' || editor.syncStatus === 'error' || editor.syncStatus === 'offline'
                ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300'
                : 'text-[#64748B] dark:text-slate-400'
            }`}
          >
            {editor.syncStatus === 'syncing' || editor.syncStatus === 'loading' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#5546F5]" />
            ) : editor.syncStatus === 'offline' || editor.syncStatus === 'error' ? (
              <>
                <CloudOff className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                <span className="hidden md:inline">{editor.syncStatus === 'offline' ? '离线' : '重试'}</span>
              </>
            ) : editor.syncStatus === 'conflict' ? (
              <>
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                <span>冲突</span>
              </>
            ) : editor.syncStatus === 'local_saved' ? (
              <>
                <Cloud className="h-3.5 w-3.5 text-indigo-500" />
                <span className="hidden lg:inline">本地已存</span>
              </>
            ) : editor.syncStatus === 'saved' ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                <span className="hidden lg:inline">已保存</span>
              </>
            ) : (
              <Cloud className="h-3.5 w-3.5 text-slate-400" />
            )}
          </span>

          {editor.note && (
            <>
              <button
                type="button"
                data-testid="note-star-btn"
                title={editor.note.isStarred ? '取消星标' : '标星'}
                onClick={() => editor.updateMeta({ isStarred: !editor.note!.isStarred })}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition ${
                  editor.note.isStarred
                    ? 'bg-amber-50 dark:bg-amber-500/20 text-amber-500'
                    : 'text-[#64748B] hover:bg-[#F3F4F6] hover:text-amber-500 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Star className={`h-4 w-4 ${editor.note.isStarred ? 'fill-amber-400' : ''}`} />
              </button>

              <button
                type="button"
                data-testid="note-exam-focus-btn"
                title={editor.note.isExamFocus ? '已标考前重点' : '标记考前重点'}
                onClick={() => editor.updateMeta({ isExamFocus: !editor.note!.isExamFocus })}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition ${
                  editor.note.isExamFocus
                    ? 'bg-rose-50 dark:bg-rose-500/20 text-rose-500'
                    : 'text-[#64748B] hover:bg-[#F3F4F6] hover:text-rose-500 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Flame className="h-4 w-4" />
              </button>

              <button
                type="button"
                data-testid="note-ai-assist-btn"
                onClick={() => openAiAssistWithSelection()}
                className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#EEF0FF] dark:bg-indigo-500/20 px-2.5 text-xs font-semibold text-[#5546F5] dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/30 whitespace-nowrap transition"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span className="hidden md:inline">AI 助手</span>
              </button>
            </>
          )}

          {leftReferencePane && isLandscape && (
            <button
              type="button"
              onClick={() => setLeftCollapsed((v) => !v)}
              title={leftCollapsed ? '展开左侧学习内容' : '全屏专注笔记'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 transition"
            >
              {leftCollapsed ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
          )}

          {/* Export & More Menu */}
          <div className="relative">
            <button
              type="button"
              data-testid="note-studio-more-btn"
              onClick={() => setMoreMenuOpen((v) => !v)}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 transition"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
            {moreMenuOpen && editor.note && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setMoreMenuOpen(false)} />
                <div
                  data-testid="note-studio-more-menu"
                  className="absolute right-0 top-9 z-50 w-52 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2 shadow-2xl text-xs text-slate-700 dark:text-slate-200 space-y-1"
                >
                  <label className="flex items-center justify-between px-2 py-1 text-[11px] text-slate-500 cursor-pointer">
                    <span>导出保留纸张底纹</span>
                    <input
                      type="checkbox"
                      checked={exportIncludeBg}
                      onChange={(e) => setExportIncludeBg(e.target.checked)}
                    />
                  </label>
                  {editor.activePage && (
                    <button
                      type="button"
                      data-testid="note-export-png-btn"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        downloadPageAsPng(editor.activePage!, editor.note!.title, activePageIdx, exportIncludeBg);
                      }}
                      className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold whitespace-nowrap"
                    >
                      <Download className="h-3.5 w-3.5 text-indigo-600" /> 导出当前页 PNG
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="note-export-pdf-btn"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      const ok = exportNoteToPdfPrint(editor.note!, { includePaperBackground: exportIncludeBg });
                      if (!ok) setToast('请允许浏览器打开打印/PDF 窗口');
                    }}
                    className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold whitespace-nowrap"
                  >
                    <FileText className="h-3.5 w-3.5 text-rose-600" /> 导出多页 PDF
                  </button>
                  <button
                    type="button"
                    data-testid="note-export-json-btn"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      downloadNoteAsEditableBackup(editor.note!);
                    }}
                    className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5 text-emerald-600" /> 导出可编辑备份 JSON
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Storage Quota / Local Persistence Warning */}
      {editor.storageWarning && (
        <div
          data-testid="note-storage-warning-banner"
          className="flex items-center gap-2 border-b border-rose-300 bg-rose-50 px-4 py-1.5 text-xs font-semibold text-rose-800 shrink-0"
        >
          <AlertTriangle className="h-3.5 w-3.5 text-rose-600 shrink-0" />
          {editor.storageWarning}
        </div>
      )}

      {/* Multi-Device Conflict Resolution Banner */}
      {editor.syncStatus === 'conflict' && editor.conflictInfo && (
        <div
          data-testid="note-conflict-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-950 shrink-0"
        >
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2 font-bold">
              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
              另一设备已更新该笔记（云端版本 v{editor.conflictInfo.serverNote.revision}），已同时保留双方内容：
            </div>
            {editor.conflictInfo.reasons.length > 0 && (
              <div className="pl-6 text-[11px] text-amber-800">
                {editor.conflictInfo.reasons.join('；')}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {editor.conflictInfo.canSafeMerge && (
              <button
                type="button"
                data-testid="note-conflict-merge-btn"
                onClick={() => void editor.resolveConflict('safe_merge').then(() => setToast('已安全合并双方修改'))}
                className="rounded-lg bg-emerald-600 px-2.5 py-1 font-bold text-white hover:bg-emerald-700"
              >
                安全合并
              </button>
            )}
            <button
              type="button"
              data-testid="note-conflict-copy-btn"
              onClick={() => void editor.resolveConflict('save_conflict_copy').then(() => setToast('已保存本机为冲突副本'))}
              className="rounded-lg bg-indigo-600 px-2.5 py-1 font-bold text-white hover:bg-indigo-700"
            >
              另存为冲突副本
            </button>
            <button
              type="button"
              data-testid="note-conflict-server-btn"
              onClick={() => void editor.resolveConflict('keep_server').then(() => setToast('已采用云端最新版本'))}
              className="rounded-lg border border-amber-400 bg-white px-2.5 py-1 font-semibold text-amber-900"
            >
              采用云端版本
            </button>
            <button
              type="button"
              data-testid="note-conflict-overwrite-btn"
              onClick={() => {
                if (!window.confirm('确认使用本机内容覆盖云端最新版本吗？')) return;
                void editor.resolveConflict('overwrite_server').then(() => setToast('已覆盖云端版本'));
              }}
              className="rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1 font-semibold text-rose-700"
            >
              保留本机（确认覆盖）
            </button>
          </div>
        </div>
      )}

      {/* Main Split / Full Workspace */}
      <div ref={splitContainerRef} className="flex-1 min-h-0 flex flex-row overflow-hidden relative">
        {toast && (
          <div className="pointer-events-none fixed top-14 left-1/2 -translate-x-1/2 z-[88] rounded-full bg-slate-900/92 px-3.5 py-1 text-xs font-semibold text-white shadow-lg">
            {toast}
          </div>
        )}

        {/* Optional Split-Screen Reference Pane (Textbook / KP / Mistake) */}
        {leftReferencePane && isLandscape && !leftCollapsed && (
          <>
            <div
              data-testid="note-studio-left-reference"
              style={{ width: `${leftPct}%` }}
              className="flex flex-col border-r border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 min-h-0 shrink-0"
            >
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 px-3.5 py-2 shrink-0">
                <div className="min-w-0">
                  <div className="text-xs font-extrabold text-slate-900 dark:text-slate-100 truncate">
                    {leftReferencePane.title}
                  </div>
                  {leftReferencePane.subtitle && (
                    <div className="text-[10px] text-slate-400 truncate">{leftReferencePane.subtitle}</div>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {leftReferencePane.questionNav && (
                    <div className="flex items-center gap-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-0.5">
                      <button
                        type="button"
                        data-testid="note-studio-prev-q"
                        disabled={!leftReferencePane.questionNav.canPrev}
                        onClick={async () => {
                          await editor.flushNow();
                          leftReferencePane.questionNav?.onPrev();
                        }}
                        className="rounded p-1 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 disabled:opacity-35"
                        title="上一题"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <span className="px-1 text-[10px] font-bold text-slate-600 dark:text-slate-300 tabular-nums">
                        {leftReferencePane.questionNav.label}
                      </span>
                      <button
                        type="button"
                        data-testid="note-studio-next-q"
                        disabled={!leftReferencePane.questionNav.canNext}
                        onClick={async () => {
                          await editor.flushNow();
                          leftReferencePane.questionNav?.onNext();
                        }}
                        className="rounded p-1 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 disabled:opacity-35"
                        title="下一题"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                  {leftReferencePane.quoteMarkdown && (
                    <button
                      type="button"
                      data-testid="note-quote-reference-btn"
                      onClick={handleInsertReferenceQuote}
                      className="rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100 whitespace-nowrap shrink-0"
                    >
                      引用到笔记
                    </button>
                  )}
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-4">{leftReferencePane.content}</div>
            </div>
            <div
              onPointerDown={(e) => {
                e.preventDefault();
                draggingSplitRef.current = true;
              }}
              className="flex w-1.5 cursor-col-resize items-center justify-center bg-[#E5E7EB]/70 dark:bg-slate-800 hover:bg-[#5546F5]/40 shrink-0 touch-none"
            >
              <GripVertical className="h-4 w-4 text-slate-500" />
            </div>
          </>
        )}

        {/* Right / Main Note Area */}
        {!editor.note ? (
          <div className="flex-1 flex items-center justify-center text-xs text-slate-400 gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> 正在加载手写笔记本...
          </div>
        ) : mode === 'handwriting' ? (
          <div className="flex-1 min-w-0 min-h-0 flex flex-col">
            {prefs.toolbarPosition === 'top' && toolbarElement}

            <div className="flex-1 min-h-0 flex flex-row overflow-hidden">
              {prefs.toolbarPosition === 'left' && toolbarElement}

              {editor.activePage && (
                <HandwritingCanvasStage
                  ref={stageRef}
                  page={editor.activePage}
                  tool={tool}
                  shapeKind={shapeKind}
                  color={activeBrushProfile.color}
                  strokeWidth={activeBrushProfile.width}
                  opacity={activeBrushKey === 'highlighter' ? activeBrushProfile.opacity : 1}
                  eraserMode={prefs.eraserMode}
                  eraserWidth={prefs.eraserWidth}
                  eraserAutoReturnToPen={prefs.eraserAutoReturnToPen}
                  pressureEnabled={activeBrushProfile.pressureEnabled}
                  pressureSensitivity={activeBrushProfile.pressureSensitivity}
                  smoothing={activeBrushProfile.smoothing}
                  inputMode={prefs.inputMode}
                  darkPaper={darkPaper}
                  zoom={zoom}
                  onZoomChange={setZoom}
                  sheetKind="scratchpad"
                  otherPages={pages
                    .filter((p) => p.id !== editor.activePage!.id)
                    .map((p, idx) => ({ id: p.id, label: `P${idx + 1}` }))}
                  longPressQuickBarEnabled={prefs.longPressQuickBarEnabled}
                  longPressDelayMs={prefs.longPressDelayMs}
                  twoFingerTapUndo={prefs.twoFingerTapUndo}
                  threeFingerTapRedo={prefs.threeFingerTapRedo}
                  hoverPreviewEnabled={prefs.hoverPreviewEnabled}
                  sideButtonAction={prefs.sideButtonAction}
                  onMutatePage={editor.mutateActivePage}
                  onUndo={editor.undo}
                  onRedo={editor.redo}
                  onAutoReturnFromEraser={() => switchTool(prefs.lastBrushTool || 'pen')}
                  onToggleEraserQuick={() =>
                    switchTool(
                      tool === 'eraser_stroke' || tool === 'eraser_pixel'
                        ? prefs.lastBrushTool || 'pen'
                        : prefs.eraserMode || 'eraser_stroke'
                    )
                  }
                  onOpenArcQuickBar={openArcAt}
                  onArcSlideMove={handleArcSlideMove}
                  onArcSlideEnd={handleArcSlideEnd}
                  onCopySelectionToPage={(targetId, payload) => {
                    editor.appendElementsToPage(targetId, payload);
                    setToast('已复制到目标页');
                  }}
                  onAskAiSelection={(payload) => openAiAssistWithSelection(payload)}
                  onStylusDetected={() => setStylusDetected(true)}
                />
              )}

              {prefs.toolbarPosition === 'right' && toolbarElement}
            </div>

            {/* Collapsible Multi-Page Thumbnail Strip */}
            {thumbStripOpen && (
              <div
                data-testid="note-thumbnail-strip"
                className="flex items-center gap-2.5 overflow-x-auto border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 px-3 py-2 shrink-0"
              >
                {pages.map((p, idx) => {
                  const isAct = p.id === editor.activePage?.id;
                  const thumb = pageThumbnails.get(p.id);
                  return (
                    <div
                      key={p.id}
                      className={`relative shrink-0 w-24 rounded-xl border p-1 transition ${
                        isAct
                          ? 'border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-200 dark:bg-indigo-950/60'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => editor.selectPage(p.id)}
                        className="block w-full h-24 rounded-lg overflow-hidden bg-white border border-slate-100"
                      >
                        {thumb ? (
                          <img src={thumb} alt={`P${idx + 1}`} className="h-full w-full object-contain" />
                        ) : (
                          <div className="h-full w-full flex items-center justify-center text-[10px] text-slate-300">
                            空白页
                          </div>
                        )}
                      </button>
                      <div className="flex items-center justify-between pt-1 px-0.5 text-[10px]">
                        <span className="font-mono font-bold text-slate-600 dark:text-slate-300">P{idx + 1}</span>
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            title="前移"
                            disabled={idx === 0}
                            onClick={() => editor.movePage(p.id, -1)}
                            className="p-0.5 disabled:opacity-30"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="后移"
                            disabled={idx === pages.length - 1}
                            onClick={() => editor.movePage(p.id, 1)}
                            className="p-0.5 disabled:opacity-30"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="删除"
                            onClick={() => editor.deletePage(p.id)}
                            className="p-0.5 text-rose-500"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
                <button
                  type="button"
                  onClick={() => editor.addPage({ insertAfterPageId: editor.activePage?.id })}
                  className="shrink-0 h-28 w-20 rounded-xl border border-dashed border-indigo-400 bg-indigo-50/40 flex flex-col items-center justify-center gap-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100/60"
                >
                  <Plus className="h-4 w-4" /> 插入新页
                </button>
              </div>
            )}

            {/* Compact Bottom Page Bar */}
            <div className="flex items-center justify-between gap-2 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs shrink-0">
              <button
                type="button"
                data-testid="note-thumb-toggle-btn"
                onClick={() => setThumbStripOpen((v) => !v)}
                className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-semibold whitespace-nowrap ${
                  thumbStripOpen
                    ? 'border-indigo-400 bg-indigo-50 text-indigo-700'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                <Layers className="h-3.5 w-3.5" /> 缩略图
              </button>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="上一页"
                  disabled={activePageIdx <= 0}
                  onClick={() => editor.selectPage(pages[activePageIdx - 1].id)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-30"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span data-testid="note-page-counter" className="px-2 font-mono text-xs font-bold text-slate-700 dark:text-slate-200">
                  {activePageIdx + 1} / {pages.length}
                </span>
                <button
                  type="button"
                  aria-label="下一页"
                  disabled={activePageIdx >= pages.length - 1}
                  onClick={() => editor.selectPage(pages[activePageIdx + 1].id)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-30"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="note-add-page-btn"
                  title="新增一页"
                  onClick={() => {
                    stageRef.current?.commitInProgressStroke();
                    editor.addPage({ insertAfterPageId: editor.activePage?.id });
                  }}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-dashed border-indigo-400 bg-indigo-50/50 text-indigo-700 hover:bg-indigo-100"
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                {editor.activePage && (
                  <button
                    type="button"
                    title="复制当前页"
                    onClick={() => {
                      stageRef.current?.commitInProgressStroke();
                      editor.addPage({
                        insertAfterPageId: editor.activePage!.id,
                        cloneFromPage: editor.activePage!,
                      });
                    }}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                )}
                <span className="hidden sm:inline font-mono text-[11px] font-semibold text-slate-500">{zoom}%</span>
              </div>
            </div>
          </div>
        ) : mode === 'hybrid' ? (
          /* === HYBRID BLOCK EDITOR (Text + Live Editable Handwriting Pages + Images + Formula + Code) === */
          <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-slate-50 dark:bg-slate-950">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2 text-xs shrink-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-bold text-slate-400 mr-1">插入：</span>
                <button
                  type="button"
                  data-testid="note-insert-text-btn"
                  onClick={() => insertBlock('text')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <FileText className="h-3.5 w-3.5 text-slate-500" /> 文字
                </button>
                <button
                  type="button"
                  data-testid="note-insert-heading-btn"
                  onClick={() => insertBlock('heading')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <Heading className="h-3.5 w-3.5 text-indigo-500" /> 标题
                </button>
                <button
                  type="button"
                  data-testid="note-insert-handwriting-btn"
                  onClick={() => insertBlock('handwriting')}
                  className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-indigo-50 px-2.5 py-1 font-bold text-indigo-700 hover:bg-indigo-100 whitespace-nowrap"
                >
                  <PenTool className="h-3.5 w-3.5" /> 手写页
                </button>
                <button
                  type="button"
                  data-testid="note-insert-formula-btn"
                  onClick={() => insertBlock('formula')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <Sigma className="h-3.5 w-3.5 text-violet-500" /> 公式
                </button>
                <button
                  type="button"
                  data-testid="note-insert-code-btn"
                  onClick={() => insertBlock('code')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <Code2 className="h-3.5 w-3.5 text-emerald-600" /> 代码
                </button>
                <button
                  type="button"
                  data-testid="note-insert-image-btn"
                  onClick={() => insertBlock('image')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <ImageIcon className="h-3.5 w-3.5 text-amber-600" /> 图片
                </button>
              </div>
              <button
                type="button"
                disabled={!editor.canUndoBlocks}
                onClick={editor.undoBlocks}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 font-semibold disabled:opacity-35"
              >
                <Undo2 className="h-3.5 w-3.5" /> 撤销块操作
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6">
              <div className="mx-auto max-w-3xl space-y-3">
                {editor.note.contentBlocks.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-10 text-center space-y-2 text-xs text-slate-400">
                    <div>当前还没有内容块，点击上方按钮插入文字、手写页、公式、代码或图片。</div>
                  </div>
                ) : (
                  editor.note.contentBlocks.map((blk, idx) => (
                    <div
                      key={blk.id}
                      data-testid={`note-block-${blk.type}`}
                      className="group rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 shadow-2xs space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
                        <span className="font-bold uppercase tracking-wide">
                          {blk.type === 'heading'
                            ? '标题'
                            : blk.type === 'text'
                              ? '文字 / Markdown'
                              : blk.type === 'handwriting'
                                ? '可编辑手写页'
                                : blk.type === 'formula'
                                  ? 'LaTeX 公式'
                                  : blk.type === 'code'
                                    ? '代码块'
                                    : blk.type === 'image'
                                      ? '图片'
                                      : blk.type === 'question_ref'
                                        ? '题目引用'
                                        : 'AI 引用'}
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() =>
                              editor.updateBlocks((arr) => {
                                const cp = [...arr];
                                [cp[idx - 1], cp[idx]] = [cp[idx], cp[idx - 1]];
                                return cp;
                              })
                            }
                            className="p-1 hover:text-slate-700 disabled:opacity-30"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === editor.note!.contentBlocks.length - 1}
                            onClick={() =>
                              editor.updateBlocks((arr) => {
                                const cp = [...arr];
                                [cp[idx], cp[idx + 1]] = [cp[idx + 1], cp[idx]];
                                return cp;
                              })
                            }
                            className="p-1 hover:text-slate-700 disabled:opacity-30"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              editor.updateBlocks((arr) => arr.filter((x) => x.id !== blk.id))
                            }
                            className="p-1 text-rose-500 hover:text-rose-700"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {blk.type === 'heading' && (
                        <input
                          type="text"
                          value={blk.text}
                          onChange={(e) =>
                            editor.updateBlocks((arr) =>
                              arr.map((x) => (x.id === blk.id ? { ...blk, text: e.target.value } : x))
                            )
                          }
                          className="ec-hw-allow-select w-full text-base font-extrabold text-slate-900 dark:text-slate-100 bg-transparent focus:outline-none"
                        />
                      )}

                      {blk.type === 'text' && (
                        <textarea
                          rows={4}
                          value={blk.markdown}
                          onChange={(e) =>
                            editor.updateBlocks((arr) =>
                              arr.map((x) => (x.id === blk.id ? { ...blk, markdown: e.target.value } : x))
                            )
                          }
                          placeholder="输入文字笔记（支持 Markdown 与 $LaTeX$ 公式）..."
                          className="ec-hw-allow-select w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/60 p-2.5 text-xs leading-relaxed text-slate-800 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-800 focus:outline-none"
                        />
                      )}

                      {blk.type === 'formula' && (
                        <div className="space-y-2">
                          <input
                            type="text"
                            value={blk.latex}
                            onChange={(e) =>
                              editor.updateBlocks((arr) =>
                                arr.map((x) => (x.id === blk.id ? { ...blk, latex: e.target.value } : x))
                              )
                            }
                            placeholder="输入 LaTeX，如：\\text{可用主机} = 2^{32-n} - 2"
                            className="ec-hw-allow-select w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1.5 font-mono text-xs"
                          />
                          {blk.latex.trim() && (
                            <div className="rounded-xl bg-indigo-50/60 dark:bg-indigo-950/40 px-3 py-2">
                              <RichContent content={`$$${blk.latex}$$`} />
                            </div>
                          )}
                        </div>
                      )}

                      {blk.type === 'code' && (
                        <div className="space-y-1.5">
                          <select
                            value={blk.language}
                            onChange={(e) =>
                              editor.updateBlocks((arr) =>
                                arr.map((x) => (x.id === blk.id ? { ...blk, language: e.target.value } : x))
                              )
                            }
                            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-0.5 text-[11px]"
                          >
                            <option value="cpp">C++ / STL</option>
                            <option value="python">Python</option>
                            <option value="java">Java</option>
                            <option value="sql">SQL</option>
                            <option value="text">纯文本</option>
                          </select>
                          <textarea
                            rows={5}
                            value={blk.code}
                            onChange={(e) =>
                              editor.updateBlocks((arr) =>
                                arr.map((x) => (x.id === blk.id ? { ...blk, code: e.target.value } : x))
                              )
                            }
                            className="ec-hw-allow-select w-full rounded-xl bg-slate-900 p-3 font-mono text-xs text-slate-100 focus:outline-none"
                          />
                        </div>
                      )}

                      {blk.type === 'image' && (
                        <div className="space-y-1.5">
                          <img src={blk.dataUrl} alt={blk.caption || '图片笔记'} className="max-h-72 rounded-xl border border-slate-200 mx-auto object-contain" />
                          <input
                            type="text"
                            value={blk.caption || ''}
                            onChange={(e) =>
                              editor.updateBlocks((arr) =>
                                arr.map((x) => (x.id === blk.id ? { ...blk, caption: e.target.value } : x))
                              )
                            }
                            placeholder="图片说明（选填）..."
                            className="ec-hw-allow-select w-full text-center text-[11px] text-slate-500 bg-transparent focus:outline-none"
                          />
                        </div>
                      )}

                      {(blk.type === 'question_ref' || blk.type === 'ai_quote') && (
                        <div className="rounded-xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-200/70 p-3 text-xs">
                          <div className="font-bold text-indigo-800 dark:text-indigo-300 mb-1">
                            {blk.type === 'question_ref' ? '题目引用' : blk.sourceLabel}
                          </div>
                          <RichContent content={blk.type === 'question_ref' ? blk.stemPreview : blk.markdown} />
                        </div>
                      )}

                      {blk.type === 'handwriting' && (() => {
                        const pg = pageMap.get(blk.pageId);
                        const thumb = pg ? pageThumbnails.get(pg.id) : null;
                        return (
                          <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-slate-50 dark:bg-slate-950/60 p-3 space-y-2">
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-bold text-indigo-700 dark:text-indigo-300">
                                {pg ? `${pg.label || `第 ${pg.order + 1} 页`} · ${pg.strokes.length} 笔` : '手写页'}
                              </span>
                              <button
                                type="button"
                                data-testid={`note-open-hw-block-${blk.pageId}`}
                                onClick={() => {
                                  if (pg) editor.selectPage(pg.id);
                                  setMode('handwriting');
                                }}
                                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-indigo-700"
                              >
                                <PenTool className="h-3 w-3" /> 进入矢量编辑
                              </button>
                            </div>
                            {thumb ? (
                              <img
                                src={thumb}
                                alt="手写内容预览"
                                onClick={() => {
                                  if (pg) editor.selectPage(pg.id);
                                  setMode('handwriting');
                                }}
                                className="max-h-80 mx-auto rounded-lg border border-slate-200 bg-white cursor-pointer object-contain"
                              />
                            ) : (
                              <div
                                onClick={() => {
                                  if (pg) editor.selectPage(pg.id);
                                  setMode('handwriting');
                                }}
                                className="h-28 rounded-lg border border-dashed border-slate-300 bg-white/70 flex items-center justify-center text-xs text-slate-400 cursor-pointer hover:border-indigo-400"
                              >
                                空白手写页 · 点击开始用 Apple Pencil / 鼠标书写
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        ) : (
          /* === FOCUS EXAM-CRAM READING MODE (Edit-Locked, Vertical Scroll OR Horizontal Flip) === */
          <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-slate-100 dark:bg-slate-950">
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2 text-xs shrink-0">
              <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-0.5 font-semibold">
                <button
                  type="button"
                  onClick={() => setReadingLayout('scroll')}
                  className={`rounded-lg px-2.5 py-1 ${readingLayout === 'scroll' ? 'bg-white dark:bg-slate-700 text-indigo-700 shadow-2xs' : 'text-slate-500'}`}
                >
                  连续纵向阅读
                </button>
                <button
                  type="button"
                  onClick={() => setReadingLayout('flip')}
                  className={`rounded-lg px-2.5 py-1 ${readingLayout === 'flip' ? 'bg-white dark:bg-slate-700 text-indigo-700 shadow-2xs' : 'text-slate-500'}`}
                >
                  横向翻页
                </button>
              </div>
              <button
                type="button"
                data-testid="note-reading-to-edit-btn"
                onClick={() => setMode('handwriting')}
                className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700"
              >
                <PenTool className="h-3.5 w-3.5" /> 进入手写编辑
              </button>
            </div>

            {readingLayout === 'scroll' ? (
              <div className="flex-1 overflow-y-auto p-4 sm:p-6">
                <div className="mx-auto max-w-3xl space-y-4">
                  {editor.note.contentBlocks.map((blk) => {
                    if (blk.type === 'heading') {
                      return (
                        <h2 key={blk.id} className="text-lg font-extrabold text-slate-900 dark:text-slate-100 pt-2">
                          {blk.text}
                        </h2>
                      );
                    }
                    if (blk.type === 'text' && blk.markdown.trim()) {
                      return (
                        <div key={blk.id} className="rounded-2xl bg-white dark:bg-slate-900 p-4 border border-slate-200 dark:border-slate-800 text-sm">
                          <RichContent content={blk.markdown} />
                        </div>
                      );
                    }
                    if (blk.type === 'formula' && blk.latex.trim()) {
                      return (
                        <div key={blk.id} className="rounded-2xl bg-white dark:bg-slate-900 p-4 border border-indigo-200 dark:border-indigo-900 text-center">
                          <RichContent content={`$$${blk.latex}$$`} />
                        </div>
                      );
                    }
                    if (blk.type === 'code' && blk.code.trim()) {
                      return (
                        <pre key={blk.id} className="rounded-2xl bg-slate-900 p-4 text-xs text-slate-100 overflow-x-auto">
                          <code>{blk.code}</code>
                        </pre>
                      );
                    }
                    if (blk.type === 'image') {
                      return (
                        <figure key={blk.id} className="rounded-2xl bg-white p-3 border border-slate-200 text-center">
                          <img src={blk.dataUrl} alt={blk.caption || ''} className="max-h-[75vh] mx-auto rounded-lg object-contain" />
                        </figure>
                      );
                    }
                    if (blk.type === 'question_ref' || blk.type === 'ai_quote') {
                      return (
                        <div key={blk.id} className="rounded-2xl bg-indigo-50/70 dark:bg-indigo-950/40 p-4 border border-indigo-200/70 text-xs">
                          <div className="font-bold text-indigo-800 dark:text-indigo-300 mb-1">
                            {blk.type === 'question_ref' ? '题目引用' : blk.sourceLabel}
                          </div>
                          <RichContent content={blk.type === 'question_ref' ? blk.stemPreview : blk.markdown} />
                        </div>
                      );
                    }
                    if (blk.type === 'handwriting') {
                      const pg = pageMap.get(blk.pageId);
                      const img = pg ? pageThumbnails.get(pg.id) : null;
                      if (!img) return null;
                      return (
                        <div key={blk.id} className="rounded-2xl bg-white p-2 border border-slate-200 shadow-xs">
                          <img src={img} alt={pg?.label || ''} className="w-full rounded-xl object-contain" />
                        </div>
                      );
                    }
                    return null;
                  })}
                </div>
              </div>
            ) : (
              <div className="flex-1 min-h-0 flex flex-col">
                <div className="flex-1 overflow-auto flex items-center justify-center p-4">
                  {editor.activePage && pageThumbnails.get(editor.activePage.id) ? (
                    <img
                      src={pageThumbnails.get(editor.activePage.id)!}
                      alt={`P${activePageIdx + 1}`}
                      style={{ maxHeight: '78dvh', transform: `scale(${zoom / 100})` }}
                      className="rounded-xl border border-slate-200 bg-white shadow-lg object-contain transition-transform"
                    />
                  ) : (
                    <div className="text-xs text-slate-400">当前手写页为空白</div>
                  )}
                </div>
                <div className="flex items-center justify-center gap-3 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 py-2 text-xs shrink-0">
                  <button
                    type="button"
                    disabled={activePageIdx <= 0}
                    onClick={() => editor.selectPage(pages[activePageIdx - 1].id)}
                    className="rounded-lg border border-slate-200 px-3 py-1 font-semibold disabled:opacity-30"
                  >
                    上一页
                  </button>
                  <span className="font-mono font-bold">
                    {activePageIdx + 1} / {Math.max(1, pages.length)}
                  </span>
                  <button
                    type="button"
                    disabled={activePageIdx >= pages.length - 1}
                    onClick={() => editor.selectPage(pages[activePageIdx + 1].id)}
                    className="rounded-lg border border-slate-200 px-3 py-1 font-semibold disabled:opacity-30"
                  >
                    下一页
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Goodnotes-Style Radial Arc Quick Toolbar */}
      <ArcQuickToolbar
        open={arcState.open}
        layout={arcLayout}
        activeTool={tool}
        eraserMode={prefs.eraserMode}
        activeColor={activeBrushProfile.color}
        activeStrokeWidth={activeBrushProfile.width}
        activeEraserWidth={prefs.eraserWidth}
        activeShapeKind={shapeKind}
        canUndo={editor.canUndo}
        secondaryItems={arcSecondaryItems}
        hoveredTarget={arcState.hovered}
        isSliding={arcState.isSliding}
        onSelectPrimary={execArcPrimary}
        onSelectSecondary={execArcSecondary}
        onClose={() => setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }))}
      />

      {/* Explicit On-Demand AI Vision Handwriting Assistant Modal */}
      {aiPanelOpen && (
        <div
          data-testid="note-ai-assist-modal"
          className="fixed inset-0 z-[92] flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-xl max-h-[86dvh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-extrabold text-slate-900 dark:text-slate-100">
                <Sparkles className="h-4 w-4 text-violet-600" /> AI 手写与笔记助手
              </div>
              <button type="button" onClick={() => setAiPanelOpen(false)} className="p-1 text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {aiImageDataUrl && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-2 text-center">
                  <img src={aiImageDataUrl} alt="待识别手写区域" className="max-h-36 mx-auto object-contain rounded" />
                </div>
              )}

              <div className="flex flex-wrap gap-1.5">
                {AI_ACTIONS.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    data-testid={`note-ai-action-${a.id}`}
                    onClick={() => setAiAction(a.id)}
                    className={`rounded-xl border px-2.5 py-1.5 font-semibold transition ${
                      aiAction === a.id
                        ? 'border-violet-500 bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-200'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {a.label}
                  </button>
                ))}
              </div>

              <input
                type="text"
                value={aiCustomPrompt}
                onChange={(e) => setAiCustomPrompt(e.target.value)}
                placeholder="补充提问（选填），如：这个 include 箭头方向对吗？"
                className="ec-hw-allow-select w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs"
              />

              <button
                type="button"
                data-testid="note-ai-run-btn"
                disabled={aiRunning}
                onClick={() => void handleRunAiAssist()}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-violet-600 py-2 font-bold text-white hover:bg-violet-700 disabled:opacity-50"
              >
                {aiRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                {aiRunning ? 'AI 正在分析...' : '开始 AI 分析（按需计费）'}
              </button>

              {aiError && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-700 font-semibold">
                  {aiError}
                </div>
              )}

              {aiResult && (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between text-[11px] text-slate-500">
                    <span>模型：{aiResult.model}</span>
                    <span>Token：{aiResult.totalTokens}</span>
                  </div>
                  <div className="rounded-xl bg-white dark:bg-slate-900 p-3 border border-slate-200/80">
                    <RichContent content={aiResult.contentMarkdown} />
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => handleApplyAiResult('replace_text')}
                      className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 font-bold text-amber-800 hover:bg-amber-100"
                    >
                      替换文字块
                    </button>
                    <button
                      type="button"
                      data-testid="note-ai-append-btn"
                      onClick={() => handleApplyAiResult('append')}
                      className="rounded-xl bg-indigo-600 px-3.5 py-1.5 font-bold text-white hover:bg-indigo-700"
                    >
                      追加到笔记
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
