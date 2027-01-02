import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Cloud,
  CloudOff,
  Copy,
  Eye,
  FileCheck2,
  GripVertical,
  Loader2,
  Maximize2,
  Minimize2,
  MoveRight,
  NotebookPen,
  PenLine,
  Pin,
  Plus,
  Send,
  Share2,
  Trash2,
  X,
} from 'lucide-react';
import {
  type HandwritingBrushProfile,
  type HandwritingBrushTool,
  type HandwritingShapeElement,
  type HandwritingShapeKind,
  type HandwritingStroke,
  type HandwritingTextElement,
  type HandwritingTool,
  type PencilHardwareAction,
  type Question,
  type ScratchpadTransferMode,
} from '../../../shared/types';
import { usePersonalNoteEditor } from '../../notes/hooks/usePersonalNoteEditor';
import { ScratchpadTransferModal } from '../../notes/components/ScratchpadTransferModal';
import { handwritingApi } from '../api';
import { countNonBlankPages, isPageNonBlank } from '../engine/geometry';
import { exportAnswerDocToHdImages, renderPageToContext } from '../engine/canvasRenderer';
import { ShareHandwritingToCommentModal } from '../../comments';
import {
  computeArcToolbarLayout,
  hitTestArcItems,
  type ArcToolbarLayout,
} from '../engine/arcLayout';
import { subscribeNativePencilEvents } from '../engine/pencilBridge';
import {
  buildAnswerScopeKey,
  buildExamPublicScratchpadScopeKey,
  buildQuestionScratchpadScopeKey,
  loadHandwritingPrefs,
  saveHandwritingPrefs,
} from '../storage/handwritingStorage';
import { useHandwritingDocument } from '../hooks/useHandwritingDocument';
import { HandwritingToolbar } from './HandwritingToolbar';
import {
  HandwritingCanvasStage,
  type HandwritingCanvasStageHandle,
} from './HandwritingCanvasStage';
import {
  ARC_PRIMARY_ITEMS,
  ArcQuickToolbar,
  buildArcSecondaryItems,
  type ArcPrimaryAction,
  type ArcSecondaryAction,
} from './ArcQuickToolbar';
import {
  WorkbenchQuestionPane,
  type WorkbenchStudyContext,
} from './WorkbenchQuestionPane';

export interface HandwritingWorkbenchModalProps {
  userId: string;
  courseId: string;
  question: Question;
  examId?: string | null;
  examItemId?: string | null;
  initialSheet?: 'answer' | 'scratchpad';
  initialAnnotateMedia?: { id: string; url: string; caption?: string } | null;
  textAnswer?: string;
  currentAnswer?: string;
  onSelectObjectiveAnswer?: (nextAnswer: string) => void;
  extraPhotoDataUrl?: string;
  timerText?: string | null;
  questionNumberLabel?: string;
  questionIndex?: number;
  totalQuestions?: number;
  allowFormalAnswer?: boolean;
  /** Unified split-screen grading / review / skim / formal-exam context */
  studyContext?: WorkbenchStudyContext;
  onPrevQuestion?: () => void;
  onNextQuestion?: () => void;
  onApplyFormalImages: (
    images: string[],
    meta: { pageCount: number; hasScratchpadOnlyWarning: boolean; targetExamItemId?: string | null; targetQuestionId?: string }
  ) => void;
  onSubmitDirectly?: (images: string[]) => Promise<void> | void;
  onCommentShared?: () => void;
  onClose: () => void;
}

