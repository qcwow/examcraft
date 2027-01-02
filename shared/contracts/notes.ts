import type {
  HandwritingDocument,
  HandwritingPage,
  HandwritingShapeElement,
  HandwritingStroke,
  HandwritingTextElement,
} from './handwriting.ts';

export type PersonalNoteTargetType = 'question' | 'chapter' | 'kp' | 'standalone';
export type PersonalNoteKind = 'text' | 'handwriting' | 'hybrid';

export type PersonalNoteBlock =
  | {
      id: string;
      type: 'heading';
      level: 1 | 2 | 3;
      text: string;
    }
  | {
      id: string;
      type: 'text';
      markdown: string;
    }
  | {
      id: string;
      type: 'handwriting';
      /** References a live editable HandwritingPage.id inside the note's HandwritingDocument */
      pageId: string;
      caption?: string;
    }
  | {
      id: string;
      type: 'image';
      dataUrl: string;
      caption?: string;
    }
  | {
      id: string;
      type: 'formula';
      latex: string;
      caption?: string;
    }
  | {
      id: string;
      type: 'code';
      language: string;
      code: string;
    }
  | {
      id: string;
      type: 'question_ref';
      questionId: string;
      courseId: string;
      stemPreview: string;
      answerPreview?: string;
    }
  | {
      id: string;
      type: 'ai_quote';
      sourceLabel: string;
      markdown: string;
    };

export interface PersonalNoteSummary {
  id: string;
  userId: string;
  courseId: string | null;
  courseName: string;
  title: string;
  targetType: PersonalNoteTargetType;
  targetId: string | null;
  chapterId: string | null;
  chapterTitle: string;
  kpIds: string[];
  kpNames: string[];
  noteKind: PersonalNoteKind;
  plainTextPreview: string;
  thumbnailDataUrl: string | null;
  pageCount: number;
  /** Number of handwriting pages with actual ink, shapes, or text (excludes blank/erased pages) */
  nonBlankPageCount?: number;
  /** True iff the note has real non-empty text/blocks OR at least one non-blank handwriting page */
  hasMeaningfulContent?: boolean;
  lastPageIndex: number;
  isStarred: boolean;
  isExamFocus: boolean;
  revision: number;
  /** True when projected from a legacy user_notes_bookmarks row that has not been edited as a rich note yet */
  isLegacyBookmark?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PersonalNoteDetail extends PersonalNoteSummary {
  contentBlocks: PersonalNoteBlock[];
  handwritingDoc: HandwritingDocument | null;
  plainText: string;
}

export interface StoredLocalPersonalNoteRecord {
  storageKey: string;
  userId: string;
  noteId: string;
  note: PersonalNoteDetail;
  dirty: boolean;
  baseRevision: number;
  baseNote: PersonalNoteDetail | null;
  editSeq: number;
  savedSeq: number;
  conflictServerNote?: PersonalNoteDetail | null;
  conflictReasons?: string[];
  savedAt: string;
}

export interface PersonalNoteConflictInfo {
  localNote: PersonalNoteDetail;
  serverNote: PersonalNoteDetail;
  baseNote: PersonalNoteDetail | null;
  canSafeMerge: boolean;
  mergedNote: PersonalNoteDetail | null;
  reasons: string[];
  detectedAt: string;
}

export interface PersonalNoteTargetLookupResponse {
  note: PersonalNoteDetail | null;
  relatedNotes?: PersonalNoteSummary[];
}

export interface PersonalNotesListResponse {
  summary: {
    totalNotes: number;
    handwritingNotes: number;
    hybridNotes: number;
    textNotes: number;
    starredNotes: number;
    examFocusNotes: number;
  };
  filters: {
    courses: Array<{ id: string; name: string }>;
    chapters: Array<{ id: string; courseId: string; title: string }>;
    kps: Array<{ id: string; courseId: string; name: string }>;
  };
  items: PersonalNoteSummary[];
}

export type ScratchpadTransferMode = 'current_page' | 'selection' | 'multi_page';

export interface TransferToNotePayload {
  mode: ScratchpadTransferMode;
  destination: 'question' | 'chapter' | 'kp' | 'existing_note' | 'new_note';
  courseId?: string | null;
  targetId?: string | null;
  existingNoteId?: string | null;
  newTitle?: string;
  chapterId?: string | null;
  kpIds?: string[];
  /** Full pages to append (for current_page or multi_page transfer) */
  pages?: HandwritingPage[];
  /** Selected vector elements to place on a clean new page (for selection transfer) */
  selection?: {
    strokes: HandwritingStroke[];
    shapes: HandwritingShapeElement[];
    texts: HandwritingTextElement[];
    template?: HandwritingPage['template'];
    orientation?: HandwritingPage['orientation'];
    pageWidth?: number;
    pageHeight?: number;
  };
  /** Optional thumbnail preview generated on client for instant display */
  thumbnailDataUrl?: string | null;
  /** Client-generated idempotency key to prevent duplicate clicks from creating duplicate pages */
  idempotencyKey?: string;
}

export type PersonalNoteAiAction =
  | 'ocr_text'
  | 'to_latex'
  | 'check_derivation'
  | 'check_uml'
  | 'explain_step'
  | 'summarize'
  | 'generate_quiz';

export interface PersonalNoteAiAssistRequest {
  action: PersonalNoteAiAction;
  imageDataUrl?: string;
  textContext?: string;
  customPrompt?: string;
  provider?: string;
  model?: string;
}

export interface PersonalNoteAiAssistResponse {
  ok: true;
  action: PersonalNoteAiAction;
  contentMarkdown: string;
  provider: string;
  model: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}
