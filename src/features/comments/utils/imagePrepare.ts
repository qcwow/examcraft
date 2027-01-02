export interface PreparedCommentImage {
  imageDataUrl: string;
  thumbDataUrl: string;
  width: number;
  height: number;
}

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_ORIGINAL_DIM = 1800;
const MAX_THUMB_DIM = 420;

async function decodeImage(blob: Blob): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // fall through
    }
  }
  const url = URL.createObjectURL(blob);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('无法解析该图片文件'));
    el.src = url;
  });
  return {
    source: img,
    width: img.naturalWidth,
    height: img.naturalHeight,
    release: () => URL.revokeObjectURL(url),
  };
}

function renderScaled(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  maxDim: number,
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp',
  quality: number
): { dataUrl: string; width: number; height: number } {
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH, 1));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器画布初始化失败');
  if (mimeType === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(source, 0, 0, width, height);
  return {
    dataUrl: canvas.toDataURL(mimeType, quality),
    width,
    height,
  };
}

export async function prepareCommentImageBlob(
  blob: Blob,
  options?: { preferPng?: boolean }
): Promise<PreparedCommentImage> {
  if (blob.size > 12 * 1024 * 1024) {
    throw new Error('单张图片不能超过 12MB');
  }
  if (blob.type && !ALLOWED_IMAGE_TYPES.has(blob.type)) {
    throw new Error('仅支持 JPG、PNG、WebP 图片格式');
  }
  const decoded = await decodeImage(blob);
  try {
    const usePng = options?.preferPng || (blob.type === 'image/png' && blob.size <= 1.5 * 1024 * 1024);
    const outMime: 'image/jpeg' | 'image/png' = usePng ? 'image/png' : 'image/jpeg';
    const main = renderScaled(decoded.source, decoded.width, decoded.height, MAX_ORIGINAL_DIM, outMime, 0.86);
    const thumb = renderScaled(
      decoded.source,
      decoded.width,
      decoded.height,
      MAX_THUMB_DIM,
      usePng ? 'image/png' : 'image/jpeg',
      0.78
    );
    return {
      imageDataUrl: main.dataUrl,
      thumbDataUrl: thumb.dataUrl,
      width: main.width,
      height: main.height,
    };
  } finally {
    decoded.release();
  }
}

export async function prepareCommentImageDataUrl(dataUrl: string): Promise<PreparedCommentImage> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return prepareCommentImageBlob(blob, { preferPng: true });
}

export function formatRelativeCommentTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const d = new Date(ts);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
