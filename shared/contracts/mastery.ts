import type { RubricPointResult } from './grading.ts';
import type { Question } from './question.ts';

export type MasteryStatus =
  | 'unlearned'
  | 'learned_unpracticed'
  | 'initial_understanding'
  | 'weak_focus'
  | 'basic_mastery'
  | 'proficient'
  | 'needs_review';

export type ErrorCategory =
  | 'unclassified'
  | 'concept_unclear'
  | 'formula_forgotten'
  | 'calculation_error'
  | 'misread_question'
  | 'code_misunderstanding'
  | 'knowledge_gap'
  | 'careless'
  | 'no_idea';

export interface KnowledgePoint {
  id: string;
  course_id: string;
  chapter_id: string | null;
  chapter_title?: string;
  name: string;
  importance: 'high' | 'medium' | 'low';
  category: string;
  summary: string;
  formulas: string;
  mastery_level: number;
  mastery_status?: MasteryStatus;
  coverage_rate?: number;
  accuracy_rate?: number;
  practiced_count: number;
  wrong_count: number;
}

export interface MistakeHistoryEntry {
  at: string;
  isCorrect: boolean;
  scoreRatio: number;
  examItemId?: string;
}

export interface MistakeItem {
  examItemId: string;
  examId: string;
  questionId: string;
  examTitle: string;
  submittedAt: string;
  maxScore: number;
  earnedScore: number;
  userAnswer: string;
  aiFeedbackMarkdown: string;
  rubricBreakdown: RubricPointResult[];
  knowledgeReviewMarkdown: string;
  mastered: boolean;
  chapterId: string | null;
  chapterTitle: string;
  question: Question;
}

export interface EnhancedMistakeRecord {
  id: string;
  courseId: string;
  questionId: string;
  firstWrongAt: string;
  lastWrongAt: string;
  lastAttemptAt: string;
  wrongCount: number;
  retestPassCount: number;
  consecutiveCorrect: number;
  errorCategory: ErrorCategory;
  errorReason: string;
  textbookRef: string;
  nextRetestAt: string | null;
  status: 'active' | 'reviewing' | 'graduated';
  history: MistakeHistoryEntry[];
  lastUserAnswer: string;
  lastEarnedScore: number | null;
  lastMaxScore: number | null;
  aiFeedbackMarkdown: string;
  knowledgeReviewMarkdown: string;
  chapterTitle: string;
  question: Question;
}

export type KpRelationType =
  | 'prerequisite'
  | 'followup'
  | 'related'
  | 'confusable'
  | 'cross_chapter';

export type KpRelationReviewStatus = 'confirmed' | 'pending' | 'rejected';

export type KpLightingStage =
  | 'unlearned'
  | 'read'
  | 'skimmed'
  | 'practiced'
  | 'basic_mastery'
  | 'proficient';

export type KpGraphMode = 'all' | 'must_exam' | 'weak' | 'path';

export type KpGraphVisualView = 'network' | 'overlay' | 'density' | 'timeline';

export type KpGraphHeatMode = 'knowledge' | 'exam_focus' | 'weakness' | 'mastery';

export type KpTimelineRange = 'today' | '3d' | '7d' | '30d' | 'all';

export interface KpTimelineMilestone {
  date: string;
  timestamp: string;
  stage: KpLightingStage;
  masteryLevel: number;
  eventType: string;
}

export interface KpGraphCommunity {
  communityId: string;
  index: number;
  label: string;
  customLabel: string | null;
  isAutoLabel: boolean;
  colorIndex: number;
  memberKpIds: string[];
  totalKps: number;
  litKps: number;
  practicedKps: number;
  masteredKps: number;
  mustExamCount: number;
  weakCount: number;
  avgMastery: number;
  topKeywords: string[];
}

export type KpGraphFilter =
  | 'all'
  | 'must_exam'
  | 'high_freq'
  | 'unlit'
  | 'skimmed_unpracticed'
  | 'unmastered'
  | 'needs_review'
  | 'has_mistakes'
  | 'no_questions';

export type KpLearningEventType =
  | 'guide_read'
  | 'skim_view'
  | 'skim_hint'
  | 'drill_attempt'
  | 'mistake_retest'
  | 'mock_graded'
  | 'memorize_review';

