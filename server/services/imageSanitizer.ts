import { HttpError } from './permissions.ts';

export interface ValidatedImageBuffer {
  buffer: Buffer;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
}

/**
 * Validates actual image magic bytes (never trusting client Content-Type or file extension!)
 * and strips EXIF/GPS/APP1/COM metadata from JPEG buffers in pure Node.js.
 */
export function validateAndSanitizeImageBuffer(
  rawBuffer: Buffer,
  maxBytes: number
): ValidatedImageBuffer {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 12) {
    throw new HttpError(400, '图片文件无效或为空', 'INVALID_IMAGE');
  }
  if (rawBuffer.length > maxBytes) {
    throw new HttpError(
      413,
      `图片体积超过限制（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）`,
      'IMAGE_TOO_LARGE'
    );
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    rawBuffer[0] === 0x89 &&
    rawBuffer[1] === 0x50 &&
    rawBuffer[2] === 0x4e &&
    rawBuffer[3] === 0x47 &&
    rawBuffer[4] === 0x0d &&
    rawBuffer[5] === 0x0a &&
    rawBuffer[6] === 0x1a &&
    rawBuffer[7] === 0x0a
  ) {
    return { buffer: stripPngTextChunks(rawBuffer), mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (rawBuffer[0] === 0xff && rawBuffer[1] === 0xd8 && rawBuffer[2] === 0xff) {
    return { buffer: stripJpegMetadata(rawBuffer), mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // WebP: RIFF....WEBP
  if (
    rawBuffer[0] === 0x52 &&
    rawBuffer[1] === 0x49 &&
    rawBuffer[2] === 0x46 &&
    rawBuffer[3] === 0x46 &&
    rawBuffer[8] === 0x57 &&
    rawBuffer[9] === 0x45 &&
    rawBuffer[10] === 0x42 &&
    rawBuffer[11] === 0x50
  ) {
    return { buffer: rawBuffer, mimeType: 'image/webp', ext: 'webp' };
  }

  throw new HttpError(400, '仅支持 JPEG、PNG 或 WebP 格式图片', 'UNSUPPORTED_IMAGE_FORMAT');
}

/**
 * Strips EXIF/GPS (APP1 0xFFE1), ICC/Adobe/XMP APP2..APP15, and COM (0xFFFE) segments from JPEG
 * while keeping JFIF APP0 (0xFFE0) and all image scan data intact.
 */
function stripJpegMetadata(buf: Buffer): Buffer {
  const chunks: Buffer[] = [buf.subarray(0, 2)]; // SOI FF D8
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    // Skip padding 0xFF bytes
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;

    // SOS (Start of Scan, 0xDA) or EOI (0xD9): copy remainder verbatim
    if (marker === 0xda || marker === 0xd9) {
      chunks.push(Buffer.from([0xff, marker]));
      chunks.push(buf.subarray(offset));
      return Buffer.concat(chunks);
    }

    // Standalone markers (RST0..RST7, TEM)
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      chunks.push(Buffer.from([0xff, marker]));
      continue;
    }

    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;

    const isExifOrComment = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!isExifOrComment) {
      chunks.push(Buffer.from([0xff, marker]));
      chunks.push(buf.subarray(offset, offset + segLen));
    }
    offset += segLen;
  }
  return buf;
}

/**
 * Strips PNG eXIf, tEXt, zTXt, and iTXt metadata chunks while keeping IHDR, PLTE, tRNS, IDAT, IEND intact.
 */
function stripPngTextChunks(buf: Buffer): Buffer {
  const out: Buffer[] = [buf.subarray(0, 8)];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const total = 12 + length;
    if (offset + total > buf.length) return buf;
    if (type !== 'eXIf' && type !== 'tEXt' && type !== 'zTXt' && type !== 'iTXt') {
      out.push(buf.subarray(offset, offset + total));
    }
    offset += total;
    if (type === 'IEND') break;
  }
  return Buffer.concat(out);
}

/**
 * Decodes a data:image/...;base64,... string safely into a Buffer.
 */
export function decodeImageDataUrl(dataUrl: string): Buffer {
  const trimmed = String(dataUrl || '').trim();
  const match = trimmed.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new HttpError(400, '图片编码格式无效', 'INVALID_IMAGE_DATA_URL');
  }
  return Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
}
