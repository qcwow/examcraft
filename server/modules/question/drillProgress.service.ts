import type {
  AuthUser,
  DrillFilterState,
  DrillHistoryResponse,
  DrillSessionStateResponse,
} from '../../../shared/contracts/index.ts';
import { HttpError } from '../../services/permissions.ts';
import {
  archiveAndStartNewDrillRound,
  getOrCreateActiveDrillSession,
  listArchivedDrillRounds,
  listDrillDrafts,
  listHistoricalTypeDrillAttempts,
  normalizeDrillFilters,
  queryRecoveredTypeDrillSubmissions,
  saveDrillSessionAtomicTransaction,
} from './drillProgress.repository.ts';

export function getDrillSessionStateForUser(user: AuthUser, courseId: string): DrillSessionStateResponse {
  const session = getOrCreateActiveDrillSession(user.id, courseId);
  const drafts = listDrillDrafts(session.id, user.id);
  const submissions = queryRecoveredTypeDrillSubmissions(user.id, courseId, session.startedAt);

  // Drop stale drafts for questions already submitted after draft update
  for (const [qid, sub] of Object.entries(submissions)) {
    const d = drafts[qid];
    if (d && sub.attemptedAt && d.updatedAt <= sub.attemptedAt) {
      delete drafts[qid];
    }
  }

  const pastRounds = listArchivedDrillRounds(user.id, courseId);
  return {
    sessionId: session.id,
    userId: user.id,
    courseId,
    roundNo: session.roundNo,
    version: session.version,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    filters: session.filters,
    questionIds: session.questionIds,
    currentQuestionId: session.currentQuestionId,
    navPage: session.navPage,
    drafts,
    submissions,
    recoveredHistoryCount: Object.keys(submissions).length,
    pastRounds,
  };
}

export function saveDrillSessionStateForUser(
  user: AuthUser,
  courseId: string,
  payload: {
    sessionId?: string;
    roundNo?: number;
    version?: number;
    filters?: Partial<DrillFilterState>;
    questionIds?: string[];
    currentQuestionId?: string | null;
    navPage?: number;
    drafts?: Record<
      string,
      {
        userAnswer?: string;
        userImageData?: string;
        userDiagramCode?: string;
        updatedAt?: string;
      }
    >;
  }
) {
  if (payload.roundNo !== undefined && (!Number.isInteger(payload.roundNo) || payload.roundNo < 1)) {
    throw new HttpError(400, 'roundNo 必须是正整数', 'BAD_REQUEST');
  }
  if (payload.version !== undefined && (!Number.isInteger(payload.version) || payload.version < 1)) {
    throw new HttpError(400, 'version 必须是正整数', 'BAD_REQUEST');
  }

  const res = saveDrillSessionAtomicTransaction({
    userId: user.id,
    courseId,
    sessionId: typeof payload.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : undefined,
    roundNo: payload.roundNo,
    version: payload.version,
    filters: payload.filters,
    questionIds: Array.isArray(payload.questionIds)
      ? payload.questionIds.map((x) => String(x)).filter(Boolean)
      : undefined,
    currentQuestionId: payload.currentQuestionId !== undefined ? payload.currentQuestionId : undefined,
    navPage: typeof payload.navPage === 'number' && Number.isFinite(payload.navPage) ? payload.navPage : undefined,
    drafts: payload.drafts,
  });

  if (res.status === 'batch_too_large') {
    return {
      conflict: true as const,
      statusCode: 400,
      payload: {
        error: `单次最多提交 ${res.maxBatchSize} 道刷题草稿（当前提交 ${res.receivedCount} 道），请分批同步，服务端拒绝截断保存`,
        code: 'DRILL_DRAFT_BATCH_TOO_LARGE',
        maxBatchSize: res.maxBatchSize,
        receivedCount: res.receivedCount,
      },
    };
  }

  if (res.status === 'resync_required') {
    return {
      conflict: true as const,
      statusCode: 409,
      payload: {
        error: '缺少有效的刷题轮次或版本标识（sessionId / roundNo / version），已拒绝写入当前轮次，请先重新同步最新刷题状态',
        code: 'DRILL_RESYNC_REQUIRED',
        resyncRequired: true,
        sessionId: res.activeSession.id,
        roundNo: res.activeSession.roundNo,
        version: res.activeSession.version,
        updatedAt: res.activeSession.updatedAt,
      },
    };
  }

  if (res.status === 'not_found') {
    throw new HttpError(404, '刷题会话不存在或无权写入该课程轮次', 'DRILL_SESSION_NOT_FOUND');
  }

  if (res.status === 'round_archived') {
    return {
      conflict: true as const,
      statusCode: 409,
      payload: {
        error: '该刷题轮次已归档，禁止继续写入历史轮次',
        code: 'DRILL_ROUND_ARCHIVED',
        sessionId: res.activeSession.id,
        roundNo: res.activeSession.roundNo,
        version: res.activeSession.version,
        updatedAt: res.activeSession.updatedAt,
      },
    };
  }

  if (res.status === 'stale_version') {
    return {
      conflict: true as const,
      statusCode: 409,
      payload: {
        error: '检测到另一页面或设备更新了刷题进度，已拒绝过期版本写入',
        code: 'STALE_DRILL_VERSION',
        sessionId: res.activeSession.id,
        roundNo: res.activeSession.roundNo,
        version: res.activeSession.version,
        updatedAt: res.activeSession.updatedAt,
      },
    };
  }

  return {
    conflict: false as const,
    payload: {
      ok: true,
      sessionId: res.session.id,
      roundNo: res.session.roundNo,
      version: res.session.version,
      updatedAt: res.session.updatedAt,
      savedDraftIds: res.savedDraftIds,
    },
  };
}

