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
