import type { GradeAppealRecord, GradingBasis, GradingStatus, GradingTier, RubricPointResult, SubScoreResult } from './grading.ts';
import type { Question } from './question.ts';

export type ExamStatus = 'in_progress' | 'submitted' | 'partially_graded' | 'graded';
export type ExamSummaryStatus = 'idle' | 'generating' | 'completed' | 'failed';
export type ExamTimingMode = 'timed' | 'untimed';
export type ExamGradingJobStatus = 'idle' | 'running' | 'recovering' | 'completed' | 'needs_manual_review';
export type ExamPaperKind = 'past_exam' | 'ai_fresh' | 'bank_only' | 'hybrid' | 'user_shared';
export type PaperSourceCategory = 'past_exam' | 'textbook_paper' | 'teacher_paper' | 'practice_set';
export type ExamCompletenessStatus =
  | 'complete'
  | 'partial'
  | 'needs_manual_confirm'
  | 'missing_image'
  | 'missing_answer';

export type PastPaperReviewStatus =
  | 'pending_review'
  | 'ai_prereviewed'
  | 'in_review'
  | 'partially_verified'
  | 'human_verified';

export type PastPaperEdition =
  | 'full_original'
  | 'recall_edition'
  | 'excerpt'
  | 'teacher_selected'
  | 'partial_original';

export type ExpectedCountSource =
  | 'original_paper'
  | 'manual_confirmed'
  | 'ai_detected'
  | 'inferred'
  | 'unknown';

export type PastPaperAnomalyFilter =
  | 'all'
  | 'suspected_missing'
  | 'missing_image'
  | 'missing_answer'
  | 'score_unverified'
  | 'duplicate'
  | 'number_anomaly'
  | 'low_confidence'
  | 'verified';

export type PastPaperFeedbackType =
  | 'missing_question'
  | 'wrong_question'
  | 'wrong_answer'
  | 'missing_image'
  | 'other';

export interface ConfirmedNormalSkip {
  rawNumber: string;
  sectionTitle: string;
  reason: string;
  confirmedBy: string;
  confirmedAt: string;
  status?: 'normal_skip' | 'unconfirmed';
}

export interface PastPaperCompletenessDimension {
  available: number;
  total: number | null;
  percent: number | null;
  reliable: boolean;
  label: string;
}

export type QuestionScoreSource =
  | 'original_paper'
  | 'manual_confirmed'
  | 'estimated_by_type'
  | 'none';

export interface ExamTemplateQuestionEntry {
  questionId: string;
  maxScore: number;
  score?: number;
  scoreSource?: QuestionScoreSource;
  originalScore?: number | null;
  order?: number;
  rawNumber?: string;
  sectionTitle?: string;
  type?: string;
  outOfScope?: boolean;
  matchConfidence?: number | null;
  sourcePage?: number | null;
  bbox?: [number, number, number, number] | null;
  itemReviewStatus?: 'pending' | 'ai_checked' | 'verified' | 'flagged';
  reviewNote?: string;
}

export interface PastPaperAuditReport {
  expectedCount: number | null;
  expectedCountSource: ExpectedCountSource;
  paperEdition: PastPaperEdition;
  restoredCount: number;
  completenessStatus: ExamCompletenessStatus;
  completenessPercent: number | null;
  hasReliableCompleteness: boolean;
  numberingStyle: 'continuous' | 'per_section' | 'nested' | 'non_continuous' | 'mixed';
  missingNumbers: string[];
  suspectedMissingNumbers: string[];
  confirmedNormalSkips: ConfirmedNormalSkip[];
  missingSlotCount: number;
  missingSlotNumbers: string[];
  duplicateQuestionIds: string[];
  missingImageCount: number;
  missingImageNumbers: string[];
  missingAnswerCount: number;
  missingAnswerNumbers: string[];
  outOfScopeCount: number;
  hasScorePerItem: boolean;
  actualTotalScore: number;
  confirmedScoreSum: number;
  estimatedScoreSum: number;
  originalScoreItemCount: number;
  manualConfirmedScoreItemCount: number;
  estimatedScoreItemCount: number;
  noScoreItemCount: number;
  originalTotalScore: number | null;
  originalDurationMinutes: number | null;
  durationSource: 'original_paper' | 'manual_confirmed' | 'unverified';
  totalScoreSource: 'original_paper' | 'manual_confirmed' | 'sum_of_items' | 'estimated' | 'unverified';
  isPartialPaper: boolean;
  questionCompleteness: PastPaperCompletenessDimension;
  answerCompleteness: PastPaperCompletenessDimension;
  imageCompleteness: PastPaperCompletenessDimension;
  scoreCompleteness: PastPaperCompletenessDimension;
  warnings: string[];
}

