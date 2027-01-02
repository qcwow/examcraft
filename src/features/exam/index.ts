export { examApi, type MockPreflightResult, type ExamPublishPreflightResult } from './api';
export {
  createExamDraftStorage,
  examDraftStorage,
  type LocalExamDraft,
  type DraftStorageBackend,
  type ExamSnapshotData,
} from './utils/draftStorage';
export {
  ExamAutoSaveCoordinator,
  mergeExamSnapshotsThreeWay,
  type AutoSaveStatus,
  type ConflictField,
  type ConflictResolutionChoice,
  type ExamDraftConflict,
  type ExamItemValues,
  type LatestServerDraft,
  type SaveProgressPayload,
  type SaveProgressResponse,
  type ThreeWayMergeResult,
} from './utils/autoSaveCoordinator';
export { submitExamSafely, type SafeSubmitOutcome } from './utils/submitRecovery';
export {
  PastPapersTabView,
  getTemplatePaperKindMeta,
  getPaperSourceCategoryMeta,
  getCompletenessMeta,
} from './components/PastPapersTabView';
export { PastPaperReviewWorkbench, REVIEW_STATUS_META, PAPER_EDITION_META } from './components/PastPaperReviewWorkbench';
export {
  usePastPaperListCache,
  invalidatePastPaperListCache,
  clearAllPastPaperListCache,
  type PastPaperQueryState,
} from './hooks/usePastPaperListCache';
export { OriginalPaperViewerModal } from './components/OriginalPaperViewerModal';
export { ExamGradingProgressCard } from './components/ExamGradingProgressCard';
export { GradeAppealModal } from './components/GradeAppealModal';
export { MockExamView } from '../../components/MockExamView';
