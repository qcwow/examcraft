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
  | 'code_fill';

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

export interface Question {
  id: string;
  courseId: string;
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
  verifyNote?: string;
  scopeStatus?: string;
  isAiGenerated?: boolean;
  ownerUserId?: string | null;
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
