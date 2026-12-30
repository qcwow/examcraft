import type { QuestionType } from './question.ts';

export type MaterialCategory = 'textbook' | 'past_exam' | 'key_points' | 'question_types';

export type ScopeStatus =
  | 'must_exam'
  | 'high_freq'
  | 'normal'
  | 'objective_only'
  | 'subjective_only'
  | 'know_only'
  | 'excluded'
  | 'pending_confirm';

export interface BlueprintSection {
  type: QuestionType;
  label: string;
  count: number;
  scorePerQuestion: number;
  notes?: string;
}

export interface ExamBlueprint {
  durationMinutes: number;
  sections: BlueprintSection[];
  difficultyDistribution: { easy: number; medium: number; hard: number };
  extraInstructions: string;
}

export type CourseVisibility = 'public' | 'school' | 'private' | 'invite';
export type CoursePublishStatus = 'private' | 'pending_review' | 'published' | 'rejected';
export type ShelfStatus = 'active' | 'archived' | 'removed';

export interface CourseStats {
  materialCount: number;
  chapterCount: number;
  questionCount: number;
  examCount: number;
  kpCount: number;
  memberCount?: number;
  publicQuestionCount?: number;
  privateQuestionCount?: number;
  pastExamQuestionCount?: number;
  aiQuestionCount?: number;
  humanVerifiedQuestionCount?: number;
  unverifiedQuestionCount?: number;
  templateCount?: number;
  personalPracticedCount?: number;
  personalUnpracticedCount?: number;
}

export interface Course {
  id: string;
  name: string;
  description: string;
  school?: string;
  major?: string;
  semester?: string;
  textbookName?: string;
  textbookEdition?: string;
  instructor?: string;
  category?: string;
  visibility?: CourseVisibility;
  creatorUserId?: string | null;
  creatorName?: string;
  inviteCode?: string | null;
  publishStatus?: CoursePublishStatus;
  publishReviewNote?: string;
  forkedFromCourseId?: string | null;
  examDate: string;
  courseDefaultExamDate?: string;
  targetScore?: number;
  examScopeSummary?: string;
  examBlueprint: ExamBlueprint;
  shelfStatus?: ShelfStatus;
  inShelf?: boolean;
  isPinned?: boolean;
  sortOrder?: number;
  priority?: number;
  customExamDate?: string;
  customScopeSummary?: string;
  canManage?: boolean;
  createdAt: string;
  updatedAt: string;
  stats: CourseStats;
}
