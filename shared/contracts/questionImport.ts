import type {
  QuestionDifficulty,
  QuestionMediaDisplayPosition,
  QuestionMediaRole,
  QuestionType,
  StructuredTableSpec,
} from './question.ts';

export type ImportEntryMode = 'file' | 'image' | 'text' | 'manual' | 'material';

export type ImportSourceType =
  | 'past_exam'
  | 'mock_paper'
  | 'homework'
  | 'textbook_exercise'
  | 'teacher_handout'
  | 'student_notes'
  | 'other';

export type ImportJobStatus =
  | 'draft'
  | 'queued'
  | 'parsing'
  | 'pausing'
  | 'paused'
  | 'review_ready'
  | 'submitted'
  | 'approved'
  | 'partially_published'
  | 'published'
  | 'rejected'
  | 'failed'
  | 'cancelled';

export type ImportItemStatus =
  | 'draft'
  | 'parsing'
  | 'pending_contributor'
  | 'pending_admin'
  | 'needs_revision'
  | 'disputed'
  | 'approved'
  | 'published'
  | 'rejected'
  | 'disabled';

export type ImportAnswerSource =
  | 'original_paper'
  | 'teacher_provided'
  | 'manual_entry'
  | 'ai_completed'
  | 'ai_verified'
  | 'human_verified'
  | 'missing';

export type ImportDuplicateKind =
  | 'none'
  | 'exact_duplicate'
  | 'layout_variant'
  | 'option_order_variant'
  | 'numeric_variant'
  | 'answer_conflict'
  | 'similar'
  | 'variant';

export type ImportPublishMode = 'bank_only' | 'paper_only' | 'bank_and_paper';

export interface ImportRecommendedKp {
  kpId: string;
  kpName: string;
  chapterTitle: string;
  confidence: number;
  role: 'core' | 'auxiliary';
  reason: string;
  confirmed: boolean;
}

export interface ImportMediaRef {
  id: string;
  url: string;
  role: QuestionMediaRole;
  optionKey?: string;
  subQuestionId?: string;
  sortOrder?: number;
  displayPosition?: QuestionMediaDisplayPosition;
  caption: string;
  pageNumber?: number | null;
  sourceFile?: string;
  bbox?: ImportNormalizedBbox | null;
  materialMediaId?: string | null;
  sourceKind?: 'original' | 'ai_redrawn';
}

export type ImportNormalizedBbox = [number, number, number, number];

export interface ImportVisualRegionRef {
  role: QuestionMediaRole;
  caption?: string;
  pageNumber?: number | null;
  bbox: ImportNormalizedBbox;
  optionKey?: string;
  subQuestionId?: string;
  isTable?: boolean;
}

export interface ImportExtractionMeta {
  engine?: string;
  providerId?: string;
  model?: string;
  thinkingMode?: 'off' | 'low' | 'medium' | 'high';
  durationMs?: number;
  confidence?: number;
  typeConfidence?: number;
  typeUncertain?: boolean;
  /** Question region in source image/page, normalized [x, y, width, height] in 0..1000 */
  sourceBbox?: ImportNormalizedBbox | null;
  /** Necessary figure/diagram region in source image/page, normalized [x, y, width, height] in 0..1000 */
  figureBbox?: ImportNormalizedBbox | null;
  /** Multiple figure/table/option/material/answer regions (including cross-page regions) */
  visualRegions?: ImportVisualRegionRef[];
  figureHasUnremovableAnnotations?: boolean;
  /** True when the question contains a complex/merged-cell table */
  hasComplexTable?: boolean;
  /** True when OCR/PDF text extraction flattened a table into continuous text */
  tableFlattenedSuspected?: boolean;
  /** True when an answer/solution image appears mixed into question stem media */
  answerImageLeakSuspected?: boolean;
  layoutAnalysisReason?: string;
  qualityFlags?: string[];
  /** Candidate answer clue detected from teacher ticks/circles/underlines (NEVER blindly trusted as official answer) */
  candidateAnswerEvidence?: string;
  /** Cleaned teacher notes / slide annotations removed from clean stem/options */
  removedAnnotations?: string[];
  cleaningNotes?: string;
  stage2Reviewed?: boolean;
  stage2Reason?: string;
  fallbackReason?: string;
  suspectedRecognitionError?: boolean;
  /** Original AI-predicted type preserved for audit even after human correction */
  originalAiType?: QuestionType;
  /** All source pages covered by a cross-page merged question (e.g. [1, 2]) */
  sourcePages?: number[];
  /** True when the question spans across a page break and was merged */
  crossPageMerged?: boolean;
  /** True when stem/options contain another question number, section header, or second option sequence */
  suspectedQuestionMerge?: boolean;
  /** Deterministic auto-repair audit notes (preserving raw original extraction) */
  autoRepairNotes?: string[];
  rawOriginalStem?: string;
  rawOriginalOptions?: string[];
  /** Explicit human confirmation audit (never auto-stamped by plain autosave) */
  humanConfirmedType?: boolean;
  humanConfirmedRecognition?: boolean;
  humanConfirmedAt?: string;
  humanConfirmedByUserId?: string;
}