export interface KpGraphChapterCluster {
  clusterId: string;
  chapterIds: string[];
  primaryChapterId: string | null;
  title: string;
  chapterOrder: number;
  scopeStatus: string;
  totalKps: number;
  litKps: number;
  practicedKps: number;
  masteredKps: number;
  avgMastery: number;
  isFullyCovered: boolean;
}

export interface KpGraphNode {
  id: string;
  courseId: string;
  clusterId: string;
  chapterId: string | null;
  chapterTitle: string;
  kpCode: string;
  name: string;
  aliases: string[];
  importance: 'high' | 'medium' | 'low';
  scopeStatus: string;
  scopeSource: string;
  allowedTypes: string[];
  category: string;
  summary: string;
  formulas: string;
  textbookRef: string;
  linkedQuestionCount: number;
  pastExamCount: number;
  activeMistakeCount: number;
  skimmedCount: number;
  readCount: number;
  memorizeCount: number;
  lastPracticedAt: string;
  lastTouchedAt: string;
  nextReviewAt: string;
  lightingStage: KpLightingStage;
  isLit: boolean;
  isNewlyLit: boolean;
  needsReview: boolean;
  isWeak: boolean;
  isMustExam: boolean;
  isHighFreq: boolean;
  isOutOfScope: boolean;
  masteryLevel: number;
  masteryStatus: MasteryStatus;
  coverageRate: number;
  accuracyRate: number;
  distinctQuestionsPracticed: number;
  rawAttempts: number;
  wrongCount: number;
  masteryExplanation: string;
  suggestedAction: string;
  importanceWeight?: number;
  weightedDegree?: number;
  isBridgeNode?: boolean;
  timelineEvents?: KpTimelineMilestone[];
}

export interface KpGraphEdge {
  id: string;
  courseId: string;
  sourceKpId: string;
  targetKpId: string;
  relationType: KpRelationType;
  strength: number;
  sourceBasis: string;
  confidence: number;
  reviewStatus: KpRelationReviewStatus;
  description: string;
  isCrossChapter: boolean;
  cooccurrenceCount?: number;
  associationStrength?: number;
  createdAt: string;
}

export interface KpReviewPathStep {
  step: number;
  kpId: string;
  kpName: string;
  clusterId: string;
  chapterTitle: string;
  lightingStage: KpLightingStage;
  masteryLevel: number;
  isMustExam: boolean;
  reason: string;
  suggestedMode: 'guide' | 'skim' | 'drill' | 'mistakes';
}

export interface KpGraphProgressSummary {
  totalKps: number;
  litKps: number;
  practicedKps: number;
  masteredKps: number;
  mustExamTotal: number;
  mustExamCovered: number;
  mustExamMastered: number;
  unreviewedMustExamCount: number;
  needsReviewCount: number;
  weakCount: number;
  todayNewlyLitCount: number;
  learningCoverageRate: number;
  formalPracticeCoverageRate: number;
  masteryRate: number;
  mustExamCoverageRate: number;
  allMustExamMastered: boolean;
}

export interface KpGraphUserPrefs {
  preferredSubTab: 'constellation' | 'matrix' | 'links' | 'scope' | 'health';
  graphMode: KpGraphMode;
  viewport: { x: number; y: number; scale: number } | null;
  collapsedClusters: string[];
  nodePositions: Record<string, { x: number; y: number }>;
  lastSeenLitIds: string[];
}

export interface KpGraphPayload {
  courseId: string;
  courseName: string;
  examDate: string;
  daysLeft: number | null;
  includeOutOfScope: boolean;
  clusters: KpGraphChapterCluster[];
  nodes: KpGraphNode[];
  edges: KpGraphEdge[];
  reviewPath: KpReviewPathStep[];
  progress: KpGraphProgressSummary;
  prefs: KpGraphUserPrefs;
  customClusterLabels?: Record<string, string>;
  timelineBounds?: {
    minDate: string | null;
    maxDate: string | null;
    activeDates: string[];
    totalEvents: number;
  };
  generatedAt: string;
}
