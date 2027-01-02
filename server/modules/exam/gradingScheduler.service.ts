import type { ExamGradingProgress, ExamStatus, ExamSummaryStatus } from '../../../shared/contracts/index.ts';

/**
 * Per-user fair round-robin concurrent scheduler for exam grading + live SSE progress bus.
 *
 * Guarantees:
 *  - Text subjective grading runs concurrently (default concurrency = 4, configurable 2..6).
 *  - Vision/handwriting grading runs concurrently in a dedicated pool (default concurrency = 2, configurable 1..4).
 *  - Both pools execute in parallel so slow vision items NEVER block fast text items!
 *  - Round-robin user fairness ensures Student A's large exam NEVER starves Student B's submission.
 */

export const GRADING_TEXT_CONCURRENCY = Math.max(
  2,
  Math.min(6, Number(process.env.GRADING_TEXT_CONCURRENCY) || 4)
);
export const GRADING_VISION_CONCURRENCY = Math.max(
  1,
  Math.min(4, Number(process.env.GRADING_VISION_CONCURRENCY) || 2)
);

interface QueuedTask {
  userId: string;
  run: () => void;
}

class FairConcurrencyPool {
  readonly name: string;
  readonly maxConcurrency: number;
  private active = 0;
  private userOrder: string[] = [];
  private queues = new Map<string, QueuedTask[]>();

  constructor(name: string, maxConcurrency: number) {
    this.name = name;
    this.maxConcurrency = maxConcurrency;
  }

  enqueue<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.active += 1;
        Promise.resolve()
          .then(fn)
          .then(
            (val) => {
              this.active = Math.max(0, this.active - 1);
              this.drain();
              resolve(val);
            },
            (err) => {
              this.active = Math.max(0, this.active - 1);
              this.drain();
              reject(err);
            }
          );
      };

      if (this.active < this.maxConcurrency) {
        start();
        return;
      }

      const key = userId || '__anon__';
      let bucket = this.queues.get(key);
      if (!bucket) {
        bucket = [];
        this.queues.set(key, bucket);
        this.userOrder.push(key);
      }
      bucket.push({ userId: key, run: start });
    });
  }

  private drain(): void {
    while (this.active < this.maxConcurrency && this.userOrder.length > 0) {
      const nextUser = this.userOrder.shift()!;
      const bucket = this.queues.get(nextUser);
      if (!bucket || bucket.length === 0) {
        this.queues.delete(nextUser);
        continue;
      }
      const task = bucket.shift()!;
      if (bucket.length > 0) {
        // Move user to back of round-robin ring so other users get fair turns!
        this.userOrder.push(nextUser);
      } else {
        this.queues.delete(nextUser);
      }
      task.run();
    }
  }

  getStats() {
    let queued = 0;
    for (const q of this.queues.values()) queued += q.length;
    return {
      pool: this.name,
      active: this.active,
      queued,
      waitingUsers: this.userOrder.length,
      maxConcurrency: this.maxConcurrency,
    };
  }
}

const textGradingPool = new FairConcurrencyPool('text', GRADING_TEXT_CONCURRENCY);
const visionGradingPool = new FairConcurrencyPool('vision', GRADING_VISION_CONCURRENCY);

export function scheduleGradingTask<T>(
  pool: 'text' | 'vision',
  userId: string,
  fn: () => Promise<T>
): Promise<T> {
  return (pool === 'vision' ? visionGradingPool : textGradingPool).enqueue(userId, fn);
}

export function getGradingSchedulerStats() {
  return {
    text: textGradingPool.getStats(),
    vision: visionGradingPool.getStats(),
  };
}

// ============================================================================
// Live SSE Progress Event Bus (per examId, automatic cleanup)
// ============================================================================

export interface LiveExamGradingSnapshot {
  examId: string;
  status: ExamStatus;
  earnedScore: number | null;
  totalScore: number;
  confirmedScore: number;
  pendingMaxScore: number;
  pendingGradeCount: number;
  summaryStatus: ExamSummaryStatus;
  summaryError: string;
  aiSummaryMarkdown?: string;
  gradingProgress: ExamGradingProgress;
  updatedAt: string;
}

type ProgressListener = (snapshot: LiveExamGradingSnapshot) => void;
const examListeners = new Map<string, Set<ProgressListener>>();

export function subscribeExamGradingProgress(examId: string, listener: ProgressListener): () => void {
  let set = examListeners.get(examId);
  if (!set) {
    set = new Set();
    examListeners.set(examId, set);
  }
  set.add(listener);
  return () => {
    const cur = examListeners.get(examId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) examListeners.delete(examId);
  };
}

export function emitExamGradingProgress(snapshot: LiveExamGradingSnapshot): void {
  const set = examListeners.get(snapshot.examId);
  if (!set || set.size === 0) return;
  for (const fn of Array.from(set)) {
    try {
      fn(snapshot);
    } catch {
      // Never let a single broken SSE client crash the grading pipeline
    }
  }
}