export interface PastPaperOriginalFileInfo {
  hasOriginalFile: boolean;
  fileType: 'pdf' | 'image' | 'docx' | 'text' | 'none';
  fileName: string;
  sourceType: 'import_file' | 'material_file' | 'none';
  containsAnswers: boolean;
  previewUrl: string | null;
  imageUrls: string[];
  pageCount: number;
}

export interface ExamGradingStageProgress {
  total: number;
  completed: number;
  pending: number;
  failed: number;
  retrying: number;
}

export interface ExamGradingProgress {
  totalItems: number;
  gradedItems: number;
  pendingItems: number;
  remainingItems: number;
  failedItems?: number;
  retryingItems?: number;
  jobStatus: ExamGradingJobStatus;
  retryCount: number;
  maxRetries: number;
  lastError: string;
  startedAt: string | null;
  heartbeatAt: string | null;
  elapsedMs?: number;
  currentStage?: string;
  confirmedScore?: number;
  pendingMaxScore?: number;
  stages?: {
    objective: ExamGradingStageProgress;
    shortAnswer: ExamGradingStageProgress;
    calculation: ExamGradingStageProgress;
    vision: ExamGradingStageProgress;
  };
}

export interface ExamListItem {
  id: string;
  course_id: string;
  title: string;
  mode: string;
  duration_minutes: number;
  total_score: number;
  earned_score: number | null;
  status: ExamStatus;
  pending_grade_count?: number;
  started_at: string;
  submitted_at: string | null;
  question_count: number;
  template_id?: string | null;
  paper_kind?: ExamPaperKind;
  reused_question_count?: number;
  generated_question_count?: number;
  generation_tokens?: number;
  generation_cost?: number | null;
  generation_currency?: string;
}

export interface ExamTemplateItemSummary {
  id: string;
  courseId: string;
  title: string;
  description: string;
  questionCount: number;
  durationMinutes: number;
  totalScore: number;
  difficultyLabel: string;
  scopeCoverage: {
    inScopeCount: number;
    verifiedCount: number;
    kpCount: number;
    sectionSummary: Array<{ type: string; label: string; count: number; scorePerQuestion: number }>;
  };
  sourceMode: string;
  paperKind: ExamPaperKind;
  paperSourceCategory: PaperSourceCategory;
  isPastExam: boolean;
  examYear: string;
  semester: string;
  schoolName: string;
  paperVariant: '' | 'A' | 'B';
  sourceMaterialId: string | null;
  importJobId: string | null;
  verifiedStatus: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'disabled';
  reviewStatus: PastPaperReviewStatus;
  paperEdition: PastPaperEdition;
  expectedCountSource: ExpectedCountSource;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string;
  legacyReviewUnconfirmed: boolean;
  openFeedbackCount?: number;
  creatorUserId: string;
  creatorName: string;
  usageCount: number;
  myAttemptCount: number;
  myBestScore: number | null;
  myLastAttemptAt: string | null;
  audit: PastPaperAuditReport;
  originalFile: PastPaperOriginalFileInfo;
  questionItems: ExamTemplateQuestionEntry[];
  createdAt: string;
  updatedAt: string;
}

export type PastPaperListCardItem = Omit<ExamTemplateItemSummary, 'questionItems'>;

export interface PastPaperListFacets {
  total: number;
  bySourceCategory: Record<'all' | PaperSourceCategory, number>;
  byYear: Array<{ value: string; count: number }>;
  bySemester: Array<{ value: string; count: number }>;
  byVariant: Record<'all' | 'A' | 'B', number>;
  byEdition: Record<'all' | PastPaperEdition, number>;
  byReviewStatus: Record<'all' | PastPaperReviewStatus, number>;
  byCompleteness: Record<'all' | ExamCompletenessStatus, number>;
}

