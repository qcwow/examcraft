import type { ExamDetail } from '../../../shared/types';
import type { ExamAutoSaveCoordinator } from './autoSaveCoordinator';
import { examDraftStorage } from './draftStorage';

export type SafeSubmitOutcome =
  | { outcome: 'submitted' }
  | { outcome: 'already_submitted_on_server'; serverDetail: ExamDetail }
  | { outcome: 'failed_recoverable'; errorMessage: string };

/**
 * Fault-tolerant exam submission orchestration:
 * - Pauses auto-save WITHOUT destroying coordinator state and keeps the latest local draft until confirmed.
 * - On network drop / lost response, re-queries server exam status to distinguish:
 *   1) Server actually committed the submission -> clears draft, disposes coordinator, prevents duplicate submit!
 *   2) Server still `in_progress` or still offline -> resumes coordinator so auto-save & manual save keep working!
 */
export async function submitExamSafely(params: {
  examId: string;
  userId?: string;
  items: Array<Record<string, unknown>>;
  coordinator: ExamAutoSaveCoordinator | null;
  storage?: typeof examDraftStorage;
  submitToServer: (examId: string, items: Array<Record<string, unknown>>) => Promise<unknown>;
  fetchExamDetail: (examId: string) => Promise<ExamDetail>;
}): Promise<SafeSubmitOutcome> {
  const { examId, userId, items, coordinator, submitToServer, fetchExamDetail } = params;
  const storage = params.storage || examDraftStorage;

  // Pause auto-save and persist latest local draft BEFORE submitting (NEVER dispose yet!)
  coordinator?.pauseForSubmit();

  try {
    await submitToServer(examId, items);
    storage.clear(userId, examId);
    coordinator?.dispose();
    return { outcome: 'submitted' };
  } catch (submitErr) {
    const errMessage = (submitErr as Error)?.message || '交卷请求失败，请检查网络后重试';

    // Probe server state to handle "server succeeded but response lost" cleanly!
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
