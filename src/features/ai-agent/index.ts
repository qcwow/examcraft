export { aiAgentApi } from './api';
export { QuestionAiDrawer } from '../../components/QuestionAiDrawer';
export {
  PageContextProvider,
  useAiPageContext,
  useRegisterAiPageContext,
  type OpenTeacherRequest,
} from './context/PageContextProvider';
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
