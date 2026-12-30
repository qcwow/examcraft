export type GradingStatus = 'not_graded' | 'graded' | 'pending_grade' | 'manual_graded';

export type GradingFailureCategory =
  | 'none'
  | 'empty_answer'
  | 'ai_not_configured'
  | 'invalid_ai_payload'
  | 'photo_unreadable'
  | 'vision_unsupported'
  | 'network_or_api_error'
  | 'sub_question_mismatch';

export interface RubricPointResult {
  point: string;
  earned: number;
  max: number;
  comment: string;
}

export interface SubScoreResult {
  subId: string;
  prompt: string;
  earned: number;
  max: number;
  comment: string;
}

export interface GradeResult {
  gradingStatus?: 'graded' | 'pending_grade' | 'manual_graded';
  failureCategory?: string;
  gradingError?: string;
  visionUnsupported?: boolean;
  examId?: string;
  examItemId?: string;
  maxScore?: number;
  isCorrect: boolean | null;
  earnedScore: number | null;
  aiFeedbackMarkdown: string;
  rubricBreakdown: RubricPointResult[];
  subScores?: SubScoreResult[];
  knowledgeReviewMarkdown: string;
  standardAnswer: string;
  explanation: string;
  knowledgePoints: string[];
  attemptedAt?: string;
}