export const HandwritingWorkbenchModal: React.FC<HandwritingWorkbenchModalProps> = ({
  userId,
  courseId,
  question,
  examId = null,
  examItemId = null,
  initialSheet = 'answer',
  initialAnnotateMedia = null,
  textAnswer = '',
  currentAnswer = '',
  onSelectObjectiveAnswer,
  extraPhotoDataUrl = '',
  timerText = null,
  questionNumberLabel,
  questionIndex,
  totalQuestions,
  allowFormalAnswer = true,
  studyContext,
  onPrevQuestion,
  onNextQuestion,
  onApplyFormalImages,
  onSubmitDirectly,
  onCommentShared,
  onClose,
}) => {
  const isFormalExam = studyContext?.studyMode === 'formal_exam';
  const [prefs, setPrefs] = useState(() => loadHandwritingPrefs(userId));
  const [sheetTab, setSheetTab] = useState<'answer' | 'question_scratch' | 'exam_scratch' | 'personal_note'>(
    !allowFormalAnswer || initialSheet === 'scratchpad' ? 'question_scratch' : 'answer'
  );
  // Personal Note target scope inside the workbench (question / chapter / pinned note across questions!)
  const [noteTargetScope, setNoteTargetScope] = useState<'question' | 'chapter'>('question');
  const [pinnedNoteId, setPinnedNoteId] = useState<string | null>(null);
  const [transferModal, setTransferModal] = useState<{
    open: boolean;
    mode: ScratchpadTransferMode;
    selection: {
      strokes: HandwritingStroke[];
      shapes: HandwritingShapeElement[];
      texts: HandwritingTextElement[];
    } | null;
  }>({ open: false, mode: 'current_page', selection: null });
  const [shareCommentModal, setShareCommentModal] = useState<{
    open: boolean;
    imageDataUrl: string | null;
  }>({ open: false, imageDataUrl: null });
  const [tool, setTool] = useState<HandwritingTool>(() => loadHandwritingPrefs(userId).lastBrushTool || 'pen');
  const [prevNonCurrentTool, setPrevNonCurrentTool] = useState<HandwritingTool>('eraser_stroke');
  const [shapeKind, setShapeKind] = useState<HandwritingShapeKind>('arrow');
  const [zoom, setZoom] = useState(100);
  const [focusMode, setFocusMode] = useState(false);
  const [portraitQuestionOpen, setPortraitQuestionOpen] = useState(true);
  const [leftPanePct, setLeftPanePct] = useState(() => loadHandwritingPrefs(userId).leftPanePct || 35);
  const [stylusDetected, setStylusDetected] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [switchingQuestion, setSwitchingQuestion] = useState(false);
  const [pageMenuOpen, setPageMenuOpen] = useState(false);
  const [pageMenuPos, setPageMenuPos] = useState<{ left: number; bottom: number } | null>(null);
  const pageIndicatorBtnRef = useRef<HTMLButtonElement | null>(null);
  const [previewSubmit, setPreviewSubmit] = useState<{
    images: string[];
    scratchNonBlankCount: number;
  } | null>(null);
  const [toast, setToast] = useState('');

  // Goodnotes-style Radial Arc Quick Toolbar state
  const [arcState, setArcState] = useState<{
    open: boolean;
    anchorX: number;
    anchorY: number;
    isSliding: boolean;
    hovered: { ring: 'primary' | 'secondary'; index: number } | null;
  }>({ open: false, anchorX: 0, anchorY: 0, isSliding: false, hovered: null });

  const [isLandscapeSplit, setIsLandscapeSplit] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return window.innerWidth >= 900 && window.innerWidth > window.innerHeight;
  });

  useEffect(() => {
    const updateLayout = () => {
      setIsLandscapeSplit(window.innerWidth >= 900 && window.innerWidth > window.innerHeight);
    };
    updateLayout();
    window.addEventListener('resize', updateLayout);
    window.addEventListener('orientationchange', updateLayout);
    return () => {
      window.removeEventListener('resize', updateLayout);
      window.removeEventListener('orientationchange', updateLayout);
    };
  }, []);

  // Broadcast active handwriting state so GlobalAiTeacher FAB auto-hides & GlobalSelectionPopover dismisses!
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
    const t = window.setTimeout(() => setToast(''), 2400);
    return () => window.clearTimeout(t);
  }, [toast]);

  const preferredSubjectiveTabRef = useRef<'answer' | 'question_scratch' | 'exam_scratch' | 'personal_note'>(
    !allowFormalAnswer || initialSheet === 'scratchpad' ? 'question_scratch' : 'answer'
  );
  useEffect(() => {
    if (isFormalExam && sheetTab === 'personal_note') {
      setSheetTab('question_scratch');
      return;
    }
    if (!allowFormalAnswer && sheetTab === 'answer') {
      setSheetTab('question_scratch');
    } else if (allowFormalAnswer && sheetTab === 'question_scratch' && preferredSubjectiveTabRef.current === 'answer') {
      setSheetTab('answer');
    }
  }, [allowFormalAnswer, isFormalExam, question.id, examItemId]);

  const selectSheetTab = (next: 'answer' | 'question_scratch' | 'exam_scratch' | 'personal_note') => {
    if (isFormalExam && next === 'personal_note') return;
    preferredSubjectiveTabRef.current = next;
    setSheetTab(next);
    setPageMenuOpen(false);
  };

  const draggingSplitRef = useRef(false);
  const leftPanePctRef = useRef(leftPanePct);
  leftPanePctRef.current = leftPanePct;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasStageRef = useRef<HandwritingCanvasStageHandle | null>(null);
  const appliedAnnotateRef = useRef<string | null>(null);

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

  // Unified tool switching with per-brush memory & previous tool restoration
  const switchTool = useCallback(
    (nextTool: HandwritingTool) => {
      setTool((cur) => {
        if (cur !== nextTool) setPrevNonCurrentTool(cur);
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

  const handleSelectBrushTool = useCallback(
    (brush: HandwritingBrushTool) => {
      switchTool(brush);
    },
    [switchTool]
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
          brushProfiles: {
            ...prev.brushProfiles,
            [key]: updatedProfile,
          },
        };
      });
    },
    [tool, updatePrefs]
  );

  const handleSelectEraserMode = useCallback(
    (mode: 'eraser_stroke' | 'eraser_pixel') => {
      updatePrefs({ eraserMode: mode });
      switchTool(mode);
    },
    [switchTool, updatePrefs]
  );

  const handleToggleEraserQuick = useCallback(() => {
    if (tool === 'eraser_stroke' || tool === 'eraser_pixel') {
      switchTool(prefs.lastBrushTool || 'pen');
      setToast('已切回画笔');
    } else {
      switchTool(prefs.eraserMode || 'eraser_stroke');
      setToast(prefs.eraserMode === 'eraser_pixel' ? '局部橡皮' : '整笔橡皮');
    }
  }, [tool, prefs.lastBrushTool, prefs.eraserMode, switchTool]);

  // Document 1: Formal Answer Sheet
  const answerScopeKey = buildAnswerScopeKey({ courseId, questionId: question.id, examId, examItemId });
  const answerDocHook = useHandwritingDocument({
    userId,
    courseId,
    questionId: question.id,
    examId,
    examItemId,
    scopeKey: answerScopeKey,
    sheetKind: 'answer',
    defaultTemplate: prefs.defaultPaperStyle,
    defaultOrientation: prefs.defaultOrientation,
    enabled: allowFormalAnswer,
  });

  // Document 2: Per-Question Scratchpad
  const qScratchScopeKey = buildQuestionScratchpadScopeKey({ courseId, questionId: question.id, examId, examItemId });
  const qScratchHook = useHandwritingDocument({
    userId,
    courseId,
    questionId: question.id,
    examId,
    examItemId,
    scopeKey: qScratchScopeKey,
    sheetKind: 'scratchpad',
    defaultTemplate: 'grid',
    defaultOrientation: prefs.defaultOrientation,
    enabled: true,
  });

  // Document 3: Exam-wide Shared Scratchpad
  const examScratchScopeKey = examId ? buildExamPublicScratchpadScopeKey(examId) : '';
  const examScratchHook = useHandwritingDocument({
    userId,
    courseId,
    questionId: null,
    examId,
    examItemId: null,
    scopeKey: examScratchScopeKey,
    sheetKind: 'scratchpad',
    defaultTemplate: 'grid',
    defaultOrientation: prefs.defaultOrientation,
    enabled: Boolean(examId),
  });

  // Document 4: Personal Handwriting Note (Question / Chapter / Pinned Note — strictly disabled in closed-book formal_exam!)
  const personalNoteTarget = useMemo(() => {
    if (pinnedNoteId) return null;
    if (noteTargetScope === 'chapter' && question.chapterId) {
      return {
        targetType: 'chapter' as const,
        targetId: question.chapterId,
        courseId,
        ensureHandwritingPage: true,
      };
    }
    return {
      targetType: 'question' as const,
      targetId: question.id,
      courseId,
      ensureHandwritingPage: true,
    };
  }, [pinnedNoteId, noteTargetScope, question.chapterId, question.id, courseId]);

  const personalNoteHook = usePersonalNoteEditor({
    userId,
    noteId: pinnedNoteId,
    target: personalNoteTarget,
    enabled: !isFormalExam && sheetTab === 'personal_note',
  });

  const isPersonalNoteTab = !isFormalExam && sheetTab === 'personal_note';

  const activeHook =
    sheetTab === 'answer' && allowFormalAnswer
      ? answerDocHook
      : sheetTab === 'exam_scratch' && examId
        ? examScratchHook
        : qScratchHook;

  // Unified page/doc adapter so toolbar, canvas stage, Arc Quick Bar, and pager seamlessly drive Personal Note too!
  const effectiveDoc = isPersonalNoteTab ? personalNoteHook.hwDoc || activeHook.doc : activeHook.doc;
  const effectiveActivePage = isPersonalNoteTab
    ? personalNoteHook.activePage || activeHook.activePage
    : activeHook.activePage;
  const effectiveSyncStatus = isPersonalNoteTab ? personalNoteHook.syncStatus : activeHook.syncStatus;
  const effectiveStorageWarning = isPersonalNoteTab ? personalNoteHook.storageWarning : activeHook.storageWarning;
  const activeHandwritingConflict = !isPersonalNoteTab ? activeHook.conflictInfo : null;
  const activePersonalNoteConflict = isPersonalNoteTab ? personalNoteHook.conflictInfo : null;
  const effectiveCanUndo = isPersonalNoteTab ? personalNoteHook.canUndo : activeHook.canUndo;
  const effectiveCanRedo = isPersonalNoteTab ? personalNoteHook.canRedo : activeHook.canRedo;
  const effectiveUndo = isPersonalNoteTab ? personalNoteHook.undo : activeHook.undo;
  const effectiveRedo = isPersonalNoteTab ? personalNoteHook.redo : activeHook.redo;
  const effectiveClearPage = isPersonalNoteTab ? personalNoteHook.clearActivePage : activeHook.clearActivePage;
  const effectiveMutatePage = isPersonalNoteTab ? personalNoteHook.mutateActivePage : activeHook.mutateActivePage;
  const effectiveSelectPage = isPersonalNoteTab ? personalNoteHook.selectPage : activeHook.selectPage;
  const effectiveAddPage = isPersonalNoteTab
    ? (o?: { label?: string; cloneFromPage?: typeof activeHook.activePage }) => personalNoteHook.addPage(o)
    : activeHook.addPage;
  const effectiveDeletePage = isPersonalNoteTab ? personalNoteHook.deletePage : activeHook.deletePage;
  const effectiveMovePage = isPersonalNoteTab ? personalNoteHook.movePage : activeHook.movePage;
  const effectiveAppendElements = isPersonalNoteTab
    ? personalNoteHook.appendElementsToPage
    : activeHook.appendElementsToPage;

  // Apply "在原图上作答"
  useEffect(() => {
    if (!initialAnnotateMedia || !allowFormalAnswer || !answerDocHook.hydrated) return;
    if (appliedAnnotateRef.current === initialAnnotateMedia.id) return;
    appliedAnnotateRef.current = initialAnnotateMedia.id;
    const existing = answerDocHook.doc.pages.find((p) => p.backgroundMediaId === initialAnnotateMedia.id);
    if (existing) {
      answerDocHook.selectPage(existing.id);
    } else {
      answerDocHook.addPage({
        label: '原图',
        template: 'blank',
        backgroundImageUrl: initialAnnotateMedia.url,
        backgroundMediaId: initialAnnotateMedia.id,
      });
    }
    selectSheetTab('answer');
  }, [initialAnnotateMedia, allowFormalAnswer, answerDocHook.hydrated]);

  // Draggable split divider (24%–55%, persisted!)
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!draggingSplitRef.current || !containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      const pct = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100;
      const clamped = Math.max(24, Math.min(55, Math.round(pct)));
      setLeftPanePct(clamped);
    };
    const onUp = () => {
      if (draggingSplitRef.current) {
        draggingSplitRef.current = false;
        updatePrefs({ leftPanePct: leftPanePctRef.current });
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [updatePrefs]);

  // === Arc Quick Toolbar Layout & Handlers ===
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
    const safeBounds = canvasStageRef.current?.getSafeViewportBounds() || undefined;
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
  const arcSecondaryRef = useRef(arcSecondaryItems);
  arcSecondaryRef.current = arcSecondaryItems;

  const openArcAt = useCallback((pos: { clientX: number; clientY: number; viaSlide: boolean }) => {
    setPageMenuOpen(false);
    setArcState({
      open: true,
      anchorX: pos.clientX,
      anchorY: pos.clientY,
      isSliding: pos.viaSlide,
      hovered: null,
    });
  }, []);

  const openArcCenter = useCallback(() => {
    const b = canvasStageRef.current?.getSafeViewportBounds();
    const cx = b ? Math.round((b.left + b.right) / 2) : Math.round(window.innerWidth * 0.65);
    const cy = b ? Math.round((b.top + b.bottom) / 2) : Math.round(window.innerHeight * 0.5);
    openArcAt({ clientX: cx, clientY: cy, viaSlide: false });
  }, [openArcAt]);

  const executeArcPrimary = useCallback(
    (id: ArcPrimaryAction['id']) => {
      if (id === 'undo') {
        effectiveUndo();
        setToast('已撤销');
      } else if (id === 'eraser') {
        handleSelectEraserMode(prefs.eraserMode || 'eraser_stroke');
      } else if (id === 'pen' || id === 'ballpoint' || id === 'highlighter') {
        handleSelectBrushTool(id);
      } else {
        switchTool(id);
      }
      setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }));
    },
    [effectiveUndo, handleSelectBrushTool, handleSelectEraserMode, prefs.eraserMode, switchTool]
  );

  const executeArcSecondary = useCallback(
    (item: ArcSecondaryAction) => {
      if (item.kind === 'color') {
        handleUpdateActiveBrush({ color: String(item.value) });
        if (tool === 'eraser_stroke' || tool === 'eraser_pixel') {
          handleSelectBrushTool(prefs.lastBrushTool || 'pen');
        }
      } else if (item.kind === 'width') {
        handleUpdateActiveBrush({ width: Number(item.value) });
      } else if (item.kind === 'eraser_mode') {
        handleSelectEraserMode(item.value as 'eraser_stroke' | 'eraser_pixel');
      } else if (item.kind === 'eraser_size') {
        updatePrefs({ eraserWidth: Number(item.value) });
      } else if (item.kind === 'shape_kind') {
        setShapeKind(item.value as HandwritingShapeKind);
        switchTool('shape');
      }
      setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }));
    },
    [
      handleSelectBrushTool,
      handleSelectEraserMode,
      handleUpdateActiveBrush,
      prefs.lastBrushTool,
      switchTool,
      tool,
      updatePrefs,
    ]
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
          if (item) executeArcPrimary(item.id);
        } else {
          const sec = arcSecondaryRef.current[hit.index];
          if (sec) executeArcSecondary(sec);
        }
        return;
      }
      // If lifted right near the anchor dot (tap-to-select workflow!), keep arc open for tapping!
      const distFromAnchor = Math.hypot(clientX - lay.anchorX, clientY - lay.anchorY);
      if (distFromAnchor <= 46) {
        setArcState((prev) => ({ ...prev, isSliding: false, hovered: null }));
      } else {
        setArcState((prev) => ({ ...prev, open: false, isSliding: false, hovered: null }));
      }
    },
    [executeArcPrimary, executeArcSecondary]
  );

  // Native Apple Pencil Bridge listener (`double_tap` / `squeeze` when hosted inside native WKWebView wrapper)
  useEffect(() => {
    const runAction = (action: PencilHardwareAction) => {
      if (action === 'off') return;
      if (action === 'toggle_eraser') {
        handleToggleEraserQuick();
      } else if (action === 'toggle_last_tool') {
        switchTool(prevNonCurrentTool);
      } else if (action === 'open_quick_bar' || action === 'open_color_panel') {
        openArcCenter();
      }
    };
    return subscribeNativePencilEvents((detail) => {
      if (detail.type === 'double_tap') runAction(prefs.barrelDoubleTapAction);
      else if (detail.type === 'squeeze') runAction(prefs.squeezeAction);
    });
  }, [
    handleToggleEraserQuick,
    openArcCenter,
    prefs.barrelDoubleTapAction,
    prefs.squeezeAction,
    prevNonCurrentTool,
    switchTool,
  ]);

  const flushAndSyncCurrentQuestion = useCallback(async () => {
    canvasStageRef.current?.commitInProgressStroke();
    const targetQId = question.id;
    const targetItemId = examItemId;
    const [flushedAnswer] = await Promise.all([
      allowFormalAnswer ? answerDocHook.flushNow() : Promise.resolve(null),
      qScratchHook.flushNow(),
      examId ? examScratchHook.flushNow() : Promise.resolve(),
      !isFormalExam && sheetTab === 'personal_note' ? personalNoteHook.flushNow() : Promise.resolve(null),
    ]);
    if (allowFormalAnswer && flushedAnswer && countNonBlankPages(flushedAnswer) > 0) {
      try {
        const imgs = await exportAnswerDocToHdImages(flushedAnswer);
        onApplyFormalImages(imgs, {
          pageCount: imgs.length,
          hasScratchpadOnlyWarning: false,
          targetExamItemId: targetItemId,
          targetQuestionId: targetQId,
        });
      } catch {
        // non-fatal; structured stroke doc is already safely stored
      }
    }
  }, [allowFormalAnswer, answerDocHook, qScratchHook, examScratchHook, examId, examItemId, question.id, onApplyFormalImages]);

  const handleSwitchQuestion = async (dir: 'prev' | 'next') => {
    const fn = dir === 'prev' ? onPrevQuestion : onNextQuestion;
    if (!fn || switchingQuestion) return;
    setSwitchingQuestion(true);
    setPageMenuOpen(false);
    setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }));
    try {
      await flushAndSyncCurrentQuestion();
      fn();
    } finally {
      setSwitchingQuestion(false);
    }
  };

  const handleCloseSafe = async () => {
    setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }));
    await flushAndSyncCurrentQuestion();
    onClose();
  };

  const handlePrepareApplyOrSubmit = async (openPreview: boolean) => {
    setExporting(true);
    setToast('');
    try {
      canvasStageRef.current?.commitInProgressStroke();
      const [flushedAnswer, flushedScratch] = await Promise.all([
        allowFormalAnswer ? answerDocHook.flushNow() : Promise.resolve(null),
        qScratchHook.flushNow(),
        examId ? examScratchHook.flushNow() : Promise.resolve(),
      ]);
      const formalImages = allowFormalAnswer && flushedAnswer ? await exportAnswerDocToHdImages(flushedAnswer) : [];
      const scratchNonBlank = countNonBlankPages(flushedScratch);
      if (openPreview) {
        setPreviewSubmit({ images: formalImages, scratchNonBlankCount: scratchNonBlank });
        return;
      }
      onApplyFormalImages(formalImages, {
        pageCount: formalImages.length,
        hasScratchpadOnlyWarning: formalImages.length === 0 && scratchNonBlank > 0,
        targetExamItemId: examItemId,
        targetQuestionId: question.id,
      });
      if (formalImages.length > 0 && flushedAnswer) {
        void handwritingApi
          .createSnapshot({
            courseId,
            questionId: question.id,
            examId,
            examItemId,
            answerDoc: flushedAnswer,
            scratchpadDoc: flushedScratch,
            exportedImages: formalImages,
          })
          .catch(() => {});
      }
      onClose();
    } finally {
      setExporting(false);
    }
  };

  const handleConfirmPreviewSubmit = async () => {
    if (!previewSubmit) return;
    setExporting(true);
    try {
      onApplyFormalImages(previewSubmit.images, {
        pageCount: previewSubmit.images.length,
        hasScratchpadOnlyWarning: previewSubmit.images.length === 0 && previewSubmit.scratchNonBlankCount > 0,
        targetExamItemId: examItemId,
        targetQuestionId: question.id,
      });
      if (previewSubmit.images.length > 0) {
        await handwritingApi
          .createSnapshot({
            courseId,
            questionId: question.id,
            examId,
            examItemId,
            answerDoc: answerDocHook.doc,
            scratchpadDoc: qScratchHook.doc,
            exportedImages: previewSubmit.images,
          })
          .catch(() => {});
      }
      if (onSubmitDirectly) {
        await onSubmitDirectly(previewSubmit.images);
      }
      setPreviewSubmit(null);
      onClose();
    } finally {
      setExporting(false);
    }
  };

  const handleConvertScratchPageToFormal = () => {
    if (!allowFormalAnswer) return;
    canvasStageRef.current?.commitInProgressStroke();
    const src = activeHook.activePage;
    if (!isPageNonBlank(src)) {
      setToast('当前草稿为空');
      return;
    }
    answerDocHook.addPage({
      cloneFromPage: src,
      label: `${answerDocHook.doc.pages.length + 1}`,
    });
    selectSheetTab('answer');
    setToast('已转为答题纸');
  };

  const handleAnnotateMedia = (media: { id: string; url: string; caption?: string }) => {
    if (!allowFormalAnswer) return;
    const existing = answerDocHook.doc.pages.find((p) => p.backgroundMediaId === media.id);
    if (existing) {
      answerDocHook.selectPage(existing.id);
    } else {
      answerDocHook.addPage({
        label: '原图',
        template: 'blank',
        backgroundImageUrl: media.url,
        backgroundMediaId: media.id,
      });
    }
    selectSheetTab('answer');
    setToast('已加载原图底纸');
  };

  const [isDarkTheme, setIsDarkTheme] = useState<boolean>(() => {
    if (typeof document === 'undefined') return false;
    return document.documentElement.dataset.theme === 'dark' || document.documentElement.classList.contains('dark');
  });

  // React to live light / dark / eyecare theme switches without reopening the workbench
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncTheme = () => {
      setIsDarkTheme(
        document.documentElement.dataset.theme === 'dark' || document.documentElement.classList.contains('dark')
      );
    };
    syncTheme();
    if (typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver(syncTheme);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    return () => mo.disconnect();
  }, []);

  // Guard against writing onto a blank sheet before IndexedDB/server hydration settles (bounded to 3.5s max)
  const isSheetHydrated = isPersonalNoteTab ? personalNoteHook.syncStatus !== 'loading' : activeHook.hydrated;
  const [hydrationGraceExpired, setHydrationGraceExpired] = useState(false);
  useEffect(() => {
    if (isSheetHydrated) {
      setHydrationGraceExpired(false);
      return;
    }
    const timer = window.setTimeout(() => setHydrationGraceExpired(true), 3500);
    return () => window.clearTimeout(timer);
  }, [isSheetHydrated, question.id, sheetTab]);
  const waitingForHydration = !isSheetHydrated && !hydrationGraceExpired;

  const darkPaper = isDarkTheme && !prefs.keepWhitePaperInDarkMode;

  const formalNonBlankCount = allowFormalAnswer ? countNonBlankPages(answerDocHook.doc) : 0;
  const qScratchNonBlankCount = countNonBlankPages(qScratchHook.doc);
  const examScratchNonBlankCount = examId ? countNonBlankPages(examScratchHook.doc) : 0;

  const activePageIndex = Math.max(
    0,
    effectiveDoc.pages.findIndex((p) => p.id === effectiveActivePage.id)
  );
  const totalPages = effectiveDoc.pages.length;

  const hasQuestionNav = Boolean(onPrevQuestion || onNextQuestion || (totalQuestions && totalQuestions > 1));
  const navCounterText =
    typeof questionIndex === 'number' && typeof totalQuestions === 'number' && totalQuestions > 0
      ? `${questionIndex + 1} / ${totalQuestions}`
      : questionNumberLabel || '';
  const isFirstQuestion = !onPrevQuestion;
  const isLastQuestion = !onNextQuestion;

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
      paperStyle={effectiveActivePage.template}
      orientation={effectiveActivePage.orientation}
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
      canUndo={effectiveCanUndo}
      canRedo={effectiveCanRedo}
      stylusDetected={stylusDetected}
      onToolChange={switchTool}
      onSelectBrushTool={handleSelectBrushTool}
      onUpdateActiveBrush={handleUpdateActiveBrush}
      onSelectEraserMode={handleSelectEraserMode}
      onEraserWidthChange={(w) => updatePrefs({ eraserWidth: w })}
      onEraserAutoReturnToggle={() => updatePrefs({ eraserAutoReturnToPen: !prefs.eraserAutoReturnToPen })}
      onShapeKindChange={setShapeKind}
      onInputModeChange={(m) => updatePrefs({ inputMode: m })}
      onHandednessChange={(h) => updatePrefs({ handedness: h })}
      onPaperStyleChange={(tpl) => {
        updatePrefs({ defaultPaperStyle: tpl });
        effectiveMutatePage((p) => ({ ...p, template: tpl }), false);
      }}
      onOrientationChange={(ori) => {
        updatePrefs({ defaultOrientation: ori });
        effectiveMutatePage(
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
      onUndo={effectiveUndo}
      onRedo={effectiveRedo}
      onClearPage={effectiveClearPage}
    />
  );

  const isSyncProblem =
    effectiveSyncStatus === 'offline' || effectiveSyncStatus === 'error' || effectiveSyncStatus === 'conflict';

  const questionPaneElement = (
    <WorkbenchQuestionPane
      question={question}
      questionNumberLabel={questionNumberLabel}
      currentAnswer={currentAnswer}
      allowFormalAnswer={allowFormalAnswer}
      studyContext={studyContext}
      onSelectObjectiveAnswer={onSelectObjectiveAnswer}
      onAnnotateMedia={handleAnnotateMedia}
      onAddSubQuestionPage={(label, subQuestionId) => {
        answerDocHook.addPage({ label, subQuestionId });
        selectSheetTab('answer');
      }}
    />
  );

  return (
    <div
      data-testid="handwriting-workbench-modal"
      data-handwriting-no-select="true"
      data-layout-mode={isLandscapeSplit ? 'landscape' : 'portrait'}
      onContextMenu={(e) => {
        const target = e.target as HTMLElement | null;
        if (
          !target?.closest('[data-handwriting-allow-select="true"]') &&
          target?.tagName !== 'TEXTAREA' &&
          target?.tagName !== 'INPUT'
        ) {
          e.preventDefault();
        }
      }}
      className="ec-hw-noselect fixed inset-0 h-[100dvh] z-[85] flex flex-col bg-[#F5F6F8] dark:bg-slate-950 overflow-hidden"
    >
      {/* Clean Light-First Top Bar (46px, white in light mode, refined dark in dark mode) */}
      <div
        data-testid="hw-topbar"
        className="flex h-11 items-center justify-between gap-2 border-b border-[#E5E7EB] dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-[#1F2937] dark:text-slate-100 shrink-0"
      >
        {/* Left: Transparent Close + Lightweight Question Prev/Next Stepper */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="hw-close-btn"
            aria-label="关闭手写工作台"
            onClick={() => void handleCloseSafe()}
            className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white transition whitespace-nowrap"
          >
            <X className="h-4 w-4" />
            <span className="hidden sm:inline">关闭</span>
          </button>

          {hasQuestionNav && (
            <>
              <span className="h-4 w-px bg-[#E5E7EB] dark:bg-slate-800" />
              <div
                data-testid="hw-question-nav"
                className="inline-flex items-center gap-0.5 text-xs"
              >
                <button
                  type="button"
                  data-testid="hw-prev-question-btn"
                  aria-label="上一题"
                  disabled={isFirstQuestion || switchingQuestion}
                  onClick={() => void handleSwitchQuestion('prev')}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800 transition"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span
                  data-testid="hw-question-counter"
                  className="px-1.5 font-mono text-xs font-semibold text-[#1F2937] dark:text-slate-200 tabular-nums whitespace-nowrap"
                >
                  {navCounterText}
                </span>
                <button
                  type="button"
                  data-testid="hw-next-question-btn"
                  aria-label={isLastQuestion ? '已是最后一题' : '下一题'}
                  disabled={isLastQuestion || switchingQuestion}
                  onClick={() => void handleSwitchQuestion('next')}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800 transition"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </>
          )}
        </div>

        {/* Center: Calm Light-Gray Segmented Switcher (White + Brand Purple Active, ZERO neon yellow!) */}
        <div
          data-testid="hw-sheet-switcher"
          className="inline-flex items-center rounded-lg bg-[#F3F4F6] dark:bg-slate-800 p-0.5 text-xs shrink-0"
        >
          {allowFormalAnswer && (
            <button
              type="button"
              data-testid="hw-sheet-tab-answer"
              onClick={() => selectSheetTab('answer')}
              className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 font-semibold transition whitespace-nowrap ${
                sheetTab === 'answer'
                  ? 'bg-white dark:bg-slate-700 text-[#5546F5] dark:text-indigo-300 shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-black/5 dark:ring-white/10'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#1F2937] dark:hover:text-slate-200'
              }`}
            >
              <FileCheck2 className="h-3.5 w-3.5 shrink-0" />
              答题纸
              {formalNonBlankCount > 0 && (
                <span className="rounded-full bg-[#EEF0FF] dark:bg-indigo-500/20 px-1.5 text-[10px] font-bold text-[#5546F5] dark:text-indigo-300 leading-tight">
                  {formalNonBlankCount}
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            data-testid="hw-sheet-tab-scratchpad"
            onClick={() => selectSheetTab('question_scratch')}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 font-semibold transition whitespace-nowrap ${
              sheetTab === 'question_scratch'
                ? 'bg-white dark:bg-slate-700 text-[#5546F5] dark:text-indigo-300 shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-black/5 dark:ring-white/10'
                : 'text-[#64748B] dark:text-slate-400 hover:text-[#1F2937] dark:hover:text-slate-200'
            }`}
          >
            <PenLine className="h-3.5 w-3.5 shrink-0" />
            本题草稿
            {qScratchNonBlankCount > 0 && (
              <span className="rounded-full bg-[#EEF0FF] dark:bg-indigo-500/20 px-1.5 text-[10px] font-bold text-[#5546F5] dark:text-indigo-300 leading-tight">
                {qScratchNonBlankCount}
              </span>
            )}
          </button>
          {examId && (
            <button
              type="button"
              data-testid="hw-sheet-tab-exam-scratch"
              onClick={() => selectSheetTab('exam_scratch')}
              className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 font-semibold transition whitespace-nowrap ${
                sheetTab === 'exam_scratch'
                  ? 'bg-white dark:bg-slate-700 text-[#5546F5] dark:text-indigo-300 shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-black/5 dark:ring-white/10'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#1F2937] dark:hover:text-slate-200'
              }`}
            >
              <PenLine className="h-3.5 w-3.5 shrink-0" />
              全卷草稿
              {examScratchNonBlankCount > 0 && (
                <span className="rounded-full bg-[#EEF0FF] dark:bg-indigo-500/20 px-1.5 text-[10px] font-bold text-[#5546F5] dark:text-indigo-300 leading-tight">
                  {examScratchNonBlankCount}
                </span>
              )}
            </button>
          )}
          {!isFormalExam && (
            <button
              type="button"
              data-testid="hw-sheet-tab-personal-note"
              onClick={() => selectSheetTab('personal_note')}
              className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 font-semibold transition whitespace-nowrap ${
                sheetTab === 'personal_note'
                  ? 'bg-white dark:bg-slate-700 text-[#5546F5] dark:text-indigo-300 shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-black/5 dark:ring-white/10'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#1F2937] dark:hover:text-slate-200'
              }`}
            >
              <NotebookPen className="h-3.5 w-3.5 shrink-0" />
              个人笔记
            </button>
          )}
        </div>

        {/* Right: Exam Timer (exam only) + Calm Sync Status + Focus/Question Toggle + Submit */}
        <div className="flex items-center gap-1.5 shrink-0">
          {timerText && (
            <div
              data-testid="hw-exam-timer"
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 px-2 text-xs font-mono font-bold text-rose-600 dark:text-rose-300 whitespace-nowrap"
            >
              <Clock className="h-3.5 w-3.5 shrink-0" /> {timerText}
            </div>
          )}

          <span
            data-testid="hw-sync-status"
            title={
              effectiveSyncStatus === 'syncing' || effectiveSyncStatus === 'loading'
                ? '同步中'
                : effectiveSyncStatus === 'saved'
                  ? '已保存'
                  : effectiveSyncStatus === 'local_saved'
                    ? '本地已存'
                    : effectiveSyncStatus === 'offline'
                      ? '离线，本地已存'
                      : effectiveSyncStatus === 'error'
                        ? '同步失败，本地已存'
                        : '就绪'
            }
            className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium ${
              isSyncProblem
                ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300'
                : 'text-[#64748B] dark:text-slate-400'
            }`}
          >
            {effectiveSyncStatus === 'syncing' || effectiveSyncStatus === 'loading' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#5546F5]" />
            ) : effectiveSyncStatus === 'conflict' ? (
              <>
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                <span>冲突</span>
              </>
            ) : isSyncProblem ? (
              <>
                <CloudOff className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                <span>{effectiveSyncStatus === 'offline' ? '离线' : '未同步'}</span>
              </>
            ) : effectiveSyncStatus === 'local_saved' ? (
              <>
                <Cloud className="h-3.5 w-3.5 text-indigo-500" />
                <span className="hidden lg:inline">本地已存</span>
              </>
            ) : effectiveSyncStatus === 'saved' ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                <span className="hidden lg:inline">已保存</span>
              </>
            ) : (
              <Cloud className="h-3.5 w-3.5 text-slate-400" />
            )}
          </span>

          {isLandscapeSplit ? (
            <button
              type="button"
              data-testid="hw-focus-mode-btn"
              aria-label={focusMode ? '显示题目' : '全屏书写'}
              title={focusMode ? '显示题目栏' : '全屏专注书写'}
              onClick={() => setFocusMode((v) => !v)}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 transition"
            >
              {focusMode ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
          ) : (
            <button
              type="button"
              data-testid="hw-portrait-toggle-question-btn"
              aria-label={portraitQuestionOpen ? '收起题干' : '展开题干'}
              onClick={() => setPortraitQuestionOpen((v) => !v)}
              className="inline-flex h-8 items-center gap-0.5 rounded-lg px-2 text-xs font-semibold text-[#5546F5] hover:bg-[#EEF0FF] dark:text-indigo-300 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              题干
              {portraitQuestionOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
          )}

          {allowFormalAnswer && (
            <button
              type="button"
              disabled={exporting}
              data-testid="hw-apply-submit-btn"
              onClick={() => void handlePrepareApplyOrSubmit(true)}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#5546F5] px-3 text-xs font-semibold text-white hover:bg-indigo-600 disabled:opacity-50 whitespace-nowrap transition"
            >
              {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              {onSubmitDirectly ? '提交' : '应用'}
            </button>
          )}
        </div>
      </div>

      {/* Local Storage Quota / Persistence Warning Banner */}
      {effectiveStorageWarning && (
        <div
          data-testid="hw-storage-warning-banner"
          className="flex items-center justify-between gap-2 border-b border-rose-300 bg-rose-50 px-4 py-1.5 text-xs font-semibold text-rose-800 shrink-0"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 text-rose-600 shrink-0" />
            {effectiveStorageWarning}
          </span>
        </div>
      )}

      {/* Multi-Device Handwriting Conflict Resolution Banner (NEVER auto-overwrites!) */}
      {activeHandwritingConflict && (
        <div
          data-testid="hw-conflict-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 dark:bg-amber-950/60 px-4 py-2 text-xs text-amber-950 dark:text-amber-100 shrink-0"
        >
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-1.5 font-bold">
              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
              检测到多端笔迹版本冲突（本机 {activeHandwritingConflict.localDoc.pages.length} 页 / 云端 v
              {activeHandwritingConflict.serverDoc.version} · {activeHandwritingConflict.serverDoc.pages.length} 页），双方笔迹均已完整保留：
            </div>
            {activeHandwritingConflict.reasons.length > 0 && (
              <div className="text-[11px] text-amber-800 dark:text-amber-200 pl-5">
                {activeHandwritingConflict.reasons.join('；')}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {activeHandwritingConflict.canSafeMerge && (
              <button
                type="button"
                data-testid="hw-conflict-merge-btn"
                onClick={() =>
                  void activeHook.resolveConflict('safe_merge').then((r) => {
                    if (r.ok) setToast('已安全合并双方独立笔迹');
                  })
                }
                className="rounded-lg bg-emerald-600 px-2.5 py-1 font-bold text-white hover:bg-emerald-700"
              >
                安全合并双方笔迹
              </button>
            )}
            <button
              type="button"
              data-testid="hw-conflict-copy-btn"
              onClick={() =>
                void activeHook.resolveConflict('save_conflict_copy').then((r) => {
                  if (r.ok) setToast('已将本机笔迹另存为冲突副本，并加载云端版本');
                })
              }
              className="rounded-lg bg-indigo-600 px-2.5 py-1 font-bold text-white hover:bg-indigo-700"
            >
              另存冲突副本
            </button>
            <button
              type="button"
              data-testid="hw-conflict-server-btn"
              onClick={() =>
                void activeHook.resolveConflict('use_server').then((r) => {
                  if (r.ok) setToast('已采用云端最新版本');
                })
              }
              className="rounded-lg border border-amber-400 bg-white dark:bg-slate-800 px-2.5 py-1 font-semibold text-amber-900 dark:text-amber-100 hover:bg-amber-100"
            >
              采用云端版本
            </button>
            <button
              type="button"
              data-testid="hw-conflict-local-btn"
              onClick={() => {
                if (!window.confirm('确认使用本机笔迹覆盖云端最新版本吗？')) return;
                void activeHook.resolveConflict('keep_local').then((r) => {
                  if (r.ok) setToast('已确认使用本机笔迹覆盖云端');
                });
              }}
              className="rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1 font-semibold text-rose-700 hover:bg-rose-100"
            >
              保留本机（确认覆盖）
            </button>
          </div>
        </div>
      )}

      {/* Multi-Device Personal Note Conflict Banner inside Workbench Personal Note Tab */}
      {activePersonalNoteConflict && (
        <div
          data-testid="hw-note-conflict-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 dark:bg-amber-950/60 px-4 py-2 text-xs text-amber-950 dark:text-amber-100 shrink-0"
        >
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-1.5 font-bold">
              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
              个人笔记多端版本冲突（云端 v{activePersonalNoteConflict.serverNote.revision}），已同时保留双方内容：
            </div>
            {activePersonalNoteConflict.reasons.length > 0 && (
              <div className="text-[11px] text-amber-800 dark:text-amber-200 pl-5">
                {activePersonalNoteConflict.reasons.join('；')}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {activePersonalNoteConflict.canSafeMerge && (
              <button
                type="button"
                data-testid="hw-note-conflict-merge-btn"
                onClick={() => void personalNoteHook.resolveConflict('safe_merge').then(() => setToast('已安全合并笔记'))}
                className="rounded-lg bg-emerald-600 px-2.5 py-1 font-bold text-white hover:bg-emerald-700"
              >
                安全合并
              </button>
            )}
            <button
              type="button"
              data-testid="hw-note-conflict-copy-btn"
              onClick={() => void personalNoteHook.resolveConflict('save_conflict_copy').then(() => setToast('已另存为冲突副本'))}
              className="rounded-lg bg-indigo-600 px-2.5 py-1 font-bold text-white hover:bg-indigo-700"
            >
              另存冲突副本
            </button>
            <button
              type="button"
              data-testid="hw-note-conflict-server-btn"
              onClick={() => void personalNoteHook.resolveConflict('keep_server').then(() => setToast('已采用云端版本'))}
              className="rounded-lg border border-amber-400 bg-white px-2.5 py-1 font-semibold text-amber-900"
            >
              采用云端版本
            </button>
            <button
              type="button"
              data-testid="hw-note-conflict-local-btn"
              onClick={() => {
                if (!window.confirm('确认使用本机笔记覆盖云端最新版本吗？')) return;
                void personalNoteHook.resolveConflict('overwrite_server').then(() => setToast('已覆盖云端版本'));
              }}
              className="rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1 font-semibold text-rose-700"
            >
              保留本机（确认覆盖）
            </button>
          </div>
        </div>
      )}

      {/* Portrait Collapsible Question & Review Drawer */}
      {!isLandscapeSplit && portraitQuestionOpen && (
        <div
          data-testid="hw-portrait-question-pane"
          className="max-h-[36dvh] overflow-y-auto border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3 shrink-0"
        >
          {questionPaneElement}
        </div>
      )}

      {/* Main Split-Screen Body */}
      <div ref={containerRef} className="flex-1 min-h-0 flex flex-row overflow-hidden">
        {/* Landscape Left Question & Full Instant-Review Pane (35% default, resizable, independent scroll) */}
        {isLandscapeSplit && !focusMode && (
          <>
            <div
              data-testid="hw-left-question-pane"
              style={{ width: `${leftPanePct}%` }}
              className="flex flex-col border-r border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 min-h-0 shrink-0"
            >
              <div className="flex-1 overflow-y-auto p-3.5">{questionPaneElement}</div>
            </div>

            {/* Draggable Splitter Handle */}
            <div
              onPointerDown={(e) => {
                e.preventDefault();
                draggingSplitRef.current = true;
              }}
              className="flex w-1.5 cursor-col-resize items-center justify-center bg-[#E5E7EB]/70 dark:bg-slate-800 hover:bg-[#5546F5]/40 transition-colors shrink-0 touch-none"
              title="拖动调整分栏比例"
            >
              <GripVertical className="h-3.5 w-3.5 text-slate-400" />
            </div>
          </>
        )}

        {/* Right / Main Handwriting Canvas Arena */}
        <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
          {toast && (
            <div className="pointer-events-none absolute top-12 left-1/2 -translate-x-1/2 z-30 rounded-full bg-slate-900/90 px-3.5 py-1 text-xs font-semibold text-white shadow-lg">
              {toast}
            </div>
          )}

          {prefs.toolbarPosition === 'top' && toolbarElement}

          {/* Compact Personal Note Target & Pin Strip (only when on Personal Note tab) */}
          {isPersonalNoteTab && (
            <div
              data-testid="hw-personal-note-bar"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E7EB] dark:border-slate-800 bg-[#F9FAFB] dark:bg-slate-900/80 px-3 py-1.5 text-[11px] shrink-0"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-medium text-[#64748B] dark:text-slate-400 whitespace-nowrap">归属：</span>
                <button
                  type="button"
                  data-testid="hw-note-scope-question"
                  onClick={() => {
                    setPinnedNoteId(null);
                    setNoteTargetScope('question');
                  }}
                  className={`rounded-md px-2 py-0.5 font-semibold whitespace-nowrap transition ${
                    !pinnedNoteId && noteTargetScope === 'question'
                      ? 'bg-[#EEF0FF] text-[#5546F5] dark:bg-indigo-500/20 dark:text-indigo-300'
                      : 'text-[#64748B] hover:bg-[#F3F4F6] dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  本题笔记
                </button>
                {question.chapterId && (
                  <button
                    type="button"
                    data-testid="hw-note-scope-chapter"
                    onClick={() => {
                      setPinnedNoteId(null);
                      setNoteTargetScope('chapter');
                    }}
                    className={`rounded-md px-2 py-0.5 font-semibold whitespace-nowrap transition ${
                      !pinnedNoteId && noteTargetScope === 'chapter'
                        ? 'bg-[#EEF0FF] text-[#5546F5] dark:bg-indigo-500/20 dark:text-indigo-300'
                        : 'text-[#64748B] hover:bg-[#F3F4F6] dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    本章笔记
                  </button>
                )}
                {personalNoteHook.note && (
                  <span className="truncate text-[#64748B] dark:text-slate-400 hidden sm:inline">
                    · {personalNoteHook.note.title}
                  </span>
                )}
              </div>
              <button
                type="button"
                data-testid="hw-note-pin-btn"
                disabled={!personalNoteHook.note}
                onClick={() => {
                  if (pinnedNoteId) {
                    setPinnedNoteId(null);
                    setToast('已取消固定，切题自动跟随新题笔记');
                  } else if (personalNoteHook.note) {
                    setPinnedNoteId(personalNoteHook.note.id);
                    setToast('已固定当前笔记，切题期间持续记录在此页');
                  }
                }}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-semibold whitespace-nowrap transition ${
                  pinnedNoteId
                    ? 'bg-[#EEF0FF] text-[#5546F5] dark:bg-indigo-500/20 dark:text-indigo-300'
                    : 'text-[#64748B] hover:bg-[#F3F4F6] dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Pin className="h-3 w-3" /> {pinnedNoteId ? '已固定(切题不切换)' : '固定此笔记'}
              </button>
            </div>
          )}

          <div className="relative flex-1 min-h-0 flex flex-row overflow-hidden">
            {waitingForHydration && (
              <div
                data-testid="hw-hydrating-pill"
                className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-30 inline-flex items-center gap-1.5 rounded-full border border-indigo-200 dark:border-indigo-800 bg-white/95 dark:bg-slate-900/95 px-3 py-1 text-xs font-semibold text-indigo-700 dark:text-indigo-300 shadow-sm"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在恢复历史草稿，避免覆盖已有笔迹...
              </div>
            )}
            {prefs.toolbarPosition === 'left' && toolbarElement}

            <HandwritingCanvasStage
              ref={canvasStageRef}
              page={effectiveActivePage}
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
              readOnly={waitingForHydration}
              sheetKind={sheetTab === 'answer' ? 'answer' : 'scratchpad'}
              otherPages={effectiveDoc.pages
                .filter((p) => p.id !== effectiveActivePage.id)
                .map((p, idx) => ({ id: p.id, label: `P${idx + 1}` }))}
              longPressQuickBarEnabled={prefs.longPressQuickBarEnabled}
              longPressDelayMs={prefs.longPressDelayMs}
              twoFingerTapUndo={prefs.twoFingerTapUndo}
              threeFingerTapRedo={prefs.threeFingerTapRedo}
              hoverPreviewEnabled={prefs.hoverPreviewEnabled}
              sideButtonAction={prefs.sideButtonAction}
              onMutatePage={effectiveMutatePage}
              onUndo={() => {
                effectiveUndo();
                setToast('已撤销');
              }}
              onRedo={() => {
                effectiveRedo();
                setToast('已重做');
              }}
              onAutoReturnFromEraser={() => {
                switchTool(prefs.lastBrushTool || 'pen');
              }}
              onToggleEraserQuick={handleToggleEraserQuick}
              onOpenArcQuickBar={openArcAt}
              onArcSlideMove={handleArcSlideMove}
              onArcSlideEnd={handleArcSlideEnd}
              onCopySelectionToPage={(targetId, payload) => {
                effectiveAppendElements(targetId, payload);
                setToast('已复制到目标页');
              }}
              onCopySelectionToFormalAnswer={
                allowFormalAnswer && !isPersonalNoteTab
                  ? (payload) => {
                      answerDocHook.appendElementsToPage(answerDocHook.activePage.id, payload);
                      setToast('已复制到答题纸');
                    }
                  : undefined
              }
              onTransferSelectionToNote={
                !isFormalExam && !isPersonalNoteTab
                  ? (payload) => {
                      canvasStageRef.current?.commitInProgressStroke();
                      setTransferModal({ open: true, mode: 'selection', selection: payload });
                    }
                  : undefined
              }
              onStylusDetected={() => setStylusDetected(true)}
            />

            {prefs.toolbarPosition === 'right' && toolbarElement}
          </div>

          {/* Ultra-Compact Bottom Page Bar */}
          <div className="relative flex items-center justify-between gap-2 border-t border-[#E5E7EB] dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs shrink-0">
            <div className="flex items-center gap-1.5">
              {sheetTab !== 'answer' && !isPersonalNoteTab && allowFormalAnswer && (
                <button
                  type="button"
                  data-testid="hw-convert-scratch-to-answer-btn"
                  onClick={handleConvertScratchPageToFormal}
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-[#EEF0FF] px-2.5 text-[11px] font-semibold text-[#5546F5] hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-indigo-300 whitespace-nowrap transition"
                >
                  <MoveRight className="h-3.5 w-3.5" /> 转为答题纸
                </button>
              )}
              {!isFormalExam && !isPersonalNoteTab && (
                <button
                  type="button"
                  data-testid="hw-save-scratch-to-note-btn"
                  onClick={() => {
                    canvasStageRef.current?.commitInProgressStroke();
                    setTransferModal({ open: true, mode: 'current_page', selection: null });
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11px] font-semibold text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap transition"
                >
                  <NotebookPen className="h-3.5 w-3.5 text-[#5546F5] dark:text-indigo-400" /> 保存到笔记
                </button>
              )}
              {!isFormalExam && (
                <button
                  type="button"
                  data-testid="hw-share-to-comment-btn"
                  title="导出当前手写页并公开分享到本题评论区"
                  onClick={() => {
                    canvasStageRef.current?.commitInProgressStroke();
                    if (!isPageNonBlank(effectiveActivePage)) {
                      setToast('当前页面为空白，先写点内容再分享吧');
                      return;
                    }
                    const exportW = 1200;
                    const exportH = Math.round(exportW * 1.35);
                    const offscreen = document.createElement('canvas');
                    offscreen.width = exportW;
                    offscreen.height = exportH;
                    const ctx = offscreen.getContext('2d');
                    if (!ctx) return;
                    renderPageToContext(ctx, effectiveActivePage, exportW, exportH, {
                      darkPaper: false,
                      exportMode: true,
                    });
                    setShareCommentModal({ open: true, imageDataUrl: offscreen.toDataURL('image/png') });
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap transition"
                >
                  <Share2 className="h-3.5 w-3.5 text-indigo-500" /> 分享评论
                </button>
              )}
            </div>

            <div data-testid="hw-page-pager" className="flex items-center gap-1">
              <button
                type="button"
                aria-label="上一页纸"
                disabled={activePageIndex <= 0}
                onClick={() => effectiveSelectPage(effectiveDoc.pages[activePageIndex - 1].id)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-30"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>

              <button
                ref={pageIndicatorBtnRef}
                type="button"
                data-testid="hw-page-indicator-btn"
                aria-label="管理页面"
                onClick={() => {
                  setPageMenuOpen((prev) => {
                    const next = !prev;
                    if (next && pageIndicatorBtnRef.current) {
                      const r = pageIndicatorBtnRef.current.getBoundingClientRect();
                      const menuW = 256;
                      const left = Math.max(8, Math.min(r.left + r.width / 2 - menuW / 2, window.innerWidth - menuW - 8));
                      const bottom = Math.max(8, window.innerHeight - r.top + 8);
                      setPageMenuPos({ left, bottom });
                    }
                    return next;
                  });
                }}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 font-mono text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <span>
                  {activePageIndex + 1} / {totalPages}
                </span>
                {isPageNonBlank(effectiveActivePage) && (
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                )}
              </button>

              <button
                type="button"
                aria-label="下一页纸"
                disabled={activePageIndex >= totalPages - 1}
                onClick={() => effectiveSelectPage(effectiveDoc.pages[activePageIndex + 1].id)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-30"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                data-testid="hw-add-page-btn"
                aria-label="新增一页"
                title="新增一页"
                onClick={() => {
                  canvasStageRef.current?.commitInProgressStroke();
                  effectiveAddPage({ label: `${totalPages + 1}` });
                }}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-dashed border-indigo-400 bg-indigo-50/50 text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-950/50 dark:text-indigo-300"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            <div className="w-8 sm:w-20 flex justify-end">
              <button
                type="button"
                aria-label="复制当前页"
                title="复制当前页"
                onClick={() => {
                  canvasStageRef.current?.commitInProgressStroke();
                  effectiveAddPage({ cloneFromPage: effectiveActivePage, label: `${totalPages + 1}` });
                }}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Page Management Portal Popover */}
            {pageMenuOpen &&
              typeof document !== 'undefined' &&
              createPortal(
                <>
                  <div
                    data-handwriting-no-select="true"
                    onPointerDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setPageMenuOpen(false);
                    }}
                    onTouchStart={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    className="ec-hw-noselect fixed inset-0 z-[84] bg-transparent"
                  />
                  <div
                    data-testid="hw-page-menu"
                    data-handwriting-no-select="true"
                    onPointerDown={(e) => e.stopPropagation()}
                    onTouchStart={(e) => e.stopPropagation()}
                    onContextMenu={(e) => e.preventDefault()}
                    style={{
                      position: 'fixed',
                      left: `${pageMenuPos?.left ?? 16}px`,
                      bottom: `${pageMenuPos?.bottom ?? 52}px`,
                    }}
                    className="ec-hw-noselect z-[85] w-64 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 shadow-2xl space-y-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between px-1 text-[11px] font-bold text-slate-500">
                      <span>页面管理 ({totalPages})</span>
                      <button type="button" onClick={() => setPageMenuOpen(false)} className="p-0.5 text-slate-400">
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="max-h-44 overflow-y-auto space-y-1">
                      {effectiveDoc.pages.map((p, idx) => {
                        const isAct = p.id === effectiveActivePage.id;
                        return (
                          <div
                            key={p.id}
                            className={`flex items-center justify-between rounded-xl px-2 py-1.5 ${
                              isAct
                                ? 'bg-indigo-50 text-indigo-800 font-bold dark:bg-indigo-950/60 dark:text-indigo-200'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            <button
                              type="button"
                              data-testid={`hw-page-btn-${idx}`}
                              onClick={() => {
                                effectiveSelectPage(p.id);
                                setPageMenuOpen(false);
                              }}
                              className="flex items-center gap-1.5 flex-1 text-left"
                            >
                              <span className="font-mono">P{idx + 1}</span>
                              {isPageNonBlank(p) && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
                            </button>
                            {totalPages > 1 && (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  aria-label="前移"
                                  disabled={idx === 0}
                                  onClick={() => effectiveMovePage(p.id, -1)}
                                  className="p-1 disabled:opacity-30"
                                >
                                  <ArrowUp className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  aria-label="后移"
                                  disabled={idx === totalPages - 1}
                                  onClick={() => effectiveMovePage(p.id, 1)}
                                  className="p-1 disabled:opacity-30"
                                >
                                  <ArrowDown className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  aria-label="删除页"
                                  onClick={() => effectiveDeletePage(p.id)}
                                  className="p-1 text-rose-500"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>,
                document.body
              )}
          </div>
        </div>
      </div>

      {/* Goodnotes-Style Radial Arc Quick Toolbar Portal */}
      <ArcQuickToolbar
        open={arcState.open}
        layout={arcLayout}
        activeTool={tool}
        eraserMode={prefs.eraserMode}
        activeColor={activeBrushProfile.color}
        activeStrokeWidth={activeBrushProfile.width}
        activeEraserWidth={prefs.eraserWidth}
        activeShapeKind={shapeKind}
        canUndo={effectiveCanUndo}
        secondaryItems={arcSecondaryItems}
        hoveredTarget={arcState.hovered}
        isSliding={arcState.isSliding}
        onSelectPrimary={executeArcPrimary}
        onSelectSecondary={executeArcSecondary}
        onClose={() => setArcState((s) => ({ ...s, open: false, isSliding: false, hovered: null }))}
      />

      {/* One-Click Scratchpad / Lasso -> Personal Note Transfer Modal */}
      {!isFormalExam && (
        <ScratchpadTransferModal
          open={transferModal.open}
          initialMode={transferModal.mode}
          allPages={activeHook.doc.pages}
          activePage={activeHook.activePage}
          selection={transferModal.selection}
          context={{
            courseId,
            questionId: question.id,
            questionTitle: question.stem?.replace(/\s+/g, ' ').trim().slice(0, 40),
            chapterId: question.chapterId || null,
          }}
          onSuccess={(savedNote, added) => {
            setToast(`已保存到「${savedNote.title.slice(0, 14)}」(+${added || 1}页)`);
          }}
          onClose={() => setTransferModal((prev) => ({ ...prev, open: false, selection: null }))}
        />
      )}

      {/* Explicit Confirmation Modal: Share Exported Handwriting PNG to Public Question Comments (Disabled in Formal Exams) */}
      {!isFormalExam && (
        <ShareHandwritingToCommentModal
          open={shareCommentModal.open}
          questionId={question.id}
          imageDataUrl={shareCommentModal.imageDataUrl}
          onClose={() => setShareCommentModal({ open: false, imageDataUrl: null })}
          onShared={() => {
            setToast('手写推导图已发布到本题评论区');
            onCommentShared?.();
          }}
        />
      )}

      {/* Pre-Submit Answer Confirmation Preview Modal */}
      {previewSubmit && (
        <div
          data-testid="hw-submit-preview-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-xl max-h-[86dvh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-extrabold text-slate-900 dark:text-slate-100">
                <Eye className="h-4 w-4 text-indigo-600" /> 答卷预览
              </div>
              <button type="button" onClick={() => setPreviewSubmit(null)} className="rounded-lg p-1 text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3 text-xs">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-2">
                  <div className="text-base font-extrabold text-indigo-700">{previewSubmit.images.length} 页</div>
                  <div className="text-slate-600">答题纸</div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-2">
                  <div className="text-base font-extrabold text-slate-800">
                    {textAnswer.trim() || extraPhotoDataUrl ? '有' : '无'}
                  </div>
                  <div className="text-slate-600">文字/拍照</div>
                </div>
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-2">
                  <div className="text-base font-extrabold text-amber-800">{previewSubmit.scratchNonBlankCount} 页</div>
                  <div className="text-amber-700">草稿(不批改)</div>
                </div>
              </div>

              {previewSubmit.images.length === 0 && !textAnswer.trim() && previewSubmit.scratchNonBlankCount > 0 && (
                <div
                  data-testid="hw-scratchpad-only-warning"
                  className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-amber-900 flex items-start gap-2"
                >
                  <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="space-y-1.5">
                    <div className="font-bold">仅草稿有内容，是否返回答题纸？</div>
                    <div>草稿不会参与 AI 批改，可在草稿页点击「转为答题纸」。</div>
                  </div>
                </div>
              )}

              {previewSubmit.images.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {previewSubmit.images.map((img, i) => (
                    <div key={i} className="rounded-xl border border-slate-200 overflow-hidden bg-slate-50">
                      <div className="px-2 py-1 bg-slate-100 text-[11px] font-bold text-slate-600">P{i + 1}</div>
                      <img src={img} alt={`答卷 P${i + 1}`} className="w-full h-44 object-contain bg-white" />
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 px-4 py-2.5 text-xs">
              <button
                type="button"
                onClick={() => setPreviewSubmit(null)}
                className="rounded-xl border border-slate-200 bg-white px-3.5 py-1.5 font-semibold text-slate-600 hover:bg-slate-100"
              >
                返回答题纸
              </button>
              <button
                type="button"
                disabled={exporting}
                data-testid="hw-confirm-submit-btn"
                onClick={() => void handleConfirmPreviewSubmit()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                {onSubmitDirectly ? '确认提交' : '确认应用'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
