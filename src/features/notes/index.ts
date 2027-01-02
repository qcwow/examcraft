export { MyNotesView } from './MyNotesView';
export { NoteStudioModal, type NoteStudioMode, type NoteStudioModalProps } from './components/NoteStudioModal';
export {
  ScratchpadTransferModal,
  type ScratchpadTransferContext,
  type ScratchpadTransferModalProps,
} from './components/ScratchpadTransferModal';
export { QuestionNotePanel, type QuestionNotePanelProps } from './components/QuestionNotePanel';
export { NoteContentPreview, type NoteContentPreviewProps } from './components/NoteContentPreview';
export { HandwritingPagePreview, type HandwritingPagePreviewProps } from './components/HandwritingPagePreview';
export { NoteQuickEditor, type NoteQuickEditorProps } from './components/NoteQuickEditor';
export { NoteAppendBar, type NoteAppendBarProps } from './components/NoteAppendBar';
export { personalNotesApi } from './api';
export { usePersonalNoteEditor, type PersonalNoteSyncStatus } from './hooks/usePersonalNoteEditor';
export {
  emitPersonalNoteChanged,
  subscribePersonalNoteChanges,
  clearPersonalNoteSidebarCache,
  type PersonalNoteChangedEvent,
} from './utils/noteSyncBus';
export {
  classifyNoteDisplayMode,
  computePageContentBounds,
  hasMeaningfulHandwritingPage,
  hasMeaningfulNoteDetail,
  type NoteDisplayMode,
} from './utils/noteContentUtils';
