import type {
  ImportDuplicateInfo,
  ImportMediaRef,
  ImportRecommendedKp,
  ImportSubQuestionItem,
  QuestionDifficulty,
  QuestionImportDraftItem,
  QuestionType,
} from '../../../../shared/contracts/index.ts';

export interface SerializedImportItemPatch {
  rawNumber: string;
  sectionTitle: string;
  type: QuestionType;
  customTypeLabel: string;
  difficulty: QuestionDifficulty;
  chapterId: string | null;
  paperScore: number | null;
  stem: string;
  options: string[];
  answer: string;
  explanation: string;
  sharedMaterial: string;
  subQuestions: ImportSubQuestionItem[];
  scoringRubric: string[];
  mediaItems: ImportMediaRef[];
  answerMediaItems: ImportMediaRef[];
  needsImage: boolean;
  imageIssueNote: string;
  recommendedKps: ImportRecommendedKp[];
  suggestedNewKps: string[];
  duplicateAction?: 'reuse_existing' | 'create_new' | 'skip';
  decisionConfirmed?: boolean;
}

const CHOICE_TYPES = new Set<QuestionType>(['single_choice', 'multiple_choice']);

export function parseMultilineList(raw: string): string[] {
  return String(raw || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Single canonical draft serializer shared by manual save, single-item publish,
 * batch publish, student submit, and navigation auto-save.
 * Guarantees ZERO field drop between "Save Draft" and "Direct Publish".
 */
export function serializeImportDraftPayload(
  draft: QuestionImportDraftItem,
  optionsText: string,
  rubricText: string
): SerializedImportItemPatch {
  const isChoice = CHOICE_TYPES.has(draft.type);
  const parsedOptions = isChoice ? parseMultilineList(optionsText) : [];
  const parsedRubric = parseMultilineList(rubricText);
  const cleanSubQuestions: ImportSubQuestionItem[] =
    draft.type === 'single_choice' || draft.type === 'multiple_choice' || draft.type === 'true_false'
      ? []
      : (draft.subQuestions || []).map((sq, idx) => ({
          label: String(sq.label || `(${idx + 1})`).trim(),
          prompt: String(sq.prompt || '').trim(),
          score: sq.score !== undefined && sq.score !== null && Number.isFinite(Number(sq.score)) ? Number(sq.score) : undefined,
          answer: sq.answer !== undefined ? String(sq.answer) : '',
          explanation: sq.explanation !== undefined ? String(sq.explanation) : '',
          rubric: Array.isArray(sq.rubric) ? sq.rubric.map((r) => String(r).trim()).filter(Boolean) : undefined,
        }));

  const dup: ImportDuplicateInfo = draft.duplicate || { kind: 'none', similarityScore: 0, reason: '' };

  return {
    rawNumber: String(draft.rawNumber || '').trim(),
    sectionTitle: String(draft.sectionTitle || '').trim(),
    type: draft.type,
    customTypeLabel: String(draft.customTypeLabel || '').trim(),
    difficulty: draft.difficulty,
    chapterId: draft.chapterId || null,
    paperScore:
      draft.paperScore !== null && draft.paperScore !== undefined && Number.isFinite(Number(draft.paperScore))
        ? Number(draft.paperScore)
        : null,
    stem: draft.stem,
    options: parsedOptions,
    answer: draft.answer,
    explanation: draft.explanation,
    sharedMaterial: draft.sharedMaterial,
    subQuestions: cleanSubQuestions,
    scoringRubric: parsedRubric,
    mediaItems: draft.mediaItems || [],
    answerMediaItems: draft.answerMediaItems || [],
    needsImage: Boolean(draft.needsImage),
    imageIssueNote: String(draft.imageIssueNote || ''),
    recommendedKps: draft.recommendedKps || [],
    suggestedNewKps: draft.suggestedNewKps || [],
    duplicateAction: dup.actionOnPublish,
    decisionConfirmed: dup.decisionConfirmed,
  };
}

/**
 * Clean up incompatible fields in local UI state immediately when the user switches question type.
 */
export function applyQuestionTypeChangeToDraft(
  draft: QuestionImportDraftItem,
  nextType: QuestionType,
  optionsText: string
): { draft: QuestionImportDraftItem; optionsText: string } {
  const isNextChoice = CHOICE_TYPES.has(nextType);
  const isNextObjective = isNextChoice || nextType === 'true_false';
  const nextOptionsText = isNextChoice ? optionsText : '';
  const nextSubQuestions = isNextObjective ? [] : draft.subQuestions;
  const nextSharedMaterial =
    isNextObjective && draft.type === 'material_analysis' ? '' : draft.sharedMaterial;

  return {
    draft: {
      ...draft,
      type: nextType,
      options: isNextChoice ? parseMultilineList(nextOptionsText) : [],
      subQuestions: nextSubQuestions,
      sharedMaterial: nextSharedMaterial,
    },
    optionsText: nextOptionsText,
  };
}

export function computeDraftSignature(
  draft: QuestionImportDraftItem | null,
  optionsText: string,
  rubricText: string
): string {
  if (!draft) return '';
  return JSON.stringify(serializeImportDraftPayload(draft, optionsText, rubricText));
}

export interface LocalDraftBackup {
  userId: string;
  courseId: string;
  jobId: string;
  itemId: string;
  draft: QuestionImportDraftItem;
  optionsText: string;
  rubricText: string;
  baseUpdatedAt: string;
  editSeq: number;
  savedAt: number;
}

export function buildLocalDraftKey(
  userId: string,
  courseId: string,
  jobId: string,
  itemId: string
): string {
  return `ec_u_${userId}_qimport_draft:${courseId}:${jobId}:${itemId}`;
}

export function saveLocalImportDraft(
  userId: string,
  courseId: string,
  jobId: string,
  itemId: string,
  backup: Omit<LocalDraftBackup, 'userId' | 'courseId' | 'jobId' | 'itemId'>
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const full: LocalDraftBackup = {
      userId,
      courseId,
      jobId,
      itemId,
      ...backup,
    };
    localStorage.setItem(buildLocalDraftKey(userId, courseId, jobId, itemId), JSON.stringify(full));
  } catch {
    // ignore storage quota errors
  }
}

export function loadLocalImportDraft(
  userId: string,
  courseId: string,
  jobId: string,
  itemId: string
): LocalDraftBackup | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(buildLocalDraftKey(userId, courseId, jobId, itemId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalDraftBackup;
    if (
      !parsed ||
      !parsed.draft ||
      parsed.draft.id !== itemId ||
      parsed.userId !== userId ||
      parsed.jobId !== jobId
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearLocalImportDraft(
  userId: string,
  courseId: string,
  jobId: string,
  itemId: string
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(buildLocalDraftKey(userId, courseId, jobId, itemId));
  } catch {
    // ignore
  }
}

export function clearAllLocalImportDraftsForUser(userId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const prefix = `ec_u_${userId}_qimport_draft:`;
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) toRemove.push(k);
    }
    for (const k of toRemove) localStorage.removeItem(k);
  } catch {
    // ignore
  }
}
