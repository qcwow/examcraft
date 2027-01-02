import type { ImageReviewStatus, QuestionMediaItem, StructuredTableSpec } from '../../../shared/contracts/index.ts';
import type { GradeOutcome, SubQuestionDef } from '../../services/grading.ts';

export type { GradeOutcome, SubQuestionDef };

export interface SerializedQuestion {
  id: string;
  courseId: string;
  courseName?: string;
  chapterId: string | null;
  source: string;
  type: string;
  difficulty: string;
  stem: string;
  options: string[];
  answer: string;
  rubric: string[];
  explanation: string;
  knowledgePoints: string[];
  linkedKps: Array<{ kpId: string; kpName: string; confidence: number; status: string }>;
  tags: string[];
  verifiedStatus: 'unverified' | 'human_verified' | 'ai_consistent' | 'ai_conflict';
  qualityStatus: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'corrected' | 'disabled';
  verifyNote: string;
  scopeStatus: string;
  isAiGenerated: boolean;
  isSharedCandidate: boolean;
  generationScope: 'course_shared' | 'private_custom';
  feedbackCount: number;
  ownerUserId: string | null;
  creatorUserId: string | null;
  creatorName?: string;
  visibility: 'public' | 'private' | 'pending_review';
  generationModel: string;
  originExamId: string | null;
  originExamTitle?: string;
  originQuestionId: string | null;
  shareStatus: 'none' | 'pending_review' | 'approved' | 'rejected';
  shareSubmittedAt: string | null;
  shareReviewNote: string;
  usageCount: number;
  isBookmarked?: boolean;
  sourceBasis: string;
  commonMistake: string;
  subQuestions: SubQuestionDef[];
  referenceDiagramCode: string;
  codeVerificationStatus: string;
  specialtyTag: string;
  conciseAnswer: string;
  keywords: string[];
  memoryTip: string;
  textbookRef: string;
  media?: QuestionMediaItem[];
  structuredTables?: StructuredTableSpec[];
  paperSectionLabel?: string;
  needsImage?: boolean;
  missingImageReason?: string;
  imageReviewStatus?: ImageReviewStatus;
  sourceMaterialId?: string | null;
  sourcePage?: number | null;
  sourceQuestionNo?: string;
  createdAt: string;
}

export interface QuestionListFilter {
  courseId: string;
  userId: string;
  type?: string;
  chapterId?: string;
  difficulty?: string;
  kpId?: string;
  specialtyTag?: string;
  includeOutOfScope?: boolean;
  includeUnverified?: boolean;
}

export type QuestionBankCategory =
  | 'all'
  | 'course_public'
  | 'my_ai'
  | 'my_mock_ai'
  | 'my_variants'
  | 'past_exam'
  | 'my_bookmarks'
  | 'pending_verify'
  | 'my_contributions';

export interface QuestionBankFilter {
  category?: QuestionBankCategory;
  courseId?: string;
  chapterId?: string;
  kpId?: string;
  source?: string;
  model?: string;
  difficulty?: string;
  verifiedStatus?: string;
  qualityStatus?: string;
  dateFrom?: string;
  dateTo?: string;
  keyword?: string;
  limit?: number;
}

export interface GenerateQuestionsInput {
  courseId: string;
  type?: string;
  count?: number;
  difficulty?: string;
  chapterIds?: string[];
  focusKeyPointsOnly?: boolean;
  customTopic?: string;
  specialtyTag?: string;
  visibilityTarget?: 'private' | 'public' | 'pending_review';
  sharePolicy?: 'course_shared' | 'private';
  customBasis?: 'general' | 'weakness' | 'private_material' | 'mistake';
  signal?: AbortSignal;
}

export interface GradeDrillInput {
  questionId: string;
  userAnswer?: string;
  maxScore?: number;
  userImageData?: string;
  userDiagramCode?: string;
  subAnswers?: Record<string, string>;
  sourceMode?: string;
  examItemId?: string;
}
