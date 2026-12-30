let authEpoch = 0;
const inFlightControllers = new Set<AbortController>();
let authExpiredListener: (() => void) | null = null;
let adminMismatchListener: (() => void) | null = null;

export function setAuthExpiredListener(fn: (() => void) | null): void {
  authExpiredListener = fn;
}

export function setAdminMismatchListener(fn: (() => void) | null): void {
  adminMismatchListener = fn;
}

export function getAuthEpoch(): number {
  return authEpoch;
}

/**
 * Bump the auth epoch and abort all in-flight API requests.
 * Must be called on logout, login, or cross-tab account switch so stale responses
 * from a previous user can NEVER overwrite the new user's UI state.
 */
export function resetAuthSessionEpoch(): number {
  authEpoch += 1;
  for (const ctrl of Array.from(inFlightControllers)) {
    try {
      ctrl.abort(new DOMException('Account session changed', 'AbortError'));
    } catch {
      // ignore
    }
  }
  inFlightControllers.clear();
  return authEpoch;
}

export class StaleSessionError extends Error {
  constructor() {
    super('会话已切换，已取消过期请求');
    this.name = 'StaleSessionError';
  }
}

export class ApiHttpError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly payload?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, payload?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const startEpoch = authEpoch;
  const ctrl = new AbortController();
  inFlightControllers.add(ctrl);

  const externalSignal = options?.signal;
  const onExternalAbort = () => ctrl.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      inFlightControllers.delete(ctrl);
      throw new DOMException('Request aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(url, {
      ...options,
      signal: ctrl.signal,
      headers: {
        ...(options?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...(options?.headers || {}),
      },
    });

    if (startEpoch !== authEpoch) {
      throw new StaleSessionError();
    }

    if (!res.ok) {
      let msg = `请求失败 (${res.status})`;
      let code: string | undefined;
      let data: Record<string, unknown> | undefined;
      try {
        data = (await res.json()) as Record<string, unknown>;
        if (typeof data.error === 'string' && data.error) msg = data.error;
        if (typeof data.code === 'string') code = data.code;
        if (res.status === 401 && data.authRequired && !url.includes('/api/auth/')) {
          authExpiredListener?.();
        }
        if (res.status === 403 && data.code === 'ADMIN_REQUIRED') {
          adminMismatchListener?.();
        }
      } catch {
        const text = await res.text().catch(() => '');
        if (text) msg = text.slice(0, 200);
      }
      throw new ApiHttpError(res.status, msg, code, data);
    }

    const json = (await res.json()) as T;
    if (startEpoch !== authEpoch) {
      throw new StaleSessionError();
    }
    return json;
  } catch (err) {
    if (startEpoch !== authEpoch) {
      throw new StaleSessionError();
    }
    throw err;
  } finally {
    inFlightControllers.delete(ctrl);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export const api = {
  get: <T>(url: string, options?: RequestInit) => request<T>(url, options),
  post: <T>(url: string, body?: unknown, options?: RequestInit) =>
    request<T>(url, {
      ...options,
      method: 'POST',
      body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
    }),
  put: <T>(url: string, body?: unknown, options?: RequestInit) =>
    request<T>(url, {
      ...options,
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  patch: <T>(url: string, body?: unknown, options?: RequestInit) =>
    request<T>(url, {
      ...options,
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  delete: <T>(url: string, options?: RequestInit) => request<T>(url, { ...options, method: 'DELETE' }),
};

export interface StreamSSEHandlers {
  onDelta: (chunk: string) => void;
  onDone?: (fullText: string) => void;
  onAborted?: (partialText: string) => void;
  onError?: (err: string, partialText?: string) => void;
  onEvent?: (evt: { type: string; content?: string; error?: string; meta?: Record<string, unknown> }) => void;
  signal?: AbortSignal;
}

/**
 * Consume a POST SSE stream with explicit distinction between:
 * - normal completion (`done`)
 * - user cancellation (`aborted` / AbortSignal)
 * - unexpected network/EOF drop (preserves partial content + triggers onError)
 * - server/upstream error (`error`)
 * Automatically cancels and ignores chunks if the logged-in account changes mid-stream.
 */
export async function streamSSE(
  url: string,
  body: Record<string, unknown>,
  handlers: StreamSSEHandlers
): Promise<{ status: 'done' | 'aborted' | 'error'; text: string }> {
  const startEpoch = authEpoch;
  const ctrl = new AbortController();
  inFlightControllers.add(ctrl);

  const externalSignal = handlers.signal;
  const onExternalAbort = () => ctrl.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      inFlightControllers.delete(ctrl);
      handlers.onAborted?.('');
      return { status: 'aborted', text: '' };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let accumulated = '';
  let terminalState: 'done' | 'aborted' | 'error' | null = null;

  const processPart = (part: string) => {
    const line = part
      .split('\n')
      .find((l) => l.startsWith('data:'));
    if (!line) return;
    const jsonStr = line.slice(5).trim();
    if (!jsonStr) return;
    try {
      const evt = JSON.parse(jsonStr) as {
        type: string;
        content?: string;
        error?: string;
        partialContent?: string;
        meta?: Record<string, unknown>;
      };
      if (startEpoch !== authEpoch) return;
      handlers.onEvent?.(evt);
      if (evt.type === 'delta' && evt.content) {
        accumulated += evt.content;
        handlers.onDelta(evt.content);
      } else if (evt.type === 'done') {
        terminalState = 'done';
        const finalText = evt.content || accumulated;
        accumulated = finalText;
        handlers.onDone?.(finalText);
      } else if (evt.type === 'aborted') {
        terminalState = 'aborted';
        const finalText = evt.content || accumulated;
        accumulated = finalText;
        handlers.onAborted?.(finalText);
      } else if (evt.type === 'error') {
        terminalState = 'error';
        handlers.onError?.(evt.error || '生成中断', evt.partialContent ?? accumulated);
      }
    } catch {
      // ignore malformed SSE chunk
    }
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });

    if (startEpoch !== authEpoch) {
      return { status: 'aborted', text: '' };
    }

    if (!res.ok || !res.body) {
      let msg = `流式请求失败 (${res.status})`;
      try {
        const err = (await res.json()) as { error?: string; authRequired?: boolean };
        if (err.error) msg = err.error;
        if (res.status === 401 && err.authRequired) {
          authExpiredListener?.();
        }
      } catch {
        // ignore
      }
      handlers.onError?.(msg, '');
      throw new Error(msg);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (startEpoch !== authEpoch) {
        await reader.cancel().catch(() => {});
        return { status: 'aborted', text: '' };
      }
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';
      for (const part of parts) {
        processPart(part);
      }
    }

    if (buffer.trim()) {
      processPart(buffer);
    }

    if (startEpoch !== authEpoch) {
      return { status: 'aborted', text: '' };
    }

    if (terminalState === null) {
      // Stream ended without explicit `done` or `aborted` -> network drop / premature EOF
      const msg = accumulated
        ? '流式连接意外中断，已保留目前已生成的内容，可点击重试继续。'
        : '流式连接意外中断，未收到有效响应，请重试。';
      handlers.onError?.(msg, accumulated);
      return { status: 'error', text: accumulated };
    }

    return { status: terminalState, text: accumulated };
  } catch (err) {
    if (startEpoch !== authEpoch) {
      return { status: 'aborted', text: '' };
    }
    const e = err as Error;
    if (ctrl.signal.aborted || e.name === 'AbortError') {
      if (terminalState === null) {
        handlers.onAborted?.(accumulated);
      }
      return { status: 'aborted', text: accumulated };
    }
    if (terminalState === null) {
      handlers.onError?.(e.message || '网络连接异常', accumulated);
    }
    return { status: 'error', text: accumulated };
  } finally {
    inFlightControllers.delete(ctrl);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
