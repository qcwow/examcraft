import { ApiHttpError } from '../../../shared/api/client';
import type { ExamDetail } from '../../../shared/types';
import type { ExamAutoSaveCoordinator } from './autoSaveCoordinator';
import { examDraftStorage } from './draftStorage';

export type SafeSubmitOutcome =
  | { outcome: 'submitted' }
  | { outcome: 'already_submitted_on_server'; serverDetail: ExamDetail }
  | { outcome: 'draft_conflict'; errorMessage: string; serverDraftVersion?: number }
  | { outcome: 'failed_recoverable'; errorMessage: string };

/**
 * Fault-tolerant, version-checked exam submission orchestration:
 * - Passes current `draftVersion` so an older device can NEVER overwrite newer answers from another device.
 * - Pauses auto-save WITHOUT destroying coordinator state and keeps the latest local draft until confirmed.
 * - On `409 STALE_DRAFT`, keeps draft & resumes coordinator so 3-way merge / conflict UI runs cleanly.
 * - On network drop / lost response, re-queries server exam status to distinguish:
 *   1) Server actually committed the submission (`submitted` / `graded` / `partially_graded`) -> clears draft, disposes coordinator, prevents duplicate submit!
 *   2) Server still `in_progress` or still offline -> resumes coordinator so auto-save & manual save keep working!
 */
export async function submitExamSafely(params: {
  examId: string;
  userId?: string;
  items: Array<Record<string, unknown>>;
  draftVersion?: number;
  coordinator: ExamAutoSaveCoordinator | null;
  storage?: typeof examDraftStorage;
  submitToServer: (
    examId: string,
    items: Array<Record<string, unknown>>,
    draftVersion?: number
  ) => Promise<unknown>;
  fetchExamDetail: (examId: string) => Promise<ExamDetail>;
}): Promise<SafeSubmitOutcome> {
  const { examId, userId, items, coordinator, submitToServer, fetchExamDetail } = params;
  const storage = params.storage || examDraftStorage;
  const effectiveVersion =
    params.draftVersion !== undefined ? params.draftVersion : coordinator?.getState().serverDraftVersion;

  // Pause auto-save and persist latest local draft BEFORE submitting (NEVER dispose yet!)
  coordinator?.pauseForSubmit();

  try {
    await submitToServer(examId, items, effectiveVersion);
    storage.clear(userId, examId);
    coordinator?.dispose();
    return { outcome: 'submitted' };
  } catch (submitErr) {
    const errMessage = (submitErr as Error)?.message || '交卷请求失败，请检查网络后重试';
    const errCode =
      submitErr instanceof ApiHttpError
        ? submitErr.code
        : typeof (submitErr as { code?: unknown })?.code === 'string'
          ? ((submitErr as { code?: string }).code)
          : undefined;

    if (errCode === 'STALE_DRAFT' || errCode === 'DRAFT_VERSION_REQUIRED') {
      const payload = submitErr instanceof ApiHttpError ? submitErr.payload : (submitErr as { payload?: Record<string, unknown> })?.payload;
      coordinator?.resumeAfterFailedSubmit();
      return {
        outcome: 'draft_conflict',
        errorMessage: errMessage,
        serverDraftVersion: typeof payload?.draftVersion === 'number' ? payload.draftVersion : undefined,
      };
    }

    // Probe server state to handle "server succeeded (or is grading) but response lost" cleanly!
    try {
      const serverDetail = await fetchExamDetail(examId);
      if (serverDetail.status !== 'in_progress') {
        storage.clear(userId, examId);
        coordinator?.dispose();
        return { outcome: 'already_submitted_on_server', serverDetail };
      }
    } catch {
      // Probe failed (still offline) -> fall through to recoverable resume!
    }

    // Exam is still in progress or offline: keep local draft and restore auto-save + manual save!
    coordinator?.resumeAfterFailedSubmit();
    return { outcome: 'failed_recoverable', errorMessage: errMessage };
  }
}
