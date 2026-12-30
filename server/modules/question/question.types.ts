import type { GradeOutcome, SubQuestionDef } from '../../services/grading.ts';

export type { GradeOutcome, SubQuestionDef };

export interface SerializedQuestion {
  id: string;
  courseId: string;
  chapterId: string | null;
  source: string;
  type: string;
  difficulty: string;
  stem: string;
  options: string[];
  answer: string;
  rubric: string[];
  explanation: string;
  knowledgePoints: string[];
  linkedKps: Array<{ kpId: string; kpName: string; confidence: number; status: string }>;
  tags: string[];
  verifiedStatus: 'unverified' | 'human_verified' | 'ai_consistent' | 'ai_conflict';
  verifyNote: string;
  scopeStatus: string;
  isAiGenerated: boolean;
  sourceBasis: string;
  commonMistake: string;
  subQuestions: SubQuestionDef[];
  referenceDiagramCode: string;
  codeVerificationStatus: string;
  specialtyTag: string;
  conciseAnswer: string;
  keywords: string[];
  memoryTip: string;
  textbookRef: string;
  createdAt: string;
}

export interface QuestionListFilter {
  courseId: string;
  userId: string;
  type?: string;
  chapterId?: string;
  difficulty?: string;
  kpId?: string;
  specialtyTag?: string;
  includeOutOfScope?: boolean;
}

export interface GenerateQuestionsInput {
  courseId: string;
  type?: string;
  count?: number;
  difficulty?: string;
  chapterIds?: string[];
  focusKeyPointsOnly?: boolean;
  customTopic?: string;
  specialtyTag?: string;
  signal?: AbortSignal;
}

export interface GradeDrillInput {
  questionId: string;
  userAnswer?: string;
  maxScore?: number;
  userImageData?: string;
  userDiagramCode?: string;
  subAnswers?: Record<string, string>;
  sourceMode?: string;
  examItemId?: string;
}
