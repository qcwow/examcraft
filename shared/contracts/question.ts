export type QuestionType =
  | 'single_choice'
  | 'multiple_choice'
  | 'true_false'
  | 'fill_blank'
  | 'short_answer'
  | 'analysis'
  | 'calculation'
  | 'programming'
  | 'modeling'
  | 'material_analysis'
  | 'code_reading'
  | 'code_fill';

export type QuestionDifficulty = 'easy' | 'medium' | 'hard';

export type VerifiedStatus = 'unverified' | 'human_verified' | 'ai_consistent' | 'ai_conflict';

export interface SubQuestionDef {
  id: string;
  prompt: string;
  score: number;
  answer: string;
  rubric: string[];
  keywords?: string[];
}

export interface LinkedKnowledgePoint {
  kpId: string;
  kpName: string;
  confidence: number;
  status: string;
}

export interface Question {
  id: string;
  courseId: string;
  chapterId: string | null;
  source: string;
  type: QuestionType;
  difficulty: QuestionDifficulty;
  stem: string;
  options: string[];
  answer?: string;
  rubric?: string[];
  explanation?: string;
  knowledgePoints: string[];
  linkedKps?: LinkedKnowledgePoint[];
  tags?: string[];
  verifiedStatus?: VerifiedStatus;
  verifyNote?: string;
  scopeStatus?: string;
  isAiGenerated?: boolean;
  ownerUserId?: string | null;
  sourceBasis?: string;
  commonMistake?: string;
  subQuestions?: SubQuestionDef[];
  referenceDiagramCode?: string;
  codeVerificationStatus?: string;
  specialtyTag?: string;
  conciseAnswer?: string;
  keywords?: string[];
  memoryTip?: string;
  textbookRef?: string;
  createdAt?: string;
}
