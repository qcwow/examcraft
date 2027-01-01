import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Loader2,
  Maximize2,
  Move,
  RefreshCw,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { preprocessMarkdownForRichContent } from '../shared/utils/mermaidUtils';
import { MermaidRenderError, renderMermaidDiagram } from '../shared/utils/mermaidRenderer';

/**
 * Safely extract plain text from ReactMarkdown code children even if wrapped in elements.
 */
function extractReactText(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractReactText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractReactText(node.props?.children);
  }
  return '';
}

const MermaidStreamingPlaceholder: React.FC = React.memo(() => (
  <div
    data-testid="mermaid-streaming-placeholder"
    className="my-3 flex items-center gap-2.5 rounded-xl border border-indigo-200/80 bg-indigo-50/60 px-3.5 py-3 text-xs text-indigo-700"
  >
    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-500" />
    <div className="min-w-0">
      <div className="font-semibold">图表生成中…</div>
      <div className="text-[11px] text-indigo-600/80">待图表代码块输出完成后自动渲染</div>
    </div>
  </div>
));
MermaidStreamingPlaceholder.displayName = 'MermaidStreamingPlaceholder';

interface MermaidErrorBoundaryProps {
  rawCode: string;
  children: React.ReactNode;
}
interface MermaidErrorBoundaryState {
  hasError: boolean;
}

