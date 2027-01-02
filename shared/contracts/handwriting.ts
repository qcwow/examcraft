export type HandwritingAnswerMode = 'text' | 'handwriting' | 'photo';

export type HandwritingTool =
  | 'pen'
  | 'ballpoint'
  | 'highlighter'
  | 'eraser_stroke'
  | 'eraser_pixel'
  | 'lasso'
  | 'pan'
  | 'shape'
  | 'text';

export type BasicShapeKind =
  | 'line'
  | 'dashed_line'
  | 'arrow'
  | 'double_arrow'
  | 'rect'
  | 'round_rect'
  | 'circle'
  | 'ellipse'
  | 'diamond'
  | 'triangle'
  | 'polyline';

export type UmlShapeKind =
  | 'uml_actor'
  | 'uml_usecase'
  | 'uml_boundary'
  | 'uml_class'
  | 'uml_association'
  | 'uml_dependency'
  | 'uml_generalization'
  | 'uml_aggregation'
  | 'uml_composition'
  | 'uml_include'
  | 'uml_extend'
  | 'uml_lifeline';

export type HandwritingShapeKind = BasicShapeKind | UmlShapeKind;

export type PaperTemplateStyle = 'blank' | 'ruled' | 'grid' | 'dot';
export type PaperOrientation = 'portrait' | 'landscape';
export type InputModePolicy = 'smart' | 'pen_only' | 'pen_and_touch' | 'mouse_only';
export type HandwritingSheetKind = 'answer' | 'scratchpad' | 'note';
export type HandwritingSyncStatus = 'idle' | 'saved' | 'local_saved' | 'syncing' | 'offline' | 'conflict' | 'error';

/**
 * Compact normalized stroke point tuple: [x, y, pressure]
 * x, y are normalized in [0, 1] relative to the logical page dimensions so screen rotation,
 * split-pane resizing, and zoom changes NEVER shift ink coordinates.
 */
export type HandwritingPoint = [number, number, number];

export type HandwritingBrushTool = 'pen' | 'ballpoint' | 'highlighter';

export type PencilHardwareAction =
  | 'toggle_eraser'
  | 'toggle_last_tool'
  | 'open_quick_bar'
  | 'open_color_panel'
  | 'off';

export type StylusSideButtonAction = 'temp_eraser' | 'open_quick_bar' | 'toggle_eraser' | 'off';

export interface HandwritingBrushProfile {
  color: string;
  width: number;
  opacity: number;
  pressureEnabled: boolean;
  /** 0.25..1.0 scaling factor for pressure width modulation */
  pressureSensitivity: number;
  /** 0..1 curve smoothing intensity (0 = crisp raw polyline, 0.5 = balanced, 1 = silky) */
  smoothing: number;
  presetColors: string[];
}

export interface HandwritingStroke {
  id: string;
  tool: 'pen' | 'ballpoint' | 'highlighter' | 'eraser_pixel';
  color: string;
  /** Logical stroke width relative to 1000px logical page width (e.g. 2.5 = 0.25% of page width) */
  width: number;
  opacity: number;
  pressureEnabled: boolean;
  /** Optional pressure sensitivity (0.25..1.0); defaults to 0.75 for historical strokes */
  pressureSensitivity?: number;
  /** Optional smoothing factor (0..1); defaults to 0.5 for historical strokes */
  smoothing?: number;
  points: HandwritingPoint[];
  /** Normalized bounding box [minX, minY, maxX, maxY] for fast hit-testing & culling */
  bbox: [number, number, number, number];
}

export interface HandwritingShapeElement {
  id: string;
  kind: HandwritingShapeKind;
  /** Normalized start & end coordinates [0, 1] */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  strokeWidth: number;
  fillColor?: string;
  label?: string;
  /** Optional extra compartments (e.g. UML class attributes & methods) */
  subLabels?: string[];
  /** Optional normalized polyline vertices */
  points?: Array<[number, number]>;
}

export interface HandwritingTextElement {
  id: string;
  x: number;
  y: number;
  text: string;
  color: string;
  /** Logical font size relative to 1000px logical page width */
  fontSize: number;
}

