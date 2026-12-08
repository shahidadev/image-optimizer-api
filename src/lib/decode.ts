import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import bmp from 'bmp-js';
import decodeIco from 'decode-ico';
import sharp, { type Sharp } from 'sharp';

const require = createRequire(import.meta.url);

export type InputFormat =
  | 'jpeg'
  | 'png'
  | 'webp'
  | 'avif'
  | 'gif'
  | 'tiff'
  | 'svg'
  | 'heif'
  | 'bmp'
  | 'ico'
  | 'jxl';

export interface DecodedInput {
  sharpInput: Sharp;
  detectedFormat: InputFormat;
  width: number;
  height: number;
  hasAlpha: boolean;
  orientation: number;
  hasSensitiveMetadata: boolean;
  rawInputBytes: number;
  isNativeSharp: boolean;
}

export class DecodeError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DecodeError';
  }
}

let jxlDecodeReady: Promise<(buf: ArrayBuffer) => Promise<ImageData>> | null = null;

async function getJxlDecoder(): Promise<(buf: ArrayBuffer) => Promise<ImageData>> {
  if (!jxlDecodeReady) {
    jxlDecodeReady = (async () => {
      const mod = (await import('@jsquash/jxl/decode.js')) as unknown as {
        init: (wasmMod?: WebAssembly.Module) => Promise<unknown>;
        default: (buffer: ArrayBuffer) => Promise<ImageData>;
      };
      const wasmPath = require.resolve('@jsquash/jxl/codec/dec/jxl_dec.wasm');
      const wasmBytes = await readFile(wasmPath);
      const wasmModule = await WebAssembly.compile(wasmBytes);
      await mod.init(wasmModule);
      return mod.default;
    })().catch((err) => {
      jxlDecodeReady = null;
      throw err;
    });
  }
  return jxlDecodeReady;
}

function hasNonOpaqueAlpha(rgba: Uint8Array | Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 255) return true;
  }
  return false;
}

const JXL_RATIOS: ReadonlyArray<[number, number]> = [
  [0, 1],
  [1, 1],
  [6, 5],
  [4, 3],
  [3, 2],
  [16, 9],
  [5, 4],
  [2, 1],
];

function extractJxlCodestream(buffer: Buffer): Buffer | null {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0x0a) {
    return buffer;
  }

  let offset = 0;
  const parts: Buffer[] = [];
  while (offset + 8 <= buffer.length) {
    const lbox = buffer.readUInt32BE(offset);
    const tbox = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    let headerLen = 8;
    let boxEnd: number;

    if (lbox === 1) {
      if (offset + 16 > buffer.length) break;
      const bigLen = Number(buffer.readBigUInt64BE(offset + 8));
      if (!Number.isSafeInteger(bigLen) || bigLen < 16) break;
      headerLen = 16;
      boxEnd = offset + bigLen;
    } else if (lbox === 0) {
      boxEnd = buffer.length;
    } else {
      if (lbox < 8) break;
      boxEnd = Math.min(buffer.length, offset + lbox);
    }

    if (tbox === 'jxlc') {
      const slice = buffer.subarray(offset + headerLen, boxEnd);
      if (slice.length >= 2 && slice[0] === 0xff && slice[1] === 0x0a) return slice;
      return null;
    }

    if (tbox === 'jxlp') {
      if (offset + headerLen + 4 <= boxEnd) {
        parts.push(buffer.subarray(offset + headerLen + 4, boxEnd));
        if (parts.length > 0) {
          const combined = Buffer.concat(parts);
          if (combined.length >= 16) return combined;
        }
      }
    }

    if (boxEnd <= offset) break;
    offset = boxEnd;
  }

  if (parts.length > 0) {
    const combined = Buffer.concat(parts);
    if (combined.length >= 2 && combined[0] === 0xff && combined[1] === 0x0a) return combined;
  }
  return null;
}

export function parseJxlDimensions(buffer: Buffer): { width: number; height: number } | null {
  const cs = extractJxlCodestream(buffer);
  if (!cs || cs.length < 4 || cs[0] !== 0xff || cs[1] !== 0x0a) return null;

  let bitPos = 16; // skip 2-byte 0xFF 0x0A codestream header
  const totalBits = cs.length * 8;
  const readBits = (n: number): number | null => {
    if (bitPos + n > totalBits) return null;
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = (bitPos + i) >> 3;
      const bitIdx = (bitPos + i) & 7;
      val |= ((cs[byteIdx] >> bitIdx) & 1) << i;
    }
    bitPos += n;
    return val >>> 0;
  };

  const readU32 = (): number | null => {
    const k = readBits(2);
    if (k === null) return null;
    const widths = [9, 13, 18, 30] as const;
    const v = readBits(widths[k]);
    return v === null ? null : 1 + v;
  };

  const small = readBits(1);
  if (small === null) return null;

  let height: number | null;
  if (small === 1) {
    const hDiv8 = readBits(5);
    if (hDiv8 === null) return null;
    height = (hDiv8 + 1) * 8;
  } else {
    height = readU32();
  }
  if (height === null || height <= 0) return null;

  const ratio = readBits(3);
  if (ratio === null) return null;

  let width: number | null;
  if (ratio === 0) {
    if (small === 1) {
      const wDiv8 = readBits(5);
      if (wDiv8 === null) return null;
      width = (wDiv8 + 1) * 8;
    } else {
      width = readU32();
    }
  } else {
    const [num, den] = JXL_RATIOS[ratio];
    width = Math.floor((height * num) / den);
  }

  if (width === null || width <= 0) return null;
  return { width, height };
}