class MermaidErrorBoundary extends React.Component<MermaidErrorBoundaryProps, MermaidErrorBoundaryState> {
  state: MermaidErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): MermaidErrorBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: MermaidErrorBoundaryProps) {
    if (prevProps.rawCode !== this.props.rawCode && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          data-testid="mermaid-error-fallback"
          className="my-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600"
        >
          <div className="flex items-center gap-1.5 font-semibold text-slate-700">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-500" />
            <span>图表暂时无法显示</span>
          </div>
          <pre className="mt-2 max-h-56 overflow-auto rounded-lg border border-slate-200 bg-white p-2.5 font-mono text-[11px] text-slate-700 whitespace-pre-wrap">
            {this.props.rawCode}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}

interface MermaidBlockProps {
  code: string;
  debounceMs?: number;
}

const MermaidBlockInner: React.FC<MermaidBlockProps> = ({ code, debounceMs = 0 }) => {
  const [debouncedCode, setDebouncedCode] = useState<string>(code);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [svg, setSvg] = useState<string>('');
  const [showSource, setShowSource] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [retrySeq, setRetrySeq] = useState<number>(0);

  const [inlineScale, setInlineScale] = useState<number>(1);
  const [fullscreen, setFullscreen] = useState<boolean>(false);

  // Fullscreen pan & zoom state
  const [modalScale, setModalScale] = useState<number>(1.35);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const draggingRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });

  useEffect(() => {
    if (debounceMs <= 0) {
      setDebouncedCode(code);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedCode(code);
    }, debounceMs);
    return () => window.clearTimeout(timer);
  }, [code, debounceMs]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const bypassCache = retrySeq > 0;

    setStatus('loading');

    renderMermaidDiagram(debouncedCode, {
      signal: controller.signal,
      bypassCache,
    })
      .then((res) => {
        if (!active || controller.signal.aborted) return;
        setSvg(res.svg);
        setStatus('ready');
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        if (err instanceof MermaidRenderError && err.code === 'ABORTED') return;
        setSvg('');
        setStatus('error');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [debouncedCode, retrySeq]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  const handleCopySource = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Fallback for restricted clipboard contexts
      try {
        const ta = document.createElement('textarea');
        ta.value = code;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      } catch {
        // ignore
      }
    }
  }, [code]);

  const handleRetry = useCallback(() => {
    setRetrySeq((n) => n + 1);
  }, []);

  const handleDownloadSvg = useCallback(() => {
    if (!svg) return;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `知识脉络图-${Date.now()}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  }, [svg]);

  const openFullscreen = useCallback(() => {
    setModalScale(1.35);
    setOffset({ x: 0, y: 0 });
    setFullscreen(true);
  }, []);

  if (status === 'error') {
    return (
      <div
        data-testid="mermaid-error-fallback"
        className="my-3 rounded-xl border border-slate-200 bg-slate-50/90 p-3.5 text-xs text-slate-600"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-500" />
            <span className="font-semibold text-slate-700">图表暂时无法显示</span>
          </div>
          <div className="no-print flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowSource((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
            >
              {showSource ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              {showSource ? '收起源码' : '展开源码'}
            </button>
            <button
              type="button"
              onClick={() => void handleCopySource()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? '已复制' : '复制源码'}
            </button>
            <button
              type="button"
              onClick={handleRetry}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100"
            >
              <RefreshCw className="h-3 w-3" />
              重新渲染
            </button>
          </div>
        </div>
        {showSource && (
          <pre className="mt-2.5 max-h-64 overflow-auto rounded-lg border border-slate-200 bg-white p-2.5 font-mono text-[11px] leading-relaxed text-slate-700 whitespace-pre-wrap">
            {code}
          </pre>
        )}
      </div>
    );
  }

  if (status === 'loading' || !svg) {
    return (
      <div
        data-testid="mermaid-loading-placeholder"
        className="my-3 flex items-center gap-2 rounded-xl border border-slate-200/80 bg-slate-50 px-3.5 py-3 text-xs text-slate-500"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" />
        <span>正在渲染图示…</span>
      </div>
    );
  }

  return (
    <>
      <div
        data-testid="mermaid-rendered-card"
        className="my-4 rounded-2xl border border-slate-200 bg-white shadow-xs overflow-hidden"
      >
        {/* Toolbar */}
        <div className="no-print flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/90 px-3 py-2">
          <span className="text-[11px] sm:text-xs font-semibold text-slate-600">
            图示（可滑动查看，点击全屏放大拖拽）
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setInlineScale((s) => Math.max(0.5, Number((s - 0.2).toFixed(2))))}
              className="rounded-md p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
              title="缩小"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="text-[11px] font-mono text-slate-500 w-10 text-center">
              {Math.round(inlineScale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setInlineScale((s) => Math.min(2.5, Number((s + 0.2).toFixed(2))))}
              className="rounded-md p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
              title="放大"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleDownloadSvg}
              className="rounded-md p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
              title="下载高清 SVG 大图"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={openFullscreen}
              className="ml-1 inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
            >
              <Maximize2 className="h-3 w-3" /> 全屏放大
            </button>
          </div>
        </div>

        {/* Scrollable Inline Viewport */}
        <div
          onClick={openFullscreen}
          className="cursor-zoom-in overflow-auto p-4 sm:p-5 bg-white max-h-[460px] w-full"
          title="点击全屏放大查看"
        >
          <div
            className="inline-block min-w-0 max-w-full origin-top-left transition-transform duration-150 [&_svg]:max-w-full [&_svg]:h-auto"
            style={{ transform: `scale(${inlineScale})` }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>

      {/* Fullscreen Interactive Zoom + Pan Lightbox */}
      {fullscreen && (
        <div className="fixed inset-0 z-50 flex flex-col bg-slate-900/85 backdrop-blur-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-700 bg-slate-900 px-4 sm:px-5 py-3 text-white">
            <div className="flex items-center gap-2 text-sm font-bold">
              <Move className="h-4 w-4 text-indigo-400" />
              <span>知识脉络图 · 全屏交互查看</span>
              <span className="text-xs font-normal text-slate-400 hidden sm:inline">
                （鼠标滚轮缩放 · 拖拽平移 · ESC 退出）
              </span>
            </div>
            <div className="flex items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={() => setModalScale((s) => Math.max(0.4, Number((s - 0.25).toFixed(2))))}
                className="rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs hover:bg-slate-700"
                title="缩小"
              >
                <ZoomOut className="h-4 w-4" />
              </button>
              <span className="w-12 text-center font-mono text-xs">{Math.round(modalScale * 100)}%</span>
              <button
                type="button"
                onClick={() => setModalScale((s) => Math.min(4, Number((s + 0.25).toFixed(2))))}
                className="rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs hover:bg-slate-700"
                title="放大"
              >
                <ZoomIn className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setModalScale(1.35);
                  setOffset({ x: 0, y: 0 });
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs hover:bg-slate-700"
                title="复位视图"
              >
                <RotateCcw className="h-3.5 w-3.5" /> 复位
              </button>
              <button
                type="button"
                onClick={handleDownloadSvg}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold hover:bg-indigo-500"
              >
                <Download className="h-3.5 w-3.5" /> 下载 SVG
              </button>
              <button
                type="button"
                onClick={() => setFullscreen(false)}
                className="rounded-lg bg-slate-800 p-1.5 text-slate-300 hover:bg-rose-600 hover:text-white"
                title="关闭"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          <div
            className="flex-1 overflow-hidden bg-white relative cursor-grab active:cursor-grabbing select-none touch-none flex items-center justify-center"
            onWheel={(e) => {
              e.preventDefault();
              const delta = e.deltaY < 0 ? 0.15 : -0.15;
              setModalScale((s) => Math.max(0.4, Math.min(4, Number((s + delta).toFixed(2)))));
            }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture?.(e.pointerId);
              draggingRef.current = {
                active: true,
                startX: e.clientX,
                startY: e.clientY,
                origX: offset.x,
                origY: offset.y,
              };
            }}
            onPointerMove={(e) => {
              if (!draggingRef.current.active) return;
              setOffset({
                x: draggingRef.current.origX + (e.clientX - draggingRef.current.startX),
                y: draggingRef.current.origY + (e.clientY - draggingRef.current.startY),
              });
            }}
            onPointerUp={() => {
              draggingRef.current.active = false;
            }}
            onPointerCancel={() => {
              draggingRef.current.active = false;
            }}
          >
            <div
              style={{
                transform: `translate(${offset.x}px, ${offset.y}px) scale(${modalScale})`,
                transformOrigin: 'center center',
              }}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          </div>
        </div>
      )}
    </>
  );
};

const MermaidBlock: React.FC<MermaidBlockProps> = React.memo(({ code, debounceMs = 0 }) => (
  <MermaidErrorBoundary rawCode={code}>
    <MermaidBlockInner code={code} debounceMs={debounceMs} />
  </MermaidErrorBoundary>
));
MermaidBlock.displayName = 'MermaidBlock';

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: Parameters<typeof ReactMarkdown>[0]['rehypePlugins'] = [
  rehypeKatex,
  [rehypeHighlight, { plainText: ['mermaid', 'mermaid-streaming'], ignoreMissing: true }],
];

interface RichContentProps {
  content: string;
  className?: string;
  /**
   * Set true while AI content is actively streaming (or live editing) so unclosed
   * ```mermaid fenced blocks render a lightweight "图表生成中" placeholder instead
   * of repeatedly firing Mermaid parse/render on partial tokens.
   */
  streaming?: boolean;
  /**
   * Optional debounce (ms) for Mermaid re-renders in live editor previews.
   */
  debounceMermaidMs?: number;
}

export const RichContent: React.FC<RichContentProps> = React.memo(
  ({ content, className = '', streaming = false, debounceMermaidMs = 0 }) => {
    const normalized = useMemo(
      () => preprocessMarkdownForRichContent(content, { streaming }).markdown,
      [content, streaming]
    );

    const components = useMemo<NonNullable<Parameters<typeof ReactMarkdown>[0]['components']>>(
      () => ({
        table({ children, ...props }) {
          return (
            <div className="my-3 w-full overflow-x-auto">
              <table className="w-full" {...props}>
                {children}
              </table>
            </div>
          );
        },
        img({ src, alt, ...props }) {
          if (!src) return null;
          return (
            <span className="my-2.5 block print:break-inside-avoid">
              <img
                src={src}
                alt={alt || '教材/题目原图'}
                loading="lazy"
                className="max-h-[460px] w-auto max-w-full rounded-xl border border-slate-200 bg-white p-1 shadow-xs object-contain"
                {...props}
              />
              {alt && alt !== '教材/题目原图' && (
                <span className="mt-1 block text-center text-[11px] text-slate-500">{alt}</span>
              )}
            </span>
          );
        },
        pre({ children, ...props }) {
          // Unwrap <pre> when rendering a Mermaid diagram so it doesn't get trapped inside a dark code box
          const child = React.Children.toArray(children)[0] as
            | React.ReactElement<{ className?: string; children?: React.ReactNode }>
            | undefined;
          const childClass = child && typeof child === 'object' ? child.props?.className || '' : '';
          if (/\blanguage-mermaid-streaming\b/.test(childClass)) {
            return <MermaidStreamingPlaceholder />;
          }
          if (/\blanguage-mermaid\b/.test(childClass)) {
            const raw = extractReactText(child?.props?.children).replace(/\n$/, '');
            return <MermaidBlock code={raw} debounceMs={debounceMermaidMs} />;
          }
          return <pre {...props}>{children}</pre>;
        },
        code({ className: codeClass, children, ...props }) {
          const match = /\blanguage-([\w-]+)\b/.exec(codeClass || '');
          const lang = match?.[1];
          if (lang === 'mermaid-streaming') {
            return <MermaidStreamingPlaceholder />;
          }
          if (lang === 'mermaid') {
            const raw = extractReactText(children).replace(/\n$/, '');
            return <MermaidBlock code={raw} debounceMs={debounceMermaidMs} />;
          }
          return (
            <code className={codeClass} {...props}>
              {children}
            </code>
          );
        },
      }),
      [debounceMermaidMs]
    );

    return (
      <div className={`markdown-body w-full min-w-0 max-w-none ${className}`}>
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          components={components}
        >
          {normalized}
        </ReactMarkdown>
      </div>
    );
  }
);
RichContent.displayName = 'RichContent';
