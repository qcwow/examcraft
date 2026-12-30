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

export interface CourseStats {
  materialCount: number;
  chapterCount: number;
  questionCount: number;
  examCount: number;
  kpCount: number;
}

export interface Course {
  id: string;
  name: string;
  description: string;
  examDate: string;
  targetScore?: number;
  examScopeSummary?: string;
  examBlueprint: ExamBlueprint;
  createdAt: string;
  updatedAt: string;
  stats: CourseStats;
}
