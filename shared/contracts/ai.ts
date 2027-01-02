export type AiProviderId = 'deepseek' | 'gemini' | string;

export type AiProviderType = 'openai_compatible' | 'gemini';

export type TeachingMode = 'auto' | 'hint' | 'detailed' | 'exam_fast' | 'diagram' | 'system_help';

export interface TutorMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

export type AiStreamEventType =
  | 'delta'
  | 'reasoning'
  | 'done'
  | 'aborted'
  | 'error'
  | 'meta'
  | 'tool_start'
  | 'tool_result'
  | 'confirm_required'
  | 'ui_actions';

export interface AiStreamEvent {
  type: AiStreamEventType;
  content?: string;
  error?: string;
  partialContent?: string;
  meta?: Record<string, unknown>;
}

export type AiStreamStatus = 'idle' | 'streaming' | 'completed' | 'aborted' | 'interrupted' | 'error';

export interface PublicAiTeacherInfo {
  providerId: AiProviderId;
  displayName: string;
  providerType: AiProviderType;
  enabled: boolean;
  ready: boolean;
  defaultModel: string;
  allowedModels: string[];
  supportsVision: boolean;
  supportsTools: boolean;
  statusNote: string;
}

export interface AdminAiProviderConfig {
  id: AiProviderId;
  name: string;
  providerType: AiProviderType;
  enabled: boolean;
  apiBaseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  hasGatewayToken?: boolean;
  gatewayTokenMasked?: string;
  defaultModel: string;
  availableModels: string[];
  studentAllowedModels: string[];
  supportsVision: boolean;
  supportsTools: boolean;
  notes: string;
  updatedAt: string;
}

export interface AiRoutingConfig {
  defaultTeacherProvider: AiProviderId;
  defaultTextProvider: AiProviderId;
  defaultTextModel: string;
  defaultVisionProvider: AiProviderId;
  defaultVisionModel: string;
  defaultGradingProvider: AiProviderId;
  defaultGradingModel: string;
  defaultHandwritingGradeProvider?: AiProviderId;
  defaultHandwritingGradeModel?: string;
  handwritingThinkingMode?: 'auto' | 'medium' | 'high';
  defaultGenerateProvider: AiProviderId;
  defaultGenerateModel: string;
  allowAutoFallback: boolean;
}

export interface AiPageContext {
  pageId: string;
  pageTitle: string;
  courseId?: string | null;
  courseName?: string | null;
  chapterId?: string | null;
  chapterTitle?: string | null;
  questionId?: string | null;
  questionIndex?: number | null;
  questionTotal?: number | null;
  attemptId?: string | null;
  examId?: string | null;
  examStatus?: string | null;
  knowledgePointId?: string | null;
  knowledgePointName?: string | null;
  flashcardId?: string | null;
  selectedText?: string | null;
  userAnswerDraft?: string | null;
  userImageData?: string | null;
  currentAction?: string | null;
  answerRevealed?: boolean;
  availableActions?: string[];
  contextVersion?: number;
}

export interface ControlledUiAction {
  id: string;
  type: 'navigate' | 'highlight' | 'open_modal';
  label: string;
  tab?: string;
  courseId?: string;
  chapterId?: string;
  kpId?: string;
  examId?: string;
  specialtyId?: string;
  targetElementId?: string;
  hint?: string;
}

export interface PendingToolConfirmation {
  toolName: string;
  title: string;
  description: string;
  args: Record<string, unknown>;
  riskLevel: 'medium' | 'high';
}

export interface CurrencyAmountMap {
  [currency: string]: number;
}
