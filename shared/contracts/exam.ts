import type { GradingStatus, RubricPointResult, SubScoreResult } from './grading.ts';
import type { Question } from './question.ts';

export type ExamStatus = 'in_progress' | 'submitted' | 'partially_graded' | 'graded';
export type ExamTimingMode = 'timed' | 'untimed';
export type ExamGradingJobStatus = 'idle' | 'running' | 'recovering' | 'completed' | 'needs_manual_review';

export interface ExamGradingProgress {
  totalItems: number;
  gradedItems: number;
  pendingItems: number;
  remainingItems: number;
  jobStatus: ExamGradingJobStatus;
  retryCount: number;
  maxRetries: number;
  lastError: string;
  startedAt: string | null;
  heartbeatAt: string | null;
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
}

export interface ExamItemDetail {
  id: string;
  examId: string;
  questionId: string;
  idx: number;
  maxScore: number;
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
  gradingProgress?: ExamGradingProgress;
  aiSummaryMarkdown: string;
  startedAt: string;
  submittedAt: string | null;
  items: ExamItemDetail[];
}
