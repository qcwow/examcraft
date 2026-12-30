import type { AiPageContext, PendingToolConfirmation } from '../../../shared/types';
import type { GlobalConversationItem, GlobalMessageItem } from '../api';

export interface ResolvedContextLock {
  contextLocked: boolean;
  lockedContext: AiPageContext | null;
}

/**
 * Resolves the authoritative context-lock state when opening any historical conversation.
 * - Locked conversations restore their saved `lockedContext`.
 * - Unlocked conversations explicitly clear any stale lock from a previously opened conversation.
 */
export function resolveConversationContextLock(
  conversation: Pick<GlobalConversationItem, 'contextLocked' | 'lockedContext'>
): ResolvedContextLock {
  if (conversation.contextLocked && conversation.lockedContext) {
    return {
      contextLocked: true,
      lockedContext: { ...conversation.lockedContext },
    };
  }
  return {
    contextLocked: false,
    lockedContext: null,
  };
}

export interface TeacherAttachmentSummary {
  id: string;
  mimeType: string;
  data: string;
  label: string;
}

export interface TeacherSessionSnapshot {
  userId: string;
  activeConvId: string | null;
  messages: GlobalMessageItem[];
  contextLocked: boolean;
  lockedContext: AiPageContext | null;
  quotedText: string;
  images: TeacherAttachmentSummary[];
  includeQuestionImage: boolean;
  pageSnapshotPreview: string | null;
  pendingConfirmations: PendingToolConfirmation[];
}

/**
 * Framework-agnostic async session & context controller for Global AI Private Teacher.
 * Guarantees:
 * 1. Opening a locked conversation restores its lock; opening an unlocked conversation clears old lock state.
 * 2. Creating a new conversation clears lock state and follows current live pageContext.
 * 3. Out-of-order historical conversation fetches are cancelled via AbortController + sequence token so older
 *    slow responses can NEVER overwrite a newer selected conversation.
 * 4. Switching accounts aborts all pending requests and wipes conversations, messages, quotes, images,
 *    page snapshots, context locks, and pending write-tool confirmations.
 */
export class TeacherSessionController {
  private userId: string;
  private activeConvId: string | null = null;
  private messages: GlobalMessageItem[] = [];
  private contextLocked = false;
  private lockedContext: AiPageContext | null = null;
  private quotedText = '';
  private images: TeacherAttachmentSummary[] = [];
  private includeQuestionImage = false;
  private pageSnapshotPreview: string | null = null;
  private pendingConfirmations: PendingToolConfirmation[] = [];

  private openSeq = 0;
  private openAbort: AbortController | null = null;

  constructor(userId: string) {
    this.userId = userId;
  }

  getState(): TeacherSessionSnapshot {
    return {
      userId: this.userId,
      activeConvId: this.activeConvId,
      messages: [...this.messages],
      contextLocked: this.contextLocked,
      lockedContext: this.lockedContext ? { ...this.lockedContext } : null,
      quotedText: this.quotedText,
      images: [...this.images],
      includeQuestionImage: this.includeQuestionImage,
      pageSnapshotPreview: this.pageSnapshotPreview,
      pendingConfirmations: [...this.pendingConfirmations],
    };
  }

  getEffectiveContext(livePageContext: AiPageContext): AiPageContext {
    return this.contextLocked && this.lockedContext ? this.lockedContext : livePageContext;
  }

  setDraftContext(patch: {
    quotedText?: string;
    images?: TeacherAttachmentSummary[];
    includeQuestionImage?: boolean;
    pageSnapshotPreview?: string | null;
    pendingConfirmations?: PendingToolConfirmation[];
  }) {
    if (patch.quotedText !== undefined) this.quotedText = patch.quotedText;
    if (patch.images !== undefined) this.images = [...patch.images];
    if (patch.includeQuestionImage !== undefined) this.includeQuestionImage = patch.includeQuestionImage;
    if (patch.pageSnapshotPreview !== undefined) this.pageSnapshotPreview = patch.pageSnapshotPreview;
    if (patch.pendingConfirmations !== undefined) this.pendingConfirmations = [...patch.pendingConfirmations];
  }

  startNewConversation() {
    this.openSeq += 1;
    this.openAbort?.abort();
    this.openAbort = null;
    this.activeConvId = null;
    this.messages = [];
    this.contextLocked = false;
    this.lockedContext = null;
    this.pendingConfirmations = [];
  }

  switchAccount(nextUserId: string) {
    this.openSeq += 1;
    this.openAbort?.abort();
    this.openAbort = null;
    this.userId = nextUserId;
    this.activeConvId = null;
    this.messages = [];
    this.contextLocked = false;
    this.lockedContext = null;
    this.quotedText = '';
    this.images = [];
    this.includeQuestionImage = false;
    this.pageSnapshotPreview = null;
    this.pendingConfirmations = [];
  }

  async openConversation(
    convId: string,
    fetcher: (
      id: string,
      signal: AbortSignal
    ) => Promise<{ conversation: GlobalConversationItem; messages: GlobalMessageItem[] }>
  ): Promise<{ applied: boolean; state: TeacherSessionSnapshot }> {
    const seq = ++this.openSeq;
    const capturedUser = this.userId;
    this.openAbort?.abort();
    const ac = new AbortController();
    this.openAbort = ac;

    try {
      const res = await fetcher(convId, ac.signal);
      if (seq !== this.openSeq || capturedUser !== this.userId || ac.signal.aborted) {
        return { applied: false, state: this.getState() };
      }

      const lock = resolveConversationContextLock(res.conversation);
      this.activeConvId = res.conversation.id;
      this.messages = res.messages || [];
      this.contextLocked = lock.contextLocked;
      this.lockedContext = lock.lockedContext;
      this.pendingConfirmations = [];
      return { applied: true, state: this.getState() };
    } catch (err) {
      if (seq !== this.openSeq || capturedUser !== this.userId || ac.signal.aborted) {
        return { applied: false, state: this.getState() };
      }
      throw err;
    } finally {
      if (this.openAbort === ac) {
        this.openAbort = null;
      }
    }
  }
}