export interface HandwritingPage {
  id: string;
  order: number;
  label?: string;
  subQuestionId?: string | null;
  template: PaperTemplateStyle;
  orientation: PaperOrientation;
  /** Logical page dimensions (default A4 ratio: 1000 x 1414 portrait or 1414 x 1000 landscape) */
  width: number;
  height: number;
  /** Non-destructive read-only reference image background (Chapter 10: annotate on original diagram) */
  backgroundImageUrl?: string | null;
  backgroundMediaId?: string | null;
  strokes: HandwritingStroke[];
  shapes: HandwritingShapeElement[];
  texts: HandwritingTextElement[];
  updatedAt: string;
}

export interface HandwritingDocument {
  scopeKey: string;
  courseId: string;
  questionId: string | null;
  examId?: string | null;
  examItemId?: string | null;
  sheetKind: HandwritingSheetKind;
  version: number;
  pages: HandwritingPage[];
  activePageId: string;
  updatedAt: string;
}

export interface LocalStorageWriteResult {
  ok: boolean;
  backend: 'idb' | 'localStorage' | 'none';
  quotaExceeded?: boolean;
  error?: string;
}

export interface StoredLocalHandwritingRecord {
  storageKey: string;
  userId: string;
  scopeKey: string;
  doc: HandwritingDocument;
  dirty: boolean;
  baseVersion: number;
  baseDoc: HandwritingDocument | null;
  editSeq: number;
  savedSeq: number;
  conflictServerDoc?: HandwritingDocument | null;
  conflictReasons?: string[];
  savedAt: string;
}

export interface HandwritingConflictInfo {
  localDoc: HandwritingDocument;
  serverDoc: HandwritingDocument;
  baseDoc: HandwritingDocument | null;
  canSafeMerge: boolean;
  mergedDoc: HandwritingDocument | null;
  reasons: string[];
  detectedAt: string;
}

export interface HandwritingUserPreferences {
  preferredAnswerMode: HandwritingAnswerMode;
  inputMode: InputModePolicy;
  toolbarPosition: 'top' | 'left' | 'right';
  handedness: 'right' | 'left';
  keepWhitePaperInDarkMode: boolean;
  defaultPaperStyle: PaperTemplateStyle;
  defaultOrientation: PaperOrientation;
  penColor: string;
  penWidth: number;
  pressureEnabled: boolean;
  eraserMode: 'eraser_stroke' | 'eraser_pixel';
  eraserWidth: number;
  /** Automatically return to last-used brush after completing an erase gesture */
  eraserAutoReturnToPen: boolean;
  /** Last active brush tool for quick restoration after erasing */
  lastBrushTool: HandwritingBrushTool;
  /** Independent per-brush parameter memory (pen / ballpoint / highlighter) */
  brushProfiles: Record<HandwritingBrushTool, HandwritingBrushProfile>;
  /** Goodnotes-style stationary pen tip long-press radial arc quick toolbar */
  longPressQuickBarEnabled: boolean;
  longPressDelayMs: number;
  /** Multi-finger quick tap gestures */
  twoFingerTapUndo: boolean;
  threeFingerTapRedo: boolean;
  /** Stylus hover cursor preview (supported on Apple Pencil Hover iPads & desktop) */
  hoverPreviewEnabled: boolean;
  /** Third-party stylus barrel side-button action */
  sideButtonAction: StylusSideButtonAction;
  /** Native-bridgeable Apple Pencil 2/Pro barrel double-tap mapping */
  barrelDoubleTapAction: PencilHardwareAction;
  /** Native-bridgeable Apple Pencil Pro squeeze mapping */
  squeezeAction: PencilHardwareAction;
  /** Saved split pane percentage (24..55) for iPad landscape */
  leftPanePct: number;
}

export interface HandwritingSubmissionSnapshot {
  id: string;
  userId: string;
  courseId: string;
  questionId: string;
  examId: string | null;
  examItemId: string | null;
  answerDoc: HandwritingDocument | null;
  scratchpadDoc: HandwritingDocument | null;
  exportedImages: string[];
  createdAt: string;
}
