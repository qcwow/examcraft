/**
 * Isolated, race-free Mermaid v11 browser renderer.
 *
 * Key guarantees:
 * 1. `suppressErrorRendering: true` + `securityLevel: 'strict'` — Mermaid NEVER appends
 *    bomb error SVGs to `document.body`.
 * 2. Runs `mermaid.parse()` BEFORE `mermaid.render()` on ordered candidates
 *    (raw source first, conservative compatibility fallback second).
 * 3. Renders inside an isolated temporary off-screen container (`data-ec-mermaid-sandbox`)
 *    and ALWAYS cleans up that container + `#<id>` / `#d<id>` in `finally`.
 * 4. Serializes `mermaid.render()` calls to avoid Mermaid v11 internal global state races,
 *    supports AbortSignal cancellation, and caches valid SVGs in an LRU cache.
 */

import { buildMermaidParseCandidates } from './mermaidUtils';

type MermaidModule = typeof import('mermaid').default;

interface InFlightEntry {
  promise: Promise<RenderMermaidResult>;
  controller: AbortController;
  subscribers: number;
}

const MAX_SVG_CACHE_SIZE = 200;
const svgCache = new Map<string, string>();
const inFlightRenders = new Map<string, InFlightEntry>();

let mermaidPromise: Promise<MermaidModule> | null = null;
let renderSeq = 0;
let renderQueue: Promise<void> = Promise.resolve();

export interface RenderMermaidResult {
  svg: string;
  usedFallback: boolean;
  resolvedSource: string;
}

export class MermaidRenderError extends Error {
  readonly code: 'EMPTY' | 'SYNTAX_ERROR' | 'ABORTED' | 'RENDER_ERROR';
  constructor(
    message: string,
    code: 'EMPTY' | 'SYNTAX_ERROR' | 'ABORTED' | 'RENDER_ERROR' = 'RENDER_ERROR'
  ) {
    super(message);
    this.name = 'MermaidRenderError';
    this.code = code;
  }
}

export function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((mod) => {
        const m = mod.default;
        m.initialize({
          startOnLoad: false,
          theme: 'default',
          securityLevel: 'strict',
          suppressErrorRendering: true,
          flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis' },
          fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
        });
        if (typeof m.setParseErrorHandler === 'function') {
          m.setParseErrorHandler(() => {
            // Suppress Mermaid's global parseError callback; errors are handled locally per block
          });
        }
        return m;
      })
      .catch((err) => {
        mermaidPromise = null;
        throw err;
      });
  }
  return mermaidPromise;
}

export function sanitizeMermaidSvg(rawSvg: string): string {
  return rawSvg
    .replace(/style="max-width:[^"]*"/i, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|xlink:href)\s*=\s*["']\s*javascript:[^"']*["']/gi, '');
}

