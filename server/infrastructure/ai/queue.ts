/**
 * Multi-user AI concurrency limiter and FIFO waiting queue (AbortSignal-aware).
 */
export const MAX_CONCURRENT_AI = Number(process.env.AI_MAX_CONCURRENCY) || 6;
let activeAiCalls = 0;
const aiWaitQueue: Array<() => void> = [];

function createAbortError(): Error {
  const err = new Error('任务已取消');
  err.name = 'AbortError';
  return err;
}

export async function acquireAiSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (activeAiCalls < MAX_CONCURRENT_AI) {
    activeAiCalls += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const grant = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      activeAiCalls += 1;
      resolve();
    };
    const onAbort = () => {
      const idx = aiWaitQueue.indexOf(grant);
      if (idx >= 0) aiWaitQueue.splice(idx, 1);
      reject(createAbortError());
    };
    aiWaitQueue.push(grant);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function releaseAiSlot(): void {
  activeAiCalls = Math.max(0, activeAiCalls - 1);
  const next = aiWaitQueue.shift();
  if (next) next();
}

export function getAiQueueStats() {
  return { active: activeAiCalls, queued: aiWaitQueue.length, maxConcurrency: MAX_CONCURRENT_AI };
}