export function resetDrillRoundForUser(
  user: AuthUser,
  courseId: string,
  payload: { confirmReset?: unknown; keepFilters?: Partial<DrillFilterState>; filterSummaryLabel?: string }
): DrillSessionStateResponse {
  if (payload.confirmReset !== true) {
    throw new HttpError(400, '重新开始本轮练习必须明确确认（confirmReset === true）', 'CONFIRMATION_REQUIRED');
  }
  const current = getOrCreateActiveDrillSession(user.id, courseId);
  const keepFilters = payload.keepFilters
    ? normalizeDrillFilters({ ...current.filters, ...payload.keepFilters })
    : current.filters;
  archiveAndStartNewDrillRound({
    userId: user.id,
    courseId,
    keepFilters,
    filterSummaryLabel: payload.filterSummaryLabel,
  });
  return getDrillSessionStateForUser(user, courseId);
}

export function getDrillHistoryForUser(user: AuthUser, courseId: string): DrillHistoryResponse {
  const active = getOrCreateActiveDrillSession(user.id, courseId);
  const activeSubs = Object.values(queryRecoveredTypeDrillSubmissions(user.id, courseId, active.startedAt));
  const activeRoundSummary = {
    id: active.id,
    roundNo: active.roundNo,
    status: 'active' as const,
    startedAt: active.startedAt,
    updatedAt: active.updatedAt,
    answeredCount: activeSubs.length,
    correctCount: activeSubs.filter((s) => s.gradingStatus !== 'pending_grade' && s.isCorrect === true).length,
    wrongCount: activeSubs.filter((s) => s.gradingStatus !== 'pending_grade' && s.isCorrect === false).length,
    pendingCount: activeSubs.filter((s) => s.gradingStatus === 'pending_grade').length,
    filterSummary: active.filters.type || 'all',
  };
  const archived = listArchivedDrillRounds(user.id, courseId);
  const allSubs = Object.values(queryRecoveredTypeDrillSubmissions(user.id, courseId));
  const recentAttempts = listHistoricalTypeDrillAttempts(user.id, courseId, 120);

  return {
    rounds: [activeRoundSummary, ...archived],
    recentAttempts,
    totalHistoricalAnswered: allSubs.length,
    totalHistoricalCorrect: allSubs.filter((s) => s.gradingStatus !== 'pending_grade' && s.isCorrect === true).length,
    totalHistoricalWrong: allSubs.filter((s) => s.gradingStatus !== 'pending_grade' && s.isCorrect === false).length,
  };
}