function isMermaidErrorSvg(svg: string): boolean {
  if (!svg || !svg.includes('<svg')) return true;
  return (
    /aria-roledescription\s*=\s*["']error["']/i.test(svg) ||
    /Syntax error in text/i.test(svg) ||
    /class\s*=\s*["'][^"']*error-icon/i.test(svg)
  );
}

function getCachedSvg(key: string): string | undefined {
  const hit = svgCache.get(key);
  if (hit !== undefined) {
    // Refresh LRU order
    svgCache.delete(key);
    svgCache.set(key, hit);
  }
  return hit;
}

function setCachedSvg(key: string, svg: string): void {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  } else if (svgCache.size >= MAX_SVG_CACHE_SIZE) {
    const oldestKey = svgCache.keys().next().value;
    if (oldestKey !== undefined) svgCache.delete(oldestKey);
  }
  svgCache.set(key, svg);
}

export function clearMermaidCache(): void {
  svgCache.clear();
}

export function getMermaidCacheSize(): number {
  return svgCache.size;
}

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(task, task);
  renderQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function createSandboxContainer(renderId: string): HTMLDivElement {
  const container = document.createElement('div');
  container.setAttribute('data-ec-mermaid-sandbox', renderId);
  container.setAttribute('aria-hidden', 'true');
  container.style.cssText =
    'position:fixed;left:-99999px;top:-99999px;width:2400px;height:2400px;overflow:hidden;visibility:hidden;pointer-events:none;z-index:-1;';
  document.body.appendChild(container);
  return container;
}

function cleanupMermaidDom(renderId: string, container: HTMLDivElement | null): void {
  try {
    container?.remove();
  } catch {
    // ignore
  }
  try {
    document.getElementById(renderId)?.remove();
    document.getElementById(`d${renderId}`)?.remove();
  } catch {
    // ignore
  }
}

export async function renderMermaidDiagram(
  rawCode: string,
  options: { signal?: AbortSignal; bypassCache?: boolean } = {}
): Promise<RenderMermaidResult> {
  const { signal, bypassCache = false } = options;

  if (signal?.aborted) {
    throw new MermaidRenderError('渲染已取消', 'ABORTED');
  }

  const candidates = buildMermaidParseCandidates(rawCode);
  if (candidates.length === 0) {
    throw new MermaidRenderError('图表内容为空', 'EMPTY');
  }

  const cacheKey = candidates[0];

  if (!bypassCache) {
    const cached = getCachedSvg(cacheKey);
    if (cached) {
      return { svg: cached, usedFallback: false, resolvedSource: cacheKey };
    }
    const existing = inFlightRenders.get(cacheKey);
    if (existing) {
      existing.subscribers += 1;
      const onCallerAbort = () => {
        existing.subscribers -= 1;
        if (existing.subscribers <= 0) {
          existing.controller.abort();
        }
      };
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      try {
        const res = await existing.promise;
        if (signal?.aborted) {
          throw new MermaidRenderError('渲染已取消', 'ABORTED');
        }
        return res;
      } finally {
        signal?.removeEventListener('abort', onCallerAbort);
      }
    }
  } else {
    svgCache.delete(cacheKey);
  }

  const sharedController = new AbortController();
  const entry: InFlightEntry = {
    promise: null as unknown as Promise<RenderMermaidResult>,
    controller: sharedController,
    subscribers: 1,
  };

  const onInitialAbort = () => {
    entry.subscribers -= 1;
    if (entry.subscribers <= 0) {
      entry.controller.abort();
    }
  };
  signal?.addEventListener('abort', onInitialAbort, { once: true });

  const workPromise = enqueueRender<RenderMermaidResult>(async () => {
    if (sharedController.signal.aborted) {
      throw new MermaidRenderError('渲染已取消', 'ABORTED');
    }

    if (!bypassCache) {
      const cached = getCachedSvg(cacheKey);
      if (cached) {
        return { svg: cached, usedFallback: false, resolvedSource: cacheKey };
      }
    }

    const m = await loadMermaid();

    if (sharedController.signal.aborted) {
      throw new MermaidRenderError('渲染已取消', 'ABORTED');
    }

    // Step 1: Pre-validate syntax with mermaid.parse() BEFORE creating any DOM
    let validCode: string | null = null;
    let usedFallback = false;
    let lastParseError: unknown = null;

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      try {
        const parsed = await m.parse(cand, { suppressErrors: true });
        if (parsed !== false) {
          validCode = cand;
          usedFallback = i > 0;
          break;
        }
      } catch (err) {
        lastParseError = err;
      }
    }

    if (!validCode) {
      const msg =
        lastParseError instanceof Error && lastParseError.message
          ? lastParseError.message
          : 'Mermaid 语法校验未通过';
      throw new MermaidRenderError(msg, 'SYNTAX_ERROR');
    }

    if (sharedController.signal.aborted) {
      throw new MermaidRenderError('渲染已取消', 'ABORTED');
    }

    // Step 2: Render inside an isolated temporary container with guaranteed finally cleanup
    renderSeq += 1;
    const renderId = `ec-mmd-${renderSeq}`;
    let container: HTMLDivElement | null = null;

    try {
      container = createSandboxContainer(renderId);
      const rendered = await m.render(renderId, validCode, container);
      const rawSvg = rendered?.svg || '';

      if (isMermaidErrorSvg(rawSvg)) {
        throw new MermaidRenderError('图表渲染返回了错误内容', 'SYNTAX_ERROR');
      }

      const cleanSvg = sanitizeMermaidSvg(rawSvg);
      setCachedSvg(cacheKey, cleanSvg);

      return {
        svg: cleanSvg,
        usedFallback,
        resolvedSource: validCode,
      };
    } catch (err) {
      if (err instanceof MermaidRenderError) throw err;
      const msg = err instanceof Error && err.message ? err.message : '图表渲染失败';
      throw new MermaidRenderError(msg, 'RENDER_ERROR');
    } finally {
      cleanupMermaidDom(renderId, container);
    }
  });

  entry.promise = workPromise;
  if (!bypassCache) {
    inFlightRenders.set(cacheKey, entry);
  }

  try {
    const res = await workPromise;
    if (signal?.aborted) {
      throw new MermaidRenderError('渲染已取消', 'ABORTED');
    }
    return res;
  } finally {
    signal?.removeEventListener('abort', onInitialAbort);
    if (inFlightRenders.get(cacheKey) === entry) {
      inFlightRenders.delete(cacheKey);
    }
  }
}
