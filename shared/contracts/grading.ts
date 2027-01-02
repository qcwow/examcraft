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

export type HandwritingLegibility = 'clear' | 'partial' | 'illegible' | 'blank' | 'unknown';

export type DeductionErrorType =
  | 'calculation_error'
  | 'conceptual_error'
  | 'missing_point'
  | 'recognition_uncertain'
  | 'other';

export interface DeductionReasonItem {
  point: string;
  errorType: DeductionErrorType;
  deducted: number;
  reason: string;
}

export interface HandwritingGradingTraceSummary {
  traceId: string;
  provider: string;
  model: string;
  stage1Model?: string;
  stage2Model?: string;
  thinkingMode: string;
  imageCount: number;
  imageResolutions: Array<{ width: number; height: number; mimeType: string; bytes: number }>;
  promptTokens: number | null;
  completionTokens: number | null;
  imageTokens: number | null;
  thinkingTokens: number | null;
  totalTokens: number | null;
  durationMs: number;
  estimatedCost: number | null;
  currency: string;
  recognitionStatus: string;
  gradingStatus: string;
  legibility: HandwritingLegibility;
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
  recognizedAnswerMarkdown?: string;
  recognitionLegibility?: HandwritingLegibility;
  recognitionWarnings?: string[];
  deductionReasons?: DeductionReasonItem[];
  gradingTraceId?: string;
  gradingMeta?: HandwritingGradingTraceSummary;
}
