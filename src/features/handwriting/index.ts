export { handwritingApi } from './api';
export {
  HandwritingAnswerBar,
  SubmittedHandwritingGallery,
} from './components/HandwritingAnswerBar';
export {
  HandwritingWorkbenchHost,
  HandwritingWorkbenchLoadingShell,
  preloadHandwritingWorkbench,
  resetWorkbenchLazyCache,
} from './components/HandwritingWorkbenchHost';
export {
  computeToolCursorGeometry,
  isHoverCursorPointerType,
  type CursorGeometry,
  type CustomCursorKind,
} from './engine/cursorMetrics';
export { type HandwritingWorkbenchModalProps } from './components/HandwritingWorkbenchModal';
export {
  type WorkbenchSkimContext,
  type WorkbenchStudyContext,
  type WorkbenchStudyMode,
} from './components/WorkbenchQuestionPane';
export {
  clientToNormalized,
  computeStrokeBBox,
  countNonBlankPages,
  decodeAnswerImagesPayload,
  detectDeviceCapabilities,
  encodeAnswerImagesPayload,
  hitTestShape,
  hitTestStroke,
  hitTestText,
  isPageNonBlank,
  isStrokeInsideLasso,
  pointInPolygon,
  scaleShapeAround,
  scaleStrokeAround,
  translateShape,
  translateStroke,
} from './engine/geometry';
export {
  eraseStrokesPartially,
  getEraserRadiusLogical,
  hitTestShapeByCapsule,
  hitTestStrokeByCapsule,
  intersectSegmentWithCapsule,
  splitStrokeByEraserCapsule,
} from './engine/partialEraser';
export {
  computeArcToolbarLayout,
  hitTestArcItems,
  type ArcItemCoord,
  type ArcSafeBounds,
  type ArcToolbarLayout,
} from './engine/arcLayout';
export { StationaryLongPressController } from './engine/longPressGesture';
export {
  detectStylusHardwareSupport,
  isHardwareEraserPointer,
  isStylusSideButtonPointer,
  subscribeNativePencilEvents,
  type NativePencilEventDetail,
  type NativePencilEventType,
  type StylusHardwareCapabilityReport,
} from './engine/pencilBridge';
export {
  PalmRejectionController,
  type MultiFingerTapGesture,
  type PointerRoleDecision,
  type PointerSampleInfo,
} from './engine/palmRejection';
export {
  computeToolbarPopoverLayout,
  type FloatingPopoverAnchorRect,
  type FloatingPopoverLayout,
} from './engine/popoverPosition';
export {
  buildAnswerScopeKey,
  buildExamPublicScratchpadScopeKey,
  buildQuestionScratchpadScopeKey,
  createBlankPage,
  createEmptyDocument,
  DEFAULT_BRUSH_PROFILES,
  DEFAULT_HANDWRITING_PREFS,
  findScratchpadOnlyExamItemLabels,
  loadHandwritingPrefs,
  loadLocalHandwritingDoc,
  saveHandwritingPrefs,
  saveLocalHandwritingDoc,
} from './storage/handwritingStorage';