export function sniffImageFormat(buffer: Buffer): InputFormat | null {
  if (buffer.length < 2) return null;

  // JXL codestream (FF 0A)
  if (buffer[0] === 0xff && buffer[1] === 0x0a) return 'jxl';

  // JXL ISOBMFF container
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    buffer[2] === 0x00 &&
    buffer[3] === 0x0c &&
    buffer.subarray(4, 12).equals(Buffer.from([0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))
  ) {
    return 'jxl';
  }

  // JPEG (FF D8 FF)
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }

  // PNG
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }

  // WebP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }

  // GIF
  if (buffer.length >= 6) {
    const gifSig = buffer.subarray(0, 6).toString('ascii');
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') return 'gif';
  }

  // TIFF
  if (
    buffer.length >= 4 &&
    ((buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
      (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a))
  ) {
    return 'tiff';
  }

  // BMP
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp';

  // ICO / CUR
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    (buffer[2] === 0x01 || buffer[2] === 0x02) &&
    buffer[3] === 0x00
  ) {
    return 'ico';
  }

  // ISOBMFF (AVIF / HEIF)
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'heif';
  }

  // SVG text check
  const head = buffer
    .subarray(0, Math.min(buffer.length, 2048))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'svg';
  }

  return null;
}

export async function decodeToSharp(
  buffer: Buffer,
  maxInputPixels: number,
): Promise<DecodedInput> {
  const detectedFormat = sniffImageFormat(buffer);
  if (!detectedFormat) {
    throw new DecodeError(400, 'UNSUPPORTED_FORMAT', 'Input is not a recognized image format');
  }

  if (detectedFormat === 'bmp') {
    if (buffer.length < 26) {
      throw new DecodeError(422, 'INVALID_IMAGE', 'Corrupt or truncated BMP header');
    }
    const headerW = buffer.readUInt32LE(18);
    const headerH = Math.abs(buffer.readInt32LE(22));
    if (headerW === 0 || headerH === 0) {
      throw new DecodeError(422, 'INVALID_IMAGE', 'Invalid BMP dimensions');
    }
    if (headerW * headerH > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'BMP dimensions exceed maximum pixel limit');
    }
    if (buffer.length >= 54) {
      const bitPP = buffer.readUInt16LE(28);
      if (bitPP < 15) {
        const rawColors = buffer.readUInt32LE(46);
        const paletteLen = rawColors === 0 ? 1 << bitPP : rawColors;
        if (paletteLen > 256 || 54 + paletteLen * 4 > buffer.length) {
          throw new DecodeError(422, 'INVALID_IMAGE', 'Invalid BMP color palette');
        }
      }
    }

    let decodedBmp: bmp.BmpDecoder;
    try {
      decodedBmp = bmp.decode(buffer);
    } catch {
      throw new DecodeError(422, 'INVALID_IMAGE', 'Failed to decode BMP image');
    }

    const { width, height, data, bitPP } = decodedBmp;
    if (!width || !height || width * height > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'BMP dimensions exceed maximum pixel limit');
    }

    const withAlpha = bitPP === 32 || bitPP === 15;
    const pixelCount = width * height;
    if (withAlpha) {
      const rgba = Buffer.allocUnsafe(pixelCount * 4);
      for (let i = 0; i < pixelCount; i++) {
        const src = i * 4;
        rgba[src] = data[src + 3];
        rgba[src + 1] = data[src + 2];
        rgba[src + 2] = data[src + 1];
        rgba[src + 3] = data[src];
      }
      return {
        sharpInput: sharp(rgba, { raw: { width, height, channels: 4 }, limitInputPixels: maxInputPixels }),
        detectedFormat: 'bmp',
        width,
        height,
        hasAlpha: hasNonOpaqueAlpha(rgba),
        orientation: 1,
        hasSensitiveMetadata: false,
        rawInputBytes: buffer.length,
        isNativeSharp: false,
      };
    }

    const rgb = Buffer.allocUnsafe(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
      const src = i * 4;
      const dst = i * 3;
      rgb[dst] = data[src + 3];
      rgb[dst + 1] = data[src + 2];
      rgb[dst + 2] = data[src + 1];
    }
    return {
      sharpInput: sharp(rgb, { raw: { width, height, channels: 3 }, limitInputPixels: maxInputPixels }),
      detectedFormat: 'bmp',
      width,
      height,
      hasAlpha: false,
      orientation: 1,
      hasSensitiveMetadata: false,
      rawInputBytes: buffer.length,
      isNativeSharp: false,
    };
  }

  if (detectedFormat === 'ico') {
    let layers: ReturnType<typeof decodeIco>;
    try {
      layers = decodeIco(buffer);
    } catch {
      throw new DecodeError(422, 'INVALID_IMAGE', 'Failed to decode ICO container');
    }
    if (!layers || layers.length === 0) {
      throw new DecodeError(422, 'INVALID_IMAGE', 'ICO container has no image layers');
    }

    const best = [...layers].sort((a, b) => {
      const areaDiff = b.width * b.height - a.width * a.height;
      return areaDiff !== 0 ? areaDiff : b.bpp - a.bpp;
    })[0];

    if (!best.width || !best.height || best.width * best.height > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'ICO dimensions exceed maximum pixel limit');
    }

    if (best.type === 'png') {
      const pngBuf = Buffer.from(best.data.buffer, best.data.byteOffset, best.data.byteLength);
      try {
        const instance = sharp(pngBuf, { limitInputPixels: maxInputPixels, failOn: 'truncated' });
        const meta = await instance.metadata();
        const width = meta.width ?? best.width;
        const height = meta.height ?? best.height;
        if (width * height > maxInputPixels) {
          throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'ICO layer exceeds maximum pixel limit');
        }
        return {
          sharpInput: sharp(pngBuf, { limitInputPixels: maxInputPixels, failOn: 'truncated' }),
          detectedFormat: 'ico',
          width,
          height,
          hasAlpha: Boolean(meta.hasAlpha),
          orientation: meta.orientation ?? 1,
          hasSensitiveMetadata: Boolean(meta.exif || meta.xmp || meta.iptc),
          rawInputBytes: buffer.length,
          isNativeSharp: false,
        };
      } catch (err) {
        if (err instanceof DecodeError) throw err;
        throw new DecodeError(422, 'INVALID_IMAGE', 'Corrupt PNG payload inside ICO');
      }
    }

    const rgba = Buffer.from(best.data.buffer, best.data.byteOffset, best.data.byteLength);
    return {
      sharpInput: sharp(rgba, {
        raw: { width: best.width, height: best.height, channels: 4 },
        limitInputPixels: maxInputPixels,
      }),
      detectedFormat: 'ico',
      width: best.width,
      height: best.height,
      hasAlpha: hasNonOpaqueAlpha(rgba),
      orientation: 1,
      hasSensitiveMetadata: false,
      rawInputBytes: buffer.length,
      isNativeSharp: false,
    };
  }

  if (detectedFormat === 'jxl') {
    const headerDims = parseJxlDimensions(buffer);
    if (headerDims && headerDims.width * headerDims.height > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'JXL dimensions exceed maximum pixel limit');
    }

    let imageData: ImageData;
    try {
      const decodeJxl = await getJxlDecoder();
      const ab =
        buffer.buffer instanceof ArrayBuffer
          ? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
          : new Uint8Array(buffer).buffer;
      imageData = await decodeJxl(ab);
    } catch {
      throw new DecodeError(422, 'INVALID_IMAGE', 'Failed to decode JPEG XL image');
    }

    if (!imageData.width || !imageData.height || imageData.width * imageData.height > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'JXL dimensions exceed maximum pixel limit');
    }

    const rgba = Buffer.from(
      imageData.data.buffer,
      imageData.data.byteOffset,
      imageData.data.byteLength,
    );
    return {
      sharpInput: sharp(rgba, {
        raw: { width: imageData.width, height: imageData.height, channels: 4 },
        limitInputPixels: maxInputPixels,
      }),
      detectedFormat: 'jxl',
      width: imageData.width,
      height: imageData.height,
      hasAlpha: hasNonOpaqueAlpha(rgba),
      orientation: 1,
      hasSensitiveMetadata: false,
      rawInputBytes: buffer.length,
      isNativeSharp: false,
    };
  }

  try {
    const instance = sharp(buffer, { limitInputPixels: maxInputPixels, failOn: 'truncated' });
    const meta = await instance.metadata();
    if (!meta.width || !meta.height) {
      throw new DecodeError(422, 'INVALID_IMAGE', 'Could not read image dimensions');
    }
    if (meta.width * meta.height > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'Image dimensions exceed maximum pixel limit');
    }
    return {
      sharpInput: instance,
      detectedFormat,
      width: meta.width,
      height: meta.height,
      hasAlpha: Boolean(meta.hasAlpha),
      orientation: meta.orientation ?? 1,
      hasSensitiveMetadata: Boolean(meta.exif || meta.xmp || meta.iptc),
      rawInputBytes: buffer.length,
      isNativeSharp: true,
    };
  } catch (err) {
    if (err instanceof DecodeError) throw err;
    const message = err instanceof Error ? err.message : '';
    if (/pixel limit/i.test(message)) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'Image exceeds maximum pixel limit');
    }
    throw new DecodeError(422, 'INVALID_IMAGE', 'Failed to decode image payload');
  }
}
