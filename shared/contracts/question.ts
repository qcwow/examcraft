export type QuestionType =
  | 'single_choice'
  | 'multiple_choice'
  | 'true_false'
  | 'fill_blank'
  | 'short_answer'
  | 'analysis'
  | 'calculation'
  | 'programming'
  | 'modeling'
  | 'material_analysis'
  | 'code_reading'
  | 'code_fill'
  | 'proof';

export type QuestionDifficulty = 'easy' | 'medium' | 'hard';

export type VerifiedStatus = 'unverified' | 'human_verified' | 'ai_consistent' | 'ai_conflict';

export interface SubQuestionDef {
  id: string;
  prompt: string;
  score: number;
  answer: string;
  rubric: string[];
  keywords?: string[];
}

export interface LinkedKnowledgePoint {
  kpId: string;
  kpName: string;
  confidence: number;
  status: string;
}

export type QuestionVisibility = 'public' | 'private' | 'pending_review';
export type QuestionShareStatus = 'none' | 'pending_review' | 'approved' | 'rejected';
export type QuestionQualityStatus =
  | 'unverified'
  | 'ai_reviewed'
  | 'human_verified'
  | 'disputed'
  | 'corrected'
  | 'disabled';
export type QuestionSharePolicy = 'course_shared' | 'private';

export type QuestionMediaRole = 'stem' | 'option' | 'sub_question' | 'explanation' | 'reference_answer';
export type ImageReviewStatus =
  | 'none'
  | 'needs_image'
  | 'wrong_image'
  | 'cropped_incomplete'
  | 'recovered'
  | 'verified'
  | 'text_complete';

export type QuestionFeedbackIssueType =
  | 'wrong_answer'
  | 'typo'
  | 'out_of_scope'
  | 'duplicate'
  | 'unclear'
  | 'missing_image'
  | 'wrong_image'
  | 'cropped_image'
  | 'answer_leaked_in_image'
  | 'blurry_image'
  | 'other';

export interface QuestionMediaItem {
  id: string;
  questionId: string;
  courseId: string;
  role: QuestionMediaRole;
  optionKey?: string;
  subQuestionId?: string;
  sortOrder: number;
  caption: string;
  altText: string;
  url: string;
  mimeType: string;
  fileSize: number;
  width: number | null;
  height: number | null;
  sourceMaterialId?: string | null;
  sourcePage?: number | null;
  sourceQuestionNo?: string;
  bbox?: [number, number, number, number] | null;
  extractionMethod: string;
  visibility: 'public' | 'private';
  createdAt?: string;
}

export interface MaterialMediaItem {
  id: string;
  materialId: string;
  courseId: string;
  pageNumber: number | null;
  sortOrder: number;
  originalRef: string;
  caption: string;
  contextText: string;
  url: string;
  mimeType: string;
  fileSize: number;
  width: number | null;
  height: number | null;
  extractionMethod: string;
  createdAt?: string;
}

