export interface ExamTimingState {
  timingMode: 'timed' | 'untimed';
  pausedSeconds: number;
  pausedAt: string | null;
  isPaused: boolean;
  expiresAt: string | null;
  remainingSeconds: number | null;
  elapsedSeconds: number;
  isExpired: boolean;
}

/**
 * Compute authoritative remaining seconds from persisted started_at, paused_seconds, paused_at, and duration_minutes.
 */
export function computeExamTimingState(exam: Record<string, unknown>, nowMs = Date.now()): ExamTimingState {
  const timingMode = String(exam.timing_mode || 'timed') === 'untimed' ? 'untimed' : 'timed';
  const durationMinutes = Math.max(0, Number(exam.duration_minutes || 0));
  const totalDurationSec = durationMinutes * 60;
  const pausedSeconds = Math.max(0, Number(exam.paused_seconds || 0));
  const pausedAt = exam.paused_at ? String(exam.paused_at) : null;
  const status = String(exam.status || 'in_progress');

  if (timingMode === 'untimed' || totalDurationSec === 0) {
    return {
      timingMode,
      pausedSeconds,
      pausedAt,
      isPaused: Boolean(pausedAt),
      expiresAt: null,
      remainingSeconds: null,
      elapsedSeconds: Math.max(0, Math.floor((nowMs - new Date(String(exam.started_at)).getTime()) / 1000) - pausedSeconds),
      isExpired: false,
    };
  }

  const startMs = new Date(String(exam.started_at)).getTime();
  const effectiveNowMs =
    status !== 'in_progress' && exam.submitted_at
      ? new Date(String(exam.submitted_at)).getTime()
      : pausedAt
        ? new Date(pausedAt).getTime()
        : nowMs;

  const elapsedActiveSec = Math.max(0, Math.floor((effectiveNowMs - startMs) / 1000) - pausedSeconds);
  const remainingSeconds = Math.max(0, totalDurationSec - elapsedActiveSec);
  const expiresAt = pausedAt ? null : new Date(startMs + (totalDurationSec + pausedSeconds) * 1000).toISOString();

  return {
    timingMode,
    pausedSeconds,
    pausedAt,
    isPaused: Boolean(pausedAt),
    expiresAt,
    remainingSeconds,
    elapsedSeconds: elapsedActiveSec,
    isExpired: status === 'in_progress' && !pausedAt && remainingSeconds <= 0,
  };
}