export interface ImportPaperAnomaly {
  kind: 'missing_number' | 'duplicate_number' | 'option_anomaly' | 'missing_image' | 'cross_page' | 'suspected_merge' | 'truncated_ai';
  sectionTitle: string;
  rawNumber?: string;
  itemId?: string;
  pageNo?: number | null;
  bbox?: ImportNormalizedBbox | null;
  message: string;
}

export interface ImportSectionOverview {
  sectionTitle: string;
  expectedCount: number;
  extractedCount: number;
  completeCount: number;
  missingNumbers: string[];
  duplicateNumbers: string[];
  optionAnomalyCount: number;
  missingImageCount: number;
  crossPageCount: number;
  suspectedMergeCount: number;
}

export interface ImportPaperOverview {
  totalExpected: number;
  totalExtracted: number;
  sections: ImportSectionOverview[];
  anomalies: ImportPaperAnomaly[];
}

export interface ImportRecognitionSummary {
  engine: 'gemini_vision' | 'openai_vision' | 'ocr_fallback' | 'local_deterministic' | 'local_structured' | 'manual';
  providerId?: string;
  model?: string;
  thinkingMode?: 'off' | 'low' | 'medium' | 'high';
  durationMs?: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  estimatedCost?: number | null;
  currency?: string;
  fallbackReason?: string;
  visionPagesCount?: number;
  stage2RefinedCount?: number;
}
export interface ImportDualVerifyInfo {
  status: 'not_run' | 'consistent' | 'conflict' | 'error';
  primaryModel?: string;
  primaryAnswer?: string;
  verifyProvider?: string;
  verifyModel?: string;
  verifyAnswer?: string;
  verifyReasoning?: string;
  conflictSummary?: string;
  checkedAt?: string;
}

export interface ImportDuplicateInfo {
  kind: ImportDuplicateKind;
  matchedQuestionId?: string | null;
  matchedDraftItemId?: string | null;
  matchedStemPreview?: string;
  matchedAnswer?: string;
  similarityScore: number;
  reason: string;
  actionOnPublish?: 'reuse_existing' | 'create_new' | 'skip';
  decisionConfirmed?: boolean;
  optionOrderMapped?: boolean;
}

export interface ImportSubQuestionItem {
  label: string;
  prompt: string;
  score?: number;
  answer?: string;
  explanation?: string;
  rubric?: string[];
}

export interface ImportExcelColumnMapping {
  type?: string;
  stem?: string;
  optionA?: string;
  optionB?: string;
  optionC?: string;
  optionD?: string;
  optionsCombined?: string;
  answer?: string;
  explanation?: string;
  knowledgePoint?: string;
  difficulty?: string;
  score?: string;
  rawNumber?: string;
}

export interface QuestionImportFileItem {
  id: string;
  jobId: string;
  role: 'paper' | 'answer' | 'image' | 'material';
  originalName: string;
  fileExt: string;
  mimeType: string;
  fileSize: number;
  fileHash: string;
  pageCount: number;
  sortOrder: number;
  parseStatus: 'pending' | 'parsed' | 'needs_vision' | 'failed';
  parseEngine: string;
  previewUrl?: string;
  pagesPreview: Array<{
    pageNo: number;
    charCount: number;
    mode: 'text' | 'ocr' | 'vision' | 'hybrid';
    imageUrl?: string;
    textSnippet: string;
  }>;
  mediaIds: string[];
  errorMessage: string;
  createdAt: string;
}

