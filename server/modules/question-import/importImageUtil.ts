import zlib from 'node:zlib';

// Precomputed CRC32 table for PNG chunks (ISO/IEC 15948)
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure Node.js lossless PNG encoder (zero external/Python/Pillow/native dependencies).
 * Supports 1-channel (Grayscale), 3-channel (RGB), and 4-channel (RGBA) 8-bit raw pixel buffers.
 */
export function encodeRawPixelsToPngBuffer(
  pixels: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  channels: 1 | 3 | 4
): Buffer {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w <= 0 || h <= 0) {
    throw new Error(`Invalid PNG dimensions: ${w}x${h}`);
  }
  const stride = w * channels;
  if (pixels.length < stride * h) {
    throw new Error(`Pixel buffer too short: expected ${stride * h}, got ${pixels.length}`);
  }

  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // Use filter type 1 (Sub) for compact compression of diagrams/text with minimal CPU
  const rawScanlines = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    const srcOff = y * stride;
    const dstOff = y * (1 + stride);
    rawScanlines[dstOff] = 1; // Sub filter
    for (let x = 0; x < stride; x++) {
      const val = pixels[srcOff + x];
      const left = x >= channels ? pixels[srcOff + x - channels] : 0;
      rawScanlines[dstOff + 1 + x] = (val - left) & 0xff;
    }
  }

  const idat = zlib.deflateSync(rawScanlines, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export interface DecodedPng {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  pixels: Uint8Array;
}

/**
 * Pure Node.js 8-bit non-interlaced PNG decoder (supports color types 0, 2, 3+PLTE/tRNS, 4, 6
 * and all 5 PNG scanline filters). Returns raw pixel data suitable for lossless cropping.
 */
export function decodePngBuffer(buf: Buffer): DecodedPng | null {
  if (!buf || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    const chunkData = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      if (len < 13) return null;
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      interlace = chunkData[12];
    } else if (type === 'PLTE') {
      palette = chunkData;
    } else if (type === 'tRNS') {
      trns = chunkData;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) return null;
  if (interlace !== 0 || bitDepth !== 8) return null;

  let bpp = 0;
  if (colorType === 0) bpp = 1;
  else if (colorType === 2) bpp = 3;
  else if (colorType === 3) bpp = 1;
  else if (colorType === 4) bpp = 2;
  else if (colorType === 6) bpp = 4;
  else return null;

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const scanlineBytes = width * bpp;
  if (inflated.length < height * (1 + scanlineBytes)) return null;

  const raw = new Uint8Array(height * scanlineBytes);
  for (let y = 0; y < height; y++) {
    const inRow = y * (1 + scanlineBytes);
    const outRow = y * scanlineBytes;
    const filter = inflated[inRow];
    for (let x = 0; x < scanlineBytes; x++) {
      const filt = inflated[inRow + 1 + x];
      const a = x >= bpp ? raw[outRow + x - bpp] : 0;
      const b = y > 0 ? raw[outRow - scanlineBytes + x] : 0;
      const c = y > 0 && x >= bpp ? raw[outRow - scanlineBytes + x - bpp] : 0;
      let val = filt;
      if (filter === 0) val = filt;
      else if (filter === 1) val = (filt + a) & 0xff;
      else if (filter === 2) val = (filt + b) & 0xff;
      else if (filter === 3) val = (filt + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (filt + paethPredictor(a, b, c)) & 0xff;
      else return null;
      raw[outRow + x] = val;
    }
  }

  // Normalize color types to 1 (Gray), 3 (RGB), or 4 (RGBA)
  if (colorType === 0) {
    return { width, height, channels: 1, pixels: raw };
  }
  if (colorType === 2) {
    return { width, height, channels: 3, pixels: raw };
  }
  if (colorType === 6) {
    return { width, height, channels: 4, pixels: raw };
  }
  if (colorType === 4) {
    // Grayscale + Alpha -> RGBA
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, j = 0; i < raw.length; i += 2, j += 4) {
      rgba[j] = raw[i];
      rgba[j + 1] = raw[i];
      rgba[j + 2] = raw[i];
      rgba[j + 3] = raw[i + 1];
    }
    return { width, height, channels: 4, pixels: rgba };
  }
  if (colorType === 3 && palette) {
    const hasAlpha = Boolean(trns && trns.length > 0);
    const ch: 3 | 4 = hasAlpha ? 4 : 3;
    const out = new Uint8Array(width * height * ch);
    for (let i = 0, j = 0; i < raw.length; i++, j += ch) {
      const idx = raw[i];
      const pOff = idx * 3;
      out[j] = pOff < palette.length ? palette[pOff] : 0;
      out[j + 1] = pOff + 1 < palette.length ? palette[pOff + 1] : 0;
      out[j + 2] = pOff + 2 < palette.length ? palette[pOff + 2] : 0;
      if (ch === 4) {
        out[j + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    return { width, height, channels: ch, pixels: out };
  }

  return null;
}

/**
 * Pure Node.js lossless PNG cropper. Works identically on Linux Alpine Docker, macOS, and Windows
 * without requiring Python/Pillow or native sharp binaries!
 */
export function cropPngBuffer(
  pngBuf: Buffer,
  px: number,
  py: number,
  pw: number,
  ph: number
): Buffer | null {
  const decoded = decodePngBuffer(pngBuf);
  if (!decoded) return null;

  const x0 = Math.max(0, Math.min(decoded.width - 1, Math.round(px)));
  const y0 = Math.max(0, Math.min(decoded.height - 1, Math.round(py)));
  const cw = Math.max(1, Math.min(decoded.width - x0, Math.round(pw)));
  const ch = Math.max(1, Math.min(decoded.height - y0, Math.round(ph)));

  const srcStride = decoded.width * decoded.channels;
  const dstStride = cw * decoded.channels;
  const cropped = new Uint8Array(ch * dstStride);

  for (let row = 0; row < ch; row++) {
    const srcStart = (y0 + row) * srcStride + x0 * decoded.channels;
    const dstStart = row * dstStride;
    cropped.set(decoded.pixels.subarray(srcStart, srcStart + dstStride), dstStart);
  }

  return encodeRawPixelsToPngBuffer(cropped, cw, ch, decoded.channels);
}
