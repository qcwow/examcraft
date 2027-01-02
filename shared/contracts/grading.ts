export type GradingStatus = 'not_graded' | 'graded' | 'pending_grade' | 'manual_graded';

export type GradingTier =
  | 'local_objective'
  | 'local_unanswered'
  | 'local_calculation'
  | 'local_multi_blank'
  | 'local_exact_text'
  | 'light_semantic'
  | 'deep_reasoning'
  | 'vision_single_pass'
  | 'vision_two_stage'
  | 'text_plus_vision'
  | 'manual'
  | 'appeal_revised';

export interface GradingBasis {
  tier: GradingTier;
  methodLabel: string;
  rationale: string;
  usedAi: boolean;
  usedVision: boolean;
  provider?: string;
  model?: string;
  parsedStudentAnswer?: string;
  parsedExpectedAnswer?: string;
  canGenerateDetail?: boolean;
  textHandwritingConflict?: boolean;
}

export type GradeAppealType = 'verify_reference_answer' | 'review_my_score';

export type GradeAppealVerdict =
  | 'consistent'
  | 'discrepancy_found'
  | 'score_up'
  | 'score_down'
  | 'inconclusive';

export interface GradeAppealRecord {
  id: string;
  userId: string;
  courseId: string;
  questionId: string;
  examId: string | null;
  examItemId: string | null;
  appealType: GradeAppealType;
  status: 'completed' | 'failed';
  originalScore: number | null;
  maxScore: number;
  suggestedScore: number | null;
  originalAnswer: string;
  independentAnswer: string;
  verdict: GradeAppealVerdict;
  discrepancyReason: string;
  rubricBreakdown: RubricPointResult[];
  derivationMarkdown: string;
  verifierProvider: string;
  verifierModel: string;
  appliedRevision: boolean;
  appliedAt: string | null;
  publicFeedbackId: string | null;
  durationMs: number;
  cached?: boolean;
  createdAt: string;
  updatedAt: string;
}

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
  gradingTier?: GradingTier;
  gradingDurationMs?: number;
  gradingBasis?: GradingBasis;
  canGenerateDetail?: boolean;
}