export interface PastPaperPaginatedResponse {
  items: PastPaperListCardItem[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  facets: PastPaperListFacets;
  cacheHitCount: number;
}

export interface PastPaperReviewLogItem {
  id: string;
  templateId: string;
  actorUserId: string;
  actorName: string;
  action: string;
  prevReviewStatus: string;
  nextReviewStatus: string;
  note: string;
  diff: Record<string, unknown>;
  createdAt: string;
}

export interface PastPaperFeedbackItem {
  id: string;
  templateId: string;
  courseId: string;
  questionId: string | null;
  rawNumber: string;
  userId: string;
  reporterName: string;
  feedbackType: PastPaperFeedbackType;
  detail: string;
  status: 'open' | 'resolved' | 'dismissed';
  resolvedBy: string | null;
  resolvedNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface PastPaperWorkbenchSlot {
  slotKey: string;
  kind: 'linked' | 'missing_slot' | 'suspected_gap';
  order: number;
  rawNumber: string;
  sectionTitle: string;
  maxScore: number;
  scoreSource: QuestionScoreSource;
  originalScore: number | null;
  outOfScope: boolean;
  questionId: string | null;
  question: Question | null;
  matchConfidence: number | null;
  sourcePage: number | null;
  bbox: [number, number, number, number] | null;
  itemReviewStatus: 'pending' | 'ai_checked' | 'verified' | 'flagged';
  reviewNote: string;
  anomalies: Exclude<PastPaperAnomalyFilter, 'all'>[];
  anomalyReasons: string[];
  missingReason?: string;
  confirmedSkip?: ConfirmedNormalSkip | null;
  aiRecommendedMatches?: Array<{
    questionId: string;
    stemPreview: string;
    type: string;
    score: number;
    reason: string;
  }>;
}

export interface PastPaperAiReviewFinding {
  id: string;
  kind: 'missing_question' | 'number_mismatch' | 'score_detected' | 'normal_skip' | 'bank_match';
  sectionTitle: string;
  rawNumber: string;
  sourcePage: number | null;
  bbox: [number, number, number, number] | null;
  confidence: number;
  detectedScore: number | null;
  summary: string;
  recommendedQuestionId?: string | null;
  recommendedStemPreview?: string;
  draftQuestion?: {
    type: Question['type'];
    stem: string;
    options: string[];
    answer: string;
    explanation: string;
  } | null;
  applied?: boolean;
}

export interface PastPaperAiReviewJob {
  id: string;
  templateId: string;
  status: 'pending' | 'running' | 'paused' | 'completed' | 'failed';
  totalPages: number;
  processedPages: number;
  estimatedTokens: number;
  estimatedCost: number | null;
  actualTokens: number;
  actualCost: number | null;
  currency: string;
  modelUsed: string;
  detectedExpectedCount: number | null;
  detectedTotalScore: number | null;
  detectedDurationMinutes: number | null;
  findings: PastPaperAiReviewFinding[];
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface PastPaperAiReviewEstimate {
  templateId: string;
  totalPages: number;
  cachedOcrPages: number;
  visionPagesNeeded: number;
  estimatedTokens: number;
  estimatedCost: number | null;
  currency: string;
  modelName: string;
  canRunVision: boolean;
  reason: string;
}

export interface PastPaperReviewWorkbenchPayload {
  template: ExamTemplateItemSummary;
  slots: PastPaperWorkbenchSlot[];
  anomalyCounts: Record<PastPaperAnomalyFilter, number>;
  reviewLogs: PastPaperReviewLogItem[];
  feedbacks: PastPaperFeedbackItem[];
  latestAiJob: PastPaperAiReviewJob | null;
  pageImages: Array<{ pageNumber: number; url: string; width: number | null; height: number | null }>;
}

export interface LegacyReviewStatusMigrationPreview {
  courseId: string;
  affectedCount: number;
  templates: Array<{
    id: string;
    title: string;
    examYear: string;
    currentVerifiedStatus: string;
    currentReviewStatus: PastPaperReviewStatus;
    questionCount: number;
    hasReviewEvidence: boolean;
    proposedVerifiedStatus: 'unverified';
    proposedReviewStatus: 'pending_review';
  }>;
}

export interface HistoricalPaperMatchedQuestionPreview {
  questionId: string;
  rawNumber: string;
  sectionTitle: string;
  type: string;
  stemPreview: string;
  score: number | null;
  scoreSource?: QuestionScoreSource;
  hasAnswer: boolean;
  needsImage: boolean;
  sourceBasis: string;
}

export interface HistoricalPaperCandidate {
  candidateKey: string;
  category:
    | 'existing_template'
    | 'recoverable_from_bank'
    | 'legacy_material_partial'
    | 'file_only_needs_extract'
    | 'import_job_bank_only';
  courseId: string;
  courseName: string;
  title: string;
  examYear: string;
  semester: string;
  schoolName: string;
  paperVariant: '' | 'A' | 'B';
  sourceMaterialId: string | null;
  importJobId: string | null;
  existingTemplateId: string | null;
  matchedQuestionCount: number;
  matchedQuestions: HistoricalPaperMatchedQuestionPreview[];
  hasOriginalFile: boolean;
  originalFileName: string;
  originalFileContainsAnswers: boolean;
  needsManualConfirm: boolean;
  canAutoRestore: boolean;
  legacyCapSuspected: boolean;
  previewAudit?: {
    missingNumbers: string[];
    missingImageCount: number;
    missingAnswerCount: number;
    explicitScoreCount: number;
    estimatedScoreCount: number;
    confirmedScoreSum: number;
    estimatedScoreSum: number;
  };
  reason: string;
}

export type PastPaperSlot =
  | {
      status: 'ok';
      order: number;
      rawNumber: string;
      sectionTitle: string;
      maxScore: number;
      scoreSource: QuestionScoreSource;
      originalScore: number | null;
      outOfScope: boolean;
      question: Question;
    }
  | {
      status: 'missing';
      order: number;
      rawNumber: string;
      sectionTitle: string;
      maxScore: number;
      scoreSource: QuestionScoreSource;
      originalScore: number | null;
      questionId: string;
      missingReason: string;
    };

export interface PastPaperMissingSlotSummary {
  order: number;
  rawNumber: string;
  sectionTitle: string;
  questionId: string;
  reason: string;
}

export interface PastPaperIntegrityCheck {
  readyForFormalExam: boolean;
  hasAnomalies: boolean;
  totalDeclaredCount: number;
  availableCount: number;
  missingSlotCount: number;
  missingSlotNumbers: string[];
  missingGapNumbers: string[];
  missingImageCount: number;
  missingImageNumbers: string[];
  missingAnswerCount: number;
  missingAnswerNumbers: string[];
  estimatedScoreCount: number;
  noScoreCount: number;
  isPartialPaper: boolean;
  warnings: string[];
}

export interface PastPaperViewPayload {
  template: ExamTemplateItemSummary;
  activeInProgressExamId: string | null;
  originalFileBlockedDuringExam: boolean;
  questions: Array<{
    order: number;
    rawNumber: string;
    sectionTitle: string;
    maxScore: number;
    scoreSource: QuestionScoreSource;
    originalScore: number | null;
    outOfScope: boolean;
    question: Question;
  }>;
  slots: PastPaperSlot[];
  missingItems: PastPaperMissingSlotSummary[];
  integrityCheck: PastPaperIntegrityCheck;
}

export interface FixedPaperDrillSession {
  templateId: string;
  title: string;
  examYear?: string;
  paperVariant?: string;
  initialMode: 'normal' | 'skim';
  questionItems: ExamTemplateQuestionEntry[];
}

export interface ExamItemDetail {
  id: string;
  examId: string;
  questionId: string;
  idx: number;
  maxScore: number;
  rawNumber?: string;
  sectionTitle?: string;
  outOfScope?: boolean;
  userAnswer: string;
  isCorrect: boolean | null;
  earnedScore: number | null;
  gradingStatus?: GradingStatus;
  gradingError?: string;
  subScores?: SubScoreResult[];
  userImageData?: string;
  userDiagramCode?: string;
  aiFeedbackMarkdown: string;
  rubricBreakdown: RubricPointResult[];
  knowledgeReviewMarkdown: string;
  gradingTier?: GradingTier | '';
  gradingDurationMs?: number | null;
  gradingBasis?: GradingBasis | null;
  originalEarnedScore?: number | null;
  appealRevisionCount?: number;
  latestAppeal?: GradeAppealRecord | null;
  flagged: boolean;
  masteredMistake: boolean;
  question: Question;
}

export interface ExamDetail {
  id: string;
  courseId: string;
  title: string;
  mode: string;
  durationMinutes: number;
  totalScore: number;
  earnedScore: number | null;
  status: ExamStatus;
  templateId?: string | null;
  isPastExam?: boolean;
  paperKind?: ExamPaperKind;
  examYear?: string;
  semester?: string;
  schoolName?: string;
  paperVariant?: string;
  isPartialPaper?: boolean;
  originalTotalScore?: number | null;
  missingQuestionCount?: number;
  missingQuestionNumbers?: string[];
  originalFileBlockedDuringExam?: boolean;
  hasOriginalFile?: boolean;
  reusedQuestionCount?: number;
  generatedQuestionCount?: number;
  generationTokens?: number;
  generationCost?: number | null;
  generationCurrency?: string;
  timingMode?: ExamTimingMode;
  pausedSeconds?: number;
  pausedAt?: string | null;
  isPaused?: boolean;
  expiresAt?: string | null;
  remainingSeconds?: number | null;
  elapsedSeconds?: number;
  isExpired?: boolean;
  draftVersion?: number;
  draftUpdatedAt?: string;
  pendingGradeCount?: number;
  confirmedScore?: number;
  pendingMaxScore?: number;
  gradingProgress?: ExamGradingProgress;
  summaryStatus?: ExamSummaryStatus;
  summaryError?: string;
  aiSummaryMarkdown: string;
  startedAt: string;
  submittedAt: string | null;
  items: ExamItemDetail[];
}
