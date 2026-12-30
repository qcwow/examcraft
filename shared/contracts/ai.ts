export interface TutorMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

export type AiStreamEventType = 'delta' | 'reasoning' | 'done' | 'aborted' | 'error' | 'meta';

export interface AiStreamEvent {
  type: AiStreamEventType;
  content?: string;
  error?: string;
  partialContent?: string;
  meta?: Record<string, unknown>;
}

export type AiStreamStatus = 'idle' | 'streaming' | 'completed' | 'aborted' | 'interrupted' | 'error';
