import type { AuthUser } from '../../../../shared/contracts/index.ts';
import { runWithAiContext } from '../../../infrastructure/ai/metering.ts';
import { HttpError } from '../../../services/permissions.ts';
import { findAgentTool, type AgentToolDefinition, type AgentToolPermission } from './toolRegistry.ts';
import { assertStrictConfirmation, validateOptionalTimeoutMs, validateToolArgs } from './validation.ts';

export interface ExecuteToolParams {
  user: AuthUser;
  toolName: string;
  args?: unknown;
  confirmed?: unknown;
  signal?: AbortSignal;
  timeoutMs?: unknown;
  /** Internal test/orchestrator hook allowing custom tool definition injection without mutating global registry. */
  customTool?: AgentToolDefinition;
}

export interface ExecuteToolResult {
  ok: true;
  tool: string;
  permission: AgentToolPermission;
  durationMs: number;
  data: unknown;
}

function buildEffectiveSignal(externalSignal?: AbortSignal, timeoutMs?: number): {
  signal: AbortSignal;
  cleanup: () => void;
  wasTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason || new Error('任务已取消'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (timeoutMs !== undefined && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`工具执行超时（超过 ${timeoutMs}ms）`);
      err.name = 'TimeoutError';
      controller.abort(err);
    }, timeoutMs);
  }

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  };

  return {
    signal: controller.signal,
    cleanup,
    wasTimeout: () => timedOut,
  };
}

/**
 * Dedicated Agent Tool Executor enforcing:
 * 1. Strict boolean confirmation (`confirmed === true` only — never truthy coercion).
 * 2. Strict runtime argument validation before any domain service runs.
 * 3. AbortSignal & timeout propagation with race-safe abort handling.
 */
export async function runAgentTool(params: ExecuteToolParams): Promise<ExecuteToolResult> {
  const started = Date.now();
  const tool = params.customTool || findAgentTool(params.toolName);
  if (!tool) {
    throw new HttpError(404, `未知的 Agent 工具: ${params.toolName}`, 'TOOL_NOT_FOUND');
  }

  if (tool.requiresConfirmation) {
    assertStrictConfirmation(params.confirmed, tool.name);
  } else if (params.confirmed !== undefined && typeof params.confirmed !== 'boolean') {
    throw new HttpError(400, '参数 confirmed 必须是布尔值 (true/false)', 'INVALID_TOOL_ARGS');
  }

  const timeoutMs = validateOptionalTimeoutMs(params.timeoutMs);
  const validatedArgs = params.customTool ? (params.args as Record<string, unknown>) || {} : validateToolArgs(tool.name, params.args);

  const { signal, cleanup, wasTimeout } = buildEffectiveSignal(params.signal, timeoutMs);

  const throwAbortOrTimeout = (): never => {
    if (wasTimeout()) {
      throw new HttpError(504, `工具 "${tool.name}" 执行超时（${timeoutMs}ms）`, 'TOOL_TIMEOUT');
    }
    throw new HttpError(499, `工具 "${tool.name}" 任务已取消`, 'TASK_ABORTED');
  };

  let execPromise: Promise<unknown> | null = null;
  try {
    if (signal.aborted) {
      throwAbortOrTimeout();
    }

    const abortPromise = new Promise<never>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          reject(
            wasTimeout()
              ? new HttpError(504, `工具 "${tool.name}" 执行超时（${timeoutMs}ms）`, 'TOOL_TIMEOUT')
              : new HttpError(499, `工具 "${tool.name}" 任务已取消`, 'TASK_ABORTED')
          );
        },
        { once: true }
      );
    });

    execPromise = Promise.resolve().then(() =>
      runWithAiContext({ userId: params.user.id }, () =>
        tool.execute(
          {
            user: params.user,
            confirmed: params.confirmed === true,
            signal,
          },
          validatedArgs
        )
      )
    );
    // Prevent unhandled rejections if abortPromise wins the race before execPromise rejects
    execPromise.catch(() => {});

    const data = await Promise.race([execPromise, abortPromise]);

    if (signal.aborted) {
      throwAbortOrTimeout();
    }

    return {
      ok: true,
      tool: tool.name,
      permission: tool.permission,
      durationMs: Date.now() - started,
      data,
    };
  } catch (err) {
    // Allow in-flight fetch/LLM cleanup (usage log recording & AI slot release) a brief settle window on abort
    if (signal.aborted && execPromise) {
      await Promise.race([
        execPromise.catch(() => undefined),
        new Promise((r) => setTimeout(r, 120)),
      ]);
    }
    if (err instanceof HttpError) throw err;
    const e = err as Error;
    if (signal.aborted || e.name === 'AbortError' || e.name === 'TimeoutError') {
      throwAbortOrTimeout();
    }
    throw err;
  } finally {
    cleanup();
  }
}
