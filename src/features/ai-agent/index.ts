export { aiAgentApi } from './api';
export {
  PageContextProvider,
  useAiPageContext,
  useRegisterAiPageContext,
  useRegisterQuestionContextResolver,
  type OpenTeacherRequest,
  type QuestionContextResolver,
} from './context/PageContextProvider';
export {
  QUESTION_SCOPED_CONTEXT_KEYS,
  mergeCleanPageContextPatch,
  buildMistakesOverviewContext,
  buildMistakeQuestionContext,
  buildDrillQuestionContext,
  buildSpecialtyQuestionContext,
  buildMockExamQuestionContext,
} from './utils/pageContextBuilder';
export { GlobalAiTeacher } from './components/GlobalAiTeacher';
export { GlobalSelectionPopover } from './components/GlobalSelectionPopover';
export { useFloatingWindow } from './hooks/useFloatingWindow';
export {
  computeDefaultFloatingRect,
  clampFloatingRect,
  applyResizeDelta,
  clampBallPosition,
  type FloatingRect,
  type FloatingBallPos,
  type ResizeDirection,
  type WindowLayoutMode,
} from './utils/windowGeometry';
export {
  TeacherSessionController,
  resolveConversationContextLock,
  type ResolvedContextLock,
  type TeacherAttachmentSummary,
  type TeacherSessionSnapshot,
} from './utils/teacherContextState';