export interface QuestionImportDraftItem {
  id: string;
  jobId: string;
  courseId: string;
  contributorUserId: string;
  status: ImportItemStatus;
  sectionTitle: string;
  rawNumber: string;
  sortOrder: number;
  type: QuestionType;
  paperSectionLabel?: string;
  customTypeLabel?: string;
  stem: string;
  options: string[];
  answer: string;
  answerSource: ImportAnswerSource;
  originalAnswer: string;
  explanation: string;
  scoringRubric: string[];
  subQuestions: ImportSubQuestionItem[];
  structuredTables?: StructuredTableSpec[];
  sharedMaterial: string;
  difficulty: QuestionDifficulty;
  chapterId: string | null;
  recommendedKps: ImportRecommendedKp[];
  suggestedNewKps: string[];
  mediaItems: ImportMediaRef[];
  answerMediaItems: ImportMediaRef[];
  sourceFileId: string | null;
  sourcePage: number | null;
  examYear: string;
  paperName: string;
  paperScore: number | null;
  needsImage: boolean;
  imageIssueNote: string;
  aiModel: string;
  aiVerify: ImportDualVerifyInfo;
  extractionMeta?: ImportExtractionMeta;
  duplicate: ImportDuplicateInfo;
  issues: string[];
  reviewNote: string;
  reviewerUserId: string | null;
  publishedQuestionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ImportBatchStats {
  totalExtracted: number;
  pendingConfirm: number;
  missingAnswer: number;
  missingImage: number;
  suspectedDuplicate: number;
  unlinkedKp: number;
  disputedCount: number;
  approvedCount: number;
  publishedCount: number;
  skippedDeferredCount?: number;
  blockedCount?: number;
  needsConfirmCount?: number;
  suspectedErrorCount?: number;
  completedCount?: number;
  rejectedCount: number;
  missingNumbers: string[];
  paperOverview?: ImportPaperOverview;
}

export interface ImportJobProgress {
  phase:
    | 'idle'
    | 'parsing_files'
    | 'indexing'
    | 'extracting'
    | 'cropping_media'
    | 'validating'
    | 'repairing'
    | 'enriching'
    | 'deduping'
    | 'done'
    | 'paused'
    | 'failed';
  phaseLabel?: string;
  totalChunks: number;
  completedChunks: number;
  currentPage: number;
  totalPages: number;
  extractedCount: number;
  failedChunks: number[];
  logs: string[];
  recognition?: ImportRecognitionSummary;
}

export interface ImportCostEstimate {
  estimatedPages: number;
  estimatedQuestions: number;
  localFreePages: number;
  aiRequiredPages: number;
  estimatedTokens: number;
  estimatedCostCny: number;
  currency: string;
  warnings: string[];
}

export interface QuestionImportJob {
  id: string;
  courseId: string;
  courseName?: string;
  courseSchool?: string;
  contributorUserId: string;
  contributorName?: string;
  entryMode: ImportEntryMode;
  sourceType: ImportSourceType;
  examYear: string;
  semester: string;
  paperName: string;
  paperVariant: '' | 'A' | 'B';
  hasAnswer: boolean;
  hasSeparateAnswerFile: boolean;
  aiCompleteExplanation: boolean;
  enableDualVerify: boolean;
  pageRange: string;
  publishMode: ImportPublishMode;
  status: ImportJobStatus;
  progress: ImportJobProgress;
  stats: ImportBatchStats;
  costEstimate: ImportCostEstimate | null;
  errorMessage: string;
  reviewerUserId: string | null;
  reviewNote: string;
  publishedTemplateId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface QuestionImportJobDetail {
  job: QuestionImportJob;
  files: QuestionImportFileItem[];
  items: QuestionImportDraftItem[];
  availableMedia: Array<{
    id: string;
    url: string;
    caption: string;
    pageNumber: number | null;
  }>;
  courseKps: Array<{
    id: string;
    name: string;
    chapterId: string | null;
    chapterTitle: string;
  }>;
  courseChapters: Array<{
    id: string;
    title: string;
  }>;
}

export interface QuestionImportConfig {
  dailyImportsPerStudent: number;
  maxFileSizeMb: number;
  maxPagesPerJob: number;
  maxQuestionsPerJob: number;
  enableDualVerifyByDefault: boolean;
  textExtractProvider: string;
  textExtractModel: string;
  visionProvider: string;
  visionModel: string;
  answerCompleteProvider: string;
  answerCompleteModel: string;
  crossVerifyProvider: string;
  crossVerifyModel: string;
}

export interface ImportContributionSummary {
  totalJobs: number;
  totalSubmittedItems: number;
  publishedItems: number;
  pendingAdminItems: number;
  needsRevisionItems: number;
  rejectedItems: number;
  jobs: QuestionImportJob[];
}
