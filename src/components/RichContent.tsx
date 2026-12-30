import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import { ZoomIn, ZoomOut, Maximize2, RotateCcw, Download, X, Move } from 'lucide-react';

let mermaidPromise: Promise<typeof import('mermaid').default> | null = null;
function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => {
      const m = mod.default;
      m.initialize({
        startOnLoad: false,
        theme: 'default',
        securityLevel: 'strict',
        flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis' },
        fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
      });
      return m;
    });
  }
  return mermaidPromise;
}

function sanitizeMermaidSvg(rawSvg: string): string {
  return rawSvg
    .replace(/style="max-width:[^"]*"/i, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|xlink:href)\s*=\s*["']\s*javascript:[^"']*["']/gi, '');
}

const MermaidBlock: React.FC<{ code: string }> = ({ code }) => {
  const uniqueId = useId().replace(/:/g, '');
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [inlineScale, setInlineScale] = useState<number>(1);
  const [fullscreen, setFullscreen] = useState<boolean>(false);

  // Fullscreen pan & zoom state
  const [modalScale, setModalScale] = useState<number>(1.35);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const draggingRef = useRef<{ active: boolean; startX: number; startY: number; origX: number; origY: number }>({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });

  useEffect(() => {
    let cancelled = false;
    loadMermaid()
      .then((m) => m.render(`mmd-${uniqueId}`, code))
      .then((res) => {
        if (!cancelled) {
          setSvg(sanitizeMermaidSvg(res.svg));
          setError('');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError((err as Error).message || '图表渲染失败');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [code, uniqueId]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  const handleDownloadSvg = () => {
    if (!svg) return;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `知识脉络图-${Date.now()}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const openFullscreen = () => {
    setModalScale(1.35);
    setOffset({ x: 0, y: 0 });
    setFullscreen(true);
  };

  if (error) {
    return (
      <div className="my-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
        <div className="font-medium mb-1">流程图源码（Mermaid 语法未能渲染）：</div>
        <pre className="whitespace-pre-wrap text-slate-700 bg-white/80 p-2 rounded">{code}</pre>
      </div>
    );
  }

  if (!svg) {
    return <div className="my-3 rounded-lg bg-slate-100 p-4 text-xs text-slate-500">正在渲染知识脉络图...</div>;
  }

  return (
    <>
      <div className="my-4 rounded-2xl border border-slate-200 bg-white shadow-xs overflow-hidden">
        {/* Toolbar */}
        <div className="no-print flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/90 px-3.5 py-2">
          <span className="text-xs font-semibold text-slate-600">
            图示（可左右滑动，点击图片全屏放大拖拽）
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
          className="cursor-zoom-in overflow-auto p-5 bg-white max-h-[460px]"
          title="点击全屏放大查看"
        >
          <div
            className="inline-block origin-top-left transition-transform duration-150"
            style={{ transform: `scale(${inlineScale})` }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>

      {/* Fullscreen Interactive Zoom + Pan Lightbox */}
      {fullscreen && (
        <div className="fixed inset-0 z-50 flex flex-col bg-slate-900/85 backdrop-blur-xs">
          <div className="flex items-center justify-between border-b border-slate-700 bg-slate-900 px-5 py-3 text-white">
            <div className="flex items-center gap-2 text-sm font-bold">
              <Move className="h-4 w-4 text-indigo-400" />
              <span>知识脉络图 · 全屏交互查看</span>
              <span className="text-xs font-normal text-slate-400 hidden sm:inline">
                （鼠标滚轮缩放 · 按住左键拖拽平移 · ESC 退出）
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setModalScale((s) => Math.max(0.4, Number((s - 0.25).toFixed(2))))}
                className="rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs hover:bg-slate-700"
              >
                <ZoomOut className="h-4 w-4" />
              </button>
              <span className="w-12 text-center font-mono text-xs">{Math.round(modalScale * 100)}%</span>
              <button
                type="button"
                onClick={() => setModalScale((s) => Math.min(4, Number((s + 0.25).toFixed(2))))}
                className="rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs hover:bg-slate-700"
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
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          <div
            className="flex-1 overflow-hidden bg-white relative cursor-grab active:cursor-grabbing select-none flex items-center justify-center"
            onWheel={(e) => {
              e.preventDefault();
              const delta = e.deltaY < 0 ? 0.15 : -0.15;
              setModalScale((s) => Math.max(0.4, Math.min(4, Number((s + delta).toFixed(2)))));
            }}
            onMouseDown={(e) => {
              draggingRef.current = {
                active: true,
                startX: e.clientX,
                startY: e.clientY,
                origX: offset.x,
                origY: offset.y,
              };
            }}
            onMouseMove={(e) => {
              if (!draggingRef.current.active) return;
              setOffset({
                x: draggingRef.current.origX + (e.clientX - draggingRef.current.startX),
                y: draggingRef.current.origY + (e.clientY - draggingRef.current.startY),
              });
            }}
            onMouseUp={() => {
              draggingRef.current.active = false;
            }}
            onMouseLeave={() => {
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

/**
 * Normalize LaTeX delimiters \(...\) and \[...\] into $...$ and $$...$$ so remark-math renders them reliably.
 */
function normalizeMathDelimiters(text: string): string {
  if (!text) return '';
  return text
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => `$$\n${inner.trim()}\n$$`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => `$${inner.trim()}$`);
}

interface RichContentProps {
  content: string;
  className?: string;
}

export const RichContent: React.FC<RichContentProps> = React.memo(({ content, className = '' }) => {
  const normalized = useMemo(() => normalizeMathDelimiters(content), [content]);

  return (
    <div className={`markdown-body ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex, rehypeHighlight]}
        components={{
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
            const child = React.Children.toArray(children)[0] as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;
            if (child && typeof child === 'object' && child.props?.className && /language-mermaid/.test(child.props.className)) {
              const raw = String(child.props.children || '').replace(/\n$/, '');
              return <MermaidBlock code={raw} />;
            }
            return <pre {...props}>{children}</pre>;
          },
          code({ className: codeClass, children, ...props }) {
            const match = /language-(\w+)/.exec(codeClass || '');
            const lang = match?.[1];
            const raw = String(children).replace(/\n$/, '');

            if (lang === 'mermaid') {
              return <MermaidBlock code={raw} />;
            }

            return (
              <code className={codeClass} {...props}>
                {children}
              </code>
            );
          },
        }}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
});