export interface QuestionFeedbackItem {
  id: string;
  questionId: string;
  courseId: string;
  courseName?: string;
  questionStem?: string;
  questionAnswer?: string;
  questionType?: string;
  qualityStatus?: QuestionQualityStatus;
  userId: string;
  reporterName?: string;
  issueType: string;
  description: string;
  suggestedAnswer: string;
  status: 'open' | 'resolved' | 'dismissed';
  adminNote: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface Question {
  id: string;
  courseId: string;
  courseName?: string;
  chapterId: string | null;
  source: string;
  type: QuestionType;
  difficulty: QuestionDifficulty;
  stem: string;
  options: string[];
  answer?: string;
  rubric?: string[];
  explanation?: string;
  knowledgePoints: string[];
  linkedKps?: LinkedKnowledgePoint[];
  tags?: string[];
  verifiedStatus?: VerifiedStatus;
  qualityStatus?: QuestionQualityStatus;
  verifyNote?: string;
  scopeStatus?: string;
  isAiGenerated?: boolean;
  isSharedCandidate?: boolean;
  generationScope?: 'course_shared' | 'private_custom';
  feedbackCount?: number;
  ownerUserId?: string | null;
  creatorUserId?: string | null;
  creatorName?: string;
  visibility?: QuestionVisibility;
  generationModel?: string;
  originExamId?: string | null;
  originExamTitle?: string;
  originQuestionId?: string | null;
  shareStatus?: QuestionShareStatus;
  shareSubmittedAt?: string | null;
  shareReviewNote?: string;
  usageCount?: number;
  isBookmarked?: boolean;
  sourceBasis?: string;
  commonMistake?: string;
  subQuestions?: SubQuestionDef[];
  referenceDiagramCode?: string;
  codeVerificationStatus?: string;
  specialtyTag?: string;
  conciseAnswer?: string;
  keywords?: string[];
  memoryTip?: string;
  textbookRef?: string;
  media?: QuestionMediaItem[];
  needsImage?: boolean;
  missingImageReason?: string;
  imageReviewStatus?: ImageReviewStatus;
  sourceMaterialId?: string | null;
  sourcePage?: number | null;
  sourceQuestionNo?: string;
  createdAt?: string;
}

export type DrillScopeFilter = 'all' | 'unanswered' | 'wrong';

export interface DrillFilterState {
  type: QuestionType | 'all';
  chapterId: string;
  kpId: string;
  source: string;
  difficulty: QuestionDifficulty | 'all';
  keyword: string;
  includeOutOfScope: boolean;
  scopeFilter: DrillScopeFilter;
  instantJudge: boolean;
  autoNextOnCorrect: boolean;
}

export interface DrillDraftItem {
  questionId: string;
  userAnswer: string;
  userImageData: string;
  userDiagramCode: string;
  updatedAt: string;
}

export interface DrillRecoveredSubmission {
  questionId: string;
  examId: string;
  examItemId: string;
  userAnswer: string;
  userImageData: string;
  userDiagramCode: string;
  gradingStatus: 'graded' | 'pending_grade' | 'manual_graded';
  gradingError: string;
  isCorrect: boolean | null;
  earnedScore: number | null;
  maxScore: number;
  aiFeedbackMarkdown: string;
  rubricBreakdown: Array<{ point: string; earned: number; max: number; comment: string }>;
  subScores?: Array<{ subId: string; prompt: string; earned: number; max: number; comment: string }>;
  knowledgeReviewMarkdown: string;
  standardAnswer: string;
  explanation: string;
  knowledgePoints: string[];
  attemptedAt: string;
}

export interface DrillRoundSummary {
  id: string;
  roundNo: number;
  status: 'active' | 'archived';
  startedAt: string;
  updatedAt: string;
  answeredCount: number;
  correctCount: number;
  wrongCount: number;
  pendingCount: number;
  filterSummary: string;
}

export interface DrillSessionStateResponse {
  sessionId: string;
  userId: string;
  courseId: string;
  roundNo: number;
  version: number;
  startedAt: string;
  updatedAt: string;
  filters: DrillFilterState;
  questionIds: string[];
  currentQuestionId: string | null;
  navPage: number;
  drafts: Record<string, DrillDraftItem>;
  submissions: Record<string, DrillRecoveredSubmission>;
  recoveredHistoryCount: number;
  pastRounds: DrillRoundSummary[];
}

export interface DrillHistoryAttemptItem {
  examId: string;
  examItemId: string;
  questionId: string;
  questionType: QuestionType | string;
  stemPreview: string;
  userAnswer: string;
  standardAnswer: string;
  isCorrect: boolean | null;
  earnedScore: number | null;
  maxScore: number;
  gradingStatus: 'graded' | 'pending_grade' | 'manual_graded';
  attemptedAt: string;
}

export interface DrillHistoryResponse {
  rounds: DrillRoundSummary[];
  recentAttempts: DrillHistoryAttemptItem[];
  totalHistoricalAnswered: number;
  totalHistoricalCorrect: number;
  totalHistoricalWrong: number;
}

export type DrillMode = 'normal' | 'skim';
export type SkimFilterMode = 'all' | 'unviewed' | 'hinted' | 'revealed' | 'important' | 'weak';
export type SkimHintLevel = 1 | 2;

export interface SkimQuestionRecord {
  questionId: string;
  viewed: boolean;
  maxHintLevel: 0 | 1 | 2;
  answerRevealed: boolean;
  hasIdea: boolean;
  isImportant: boolean;
  viewCount: number;
  lastViewedAt: string;
  thinkingSeconds: number;
}

export interface SkimRoundSummary {
  id: string;
  roundNo: number;
  status: 'active' | 'archived';
  startedAt: string;
  updatedAt: string;
  viewedCount: number;
  hasIdeaCount: number;
  hintedCount: number;
  revealedCount: number;
  importantCount: number;
  totalThinkingSeconds: number;
}

export interface SkimStateResponse {
  roundId: string;
  roundNo: number;
  userId: string;
  courseId: string;
  currentQuestionId: string | null;
  filterMode: SkimFilterMode;
  startedAt: string;
  updatedAt: string;
  records: Record<string, SkimQuestionRecord>;
  pastRounds: SkimRoundSummary[];
}

export interface SkimHintPayload {
  questionId: string;
  level: SkimHintLevel;
  courseProfile: string;
  source: 'local' | 'cache' | 'ai';
  cacheHit: boolean;
  knowledgePoints: string[];
  chapterTitle: string;
  coreConcepts: string[];
  formulaNames: string[];
  direction: string;
  keyFormulas: string[];
  breakthrough: string;
  recommendedMethod: string;
  firstStep: string;
  easyToMiss: string[];
  commonPitfalls: string[];
  courseSpecificTip: string;
  model?: string;
  generatedAt: string;
}
