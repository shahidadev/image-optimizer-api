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
      const mod = (await import('@jsquash/jxl/decode')) as unknown as {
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
    if (headerW === 0 || headerH === 0 || headerW * headerH > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'BMP dimensions exceed maximum pixel limit');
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
