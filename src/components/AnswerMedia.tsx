import { useEffect, useRef, useState } from 'react';
import { Camera, ImagePlus, Network, Trash2, X } from 'lucide-react';
import { api } from '../lib/api';
import { RichContent } from './RichContent';
import { formatMermaidMarkdown } from '../shared/utils/mermaidUtils';
import { decodeAnswerImagesPayload, encodeAnswerImagesPayload } from '../features/handwriting/engine/geometry';

async function compressPhoto(file: File) {
  const image = new Image();
  image.src = URL.createObjectURL(file);
  try {
    await image.decode();
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error();
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.9, 0.75, 0.55]) {
      const data = canvas.toDataURL('image/jpeg', quality);
      if (data.startsWith('data:image/jpeg;') && data.length < 1400000) return data;
    }
    throw new Error();
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

interface PhotoProps {
  value?: string;
  onChange: (data: string) => void;
  disabled?: boolean;
  onBusy: (busy: boolean) => void;
  /** When paired with HandwritingAnswerBar, hide duplicate thumbnails (bar already renders all pages) */
  hideThumbnails?: boolean;
}

export function AnswerPhoto({ value, onChange, disabled, onBusy, hideThumbnails = false }: PhotoProps) {
  const camera = useRef<HTMLInputElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLDialogElement>(null);
  const [previewSrc, setPreviewSrc] = useState('');
  const [error, setError] = useState('');
  const images = decodeAnswerImagesPayload(value);

  async function choose(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setError('');
    onBusy(true);
    try {
      const data = await compressPhoto(file);
      if (input.isConnected) {
        const nextImages = [...images, data].slice(0, 6);
        onChange(encodeAnswerImagesPayload(nextImages));
      }
    } catch {
      setError('图片读取失败，请裁切后重试或选择 JPG、PNG 照片。');
    } finally {
      onBusy(false);
    }
  }

  const removeAt = (idx: number) => {
    const next = images.filter((_, i) => i !== idx);
    onChange(encodeAnswerImagesPayload(next));
  };

  const style = 'inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50';
  return (
    <div className="flex flex-wrap items-center gap-2 py-2">
      {!hideThumbnails && images.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {images.map((imgSrc, idx) => (
              <div key={idx} className="relative group">
                <button
                  type="button"
                  title={`放大第 ${idx + 1} 页答卷`}
                  onClick={() => {
                    setPreviewSrc(imgSrc);
                    preview.current?.showModal();
                  }}
                >
                  <img src={imgSrc} alt={`答卷图片 ${idx + 1}`} className="h-16 w-24 rounded border object-contain bg-white" />
                </button>
                {!disabled && (
                  <button
                    type="button"
                    title="移除此图"
                    onClick={() => removeAt(idx)}
                    className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-rose-600 text-white shadow hover:bg-rose-700"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            ))}
          </div>
          <dialog ref={preview} className="m-auto rounded-lg p-2 backdrop:bg-black/60" onClick={() => preview.current?.close()}>
            <button type="button" className="block p-2 text-sm">关闭预览</button>
            {previewSrc && <img src={previewSrc} alt="答卷原图" className="max-h-[80vh] max-w-[90vw]" />}
          </dialog>
        </>
      )}
      {(!disabled || images.length === 0) && (
        <>
          <input hidden ref={camera} type="file" accept="image/*" capture="environment" onChange={e => choose(e.currentTarget)} />
          <input hidden ref={album} type="file" accept="image/*" onChange={e => choose(e.currentTarget)} />
          <button type="button" className={style} disabled={disabled || images.length >= 6} onClick={() => camera.current?.click()}>
            <Camera size={16} />{images.length > 0 ? '追加拍照' : '拍照作答'}
          </button>
          <button type="button" className={style} disabled={disabled || images.length >= 6} onClick={() => album.current?.click()}>
            <ImagePlus size={16} />{images.length > 0 ? '追加图片' : '上传图片'}
          </button>
          {!hideThumbnails && images.length > 0 && (
            <button type="button" className={style} disabled={disabled} onClick={() => onChange('')}>
              <Trash2 size={15} />清空图片
            </button>
          )}
        </>
      )}
      {error && <span role="alert" className="text-xs text-red-600">{error}</span>}
    </div>
  );
}

export function ReferenceDiagram({ question }: { question: { id: string; referenceDiagramCode?: string; type: string } }) {
  const [code, setCode] = useState(question.referenceDiagramCode || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setCode(question.referenceDiagramCode || '');
    setError('');
  }, [question.id, question.referenceDiagramCode]);

  if (['single_choice', 'multiple_choice', 'true_false'].includes(question.type)) return null;
  async function draw() {
    setBusy(true);
    setError('');
    try {
      const data = await api.post<{ code: string }>(`/api/questions/${question.id}/diagram`, {});
      setCode(data.code);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const formattedDiagram = code ? formatMermaidMarkdown(code) : '';
  return <div className="py-2">
    <button type="button" disabled={busy} onClick={draw} className="inline-flex items-center gap-2 text-sm font-medium text-indigo-700 disabled:opacity-50">
      <Network size={16} />{busy ? '正在绘图…' : code ? '重新生成参考图' : 'AI 生成参考图'}
    </button>
    {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
    {formattedDiagram && <RichContent content={formattedDiagram} />}
  </div>;
}
