import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { type OutputInfo, type Sharp } from 'sharp';
import { DecodeError, decodeToSharp, type DecodedInput, type InputFormat } from './decode.js';

const require = createRequire(import.meta.url);

export type OutputFormat =
  | 'auto'
  | 'jpeg'
  | 'png'
  | 'webp'
  | 'avif'
  | 'gif'
  | 'tiff'
  | 'ico'
  | 'jxl';
export type ConcreteFormat = Exclude<OutputFormat, 'auto'>;

export interface ResizeOptions {
  scalePercent?: number;
  width?: number;
  height?: number;
  fit?: 'inside' | 'cover' | 'contain' | 'fill' | 'outside';
  withoutEnlargement?: boolean;
}

export interface CompressionOptions {
  quality?: number;
  targetSizeKb?: number;
  lossless?: boolean;
  nearLossless?: boolean;
  effort?: number;
  mozjpeg?: boolean;
  progressive?: boolean;
  chromaSubsampling?: '4:2:0' | '4:4:4';
  palette?: boolean;
  colours?: number;
  compressionLevel?: number;
  dither?: number;
  alphaQuality?: number;
  smartSubsample?: boolean;
  webpPreset?: 'default' | 'photo' | 'picture' | 'drawing' | 'icon' | 'text';
  tiffCompression?: 'lzw' | 'deflate' | 'jpeg' | 'webp';
  icoSizes?: number[];
  stripMetadata?: boolean;
  autoOrient?: boolean;
  background?: string;
}

export interface ProcessRequestOptions {
  name?: string;
  format?: OutputFormat;
  mode?: 'auto' | 'manual';
  resize?: ResizeOptions;
  options?: CompressionOptions;
}

export interface ProcessResult {
  buffer: Buffer;
  mimeType: string;
  outputFormat: ConcreteFormat;
  name: string;
  filename: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  input: {
    format: InputFormat;
    width: number;
    height: number;
    bytes: number;
    hasAlpha: boolean;
  };
  savingsPercent: number;
  pipeline: string[];
  sizeGuardTriggered: boolean;
  targetSizeReached?: boolean;
  appliedParams: Record<string, unknown>;
}

const MIME_TYPES: Record<ConcreteFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  tiff: 'image/tiff',
  ico: 'image/x-icon',
  jxl: 'image/jxl',
};

const ENCODABLE_SET = new Set<string>(Object.keys(MIME_TYPES));
const KNOWN_EXT_RE = /\.(png|jpe?g|webp|avif|gif|tiff?|ico|jxl|bmp|svg|heic|heif)$/i;

export function sanitizeImageName(
  rawName: string | undefined,
  format: ConcreteFormat,
): { baseName: string; filename: string } {
  const trimmed = rawName?.trim() || '';
  const leaf = trimmed.split(/[/\\]/).pop() ?? '';
  const stem = leaf.replace(KNOWN_EXT_RE, '');
  const safe = stem
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80)
    .replace(/[._-]+$/g, '');
  const baseName = safe || 'processed';
  return { baseName, filename: `${baseName}.${format}` };
}

interface EncodedAttempt {
  data: Buffer;
  info: OutputInfo;
  params: Record<string, unknown>;
}

function isEncodableFormat(fmt: string): fmt is ConcreteFormat {
  return ENCODABLE_SET.has(fmt);
}

function clampEffort(val: number | undefined, min: number, max: number): number | undefined {
  if (val === undefined) return undefined;
  return Math.min(max, Math.max(min, Math.round(val)));
}

let jxlEncodeReady: Promise<
  (
    data: ImageData,
    options?: { effort?: number; quality?: number; lossless?: boolean; progressive?: boolean },
  ) => Promise<ArrayBuffer>
> | null = null;

async function getJxlEncoder() {
  if (!jxlEncodeReady) {
    jxlEncodeReady = (async () => {
      const mod = await import('@jsquash/jxl/encode.js');
      const wasmPath = require.resolve('@jsquash/jxl/codec/enc/jxl_enc.wasm');
      const wasmBytes = await readFile(wasmPath);
      const wasmModule = await WebAssembly.compile(wasmBytes);
      await mod.init(wasmModule);
      return mod.default;
    })().catch((err) => {
      jxlEncodeReady = null;
      throw err;
    });
  }
  return jxlEncodeReady;
}

function packPngsToIco(frames: Array<{ data: Buffer; width: number; height: number }>): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);

  let offset = 6 + frames.length * 16;
  const entries: Buffer[] = [];
  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(frame.width >= 256 ? 0 : frame.width, 0);
    entry.writeUInt8(frame.height >= 256 ? 0 : frame.height, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(frame.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += frame.data.length;
  }

  return Buffer.concat([header, ...entries, ...frames.map((f) => f.data)]);
}

function buildEncoderParams(
  targetFormat: ConcreteFormat,
  mode: 'auto' | 'manual',
  decoded: DecodedInput,
  opts: CompressionOptions,
  qualityOverride?: number,
  outputPixels?: number,
): Record<string, unknown> {
  const pixels = outputPixels ?? decoded.width * decoded.height;
  const q = qualityOverride ?? opts.quality;

  if (targetFormat === 'jpeg') {
    const base =
      mode === 'auto'
        ? {
            mozjpeg: true,
            progressive: true,
            quality: pixels > 4_000_000 ? 78 : 82,
            chromaSubsampling: '4:2:0' as const,
          }
        : {
            mozjpeg: true,
            quality: 82,
          };
    return {
      ...base,
      ...(opts.mozjpeg !== undefined ? { mozjpeg: opts.mozjpeg } : {}),
      ...(opts.progressive !== undefined ? { progressive: opts.progressive } : {}),
      ...(opts.chromaSubsampling !== undefined ? { chromaSubsampling: opts.chromaSubsampling } : {}),
      ...(q !== undefined ? { quality: q } : {}),
    };
  }

  if (targetFormat === 'png' || targetFormat === 'ico') {
    const lossless = opts.lossless === true;
    const autoQuantize = !lossless && (mode === 'auto' || q !== undefined);
    const effectivePalette =
      opts.palette !== undefined ? (lossless ? false : opts.palette) : autoQuantize;
    const base =
      mode === 'auto'
        ? {
            palette: effectivePalette,
            quality: 88,
            compressionLevel: 9,
            adaptiveFiltering: !effectivePalette,
            effort: 7,
          }
        : {
            palette: effectivePalette,
            compressionLevel: 9,
            adaptiveFiltering: !effectivePalette,
          };
    return {
      ...base,
      ...(opts.compressionLevel !== undefined ? { compressionLevel: opts.compressionLevel } : {}),
      ...(opts.colours !== undefined ? { colours: opts.colours } : {}),
      ...(opts.dither !== undefined ? { dither: opts.dither } : {}),
      ...(opts.effort !== undefined ? { effort: clampEffort(opts.effort, 1, 10) } : {}),
      ...(q !== undefined ? { quality: q } : {}),
    };
  }

  if (targetFormat === 'webp') {
    const resolvedQuality = q ?? (mode === 'auto' ? (pixels > 4_000_000 ? 78 : 82) : 82);
    const isLossless = opts.lossless === true || opts.nearLossless === true;
    const effort = pixels > 4_000_000 ? 5 : 6;
    const base = {
      quality: resolvedQuality,
      effort,
      ...(mode === 'auto' ? { smartSubsample: true } : {}),
      ...(isLossless
        ? { minSize: true }
        : { alphaQuality: resolvedQuality, smartDeblock: true }),
    };
    return {
      ...base,
      ...(opts.alphaQuality !== undefined ? { alphaQuality: opts.alphaQuality } : {}),
      ...(opts.lossless !== undefined ? { lossless: opts.lossless } : {}),
      ...(opts.nearLossless !== undefined ? { nearLossless: opts.nearLossless } : {}),
      ...(opts.effort !== undefined ? { effort: clampEffort(opts.effort, 0, 6) } : {}),
      ...(opts.smartSubsample !== undefined ? { smartSubsample: opts.smartSubsample } : {}),
      ...(opts.webpPreset !== undefined ? { preset: opts.webpPreset } : {}),
    };
  }

  if (targetFormat === 'avif') {
    const defaultEffort = pixels <= 500_000 ? 6 : 4;
    const base =
      mode === 'auto'
        ? {
            quality: 58,
            effort: defaultEffort,
            chromaSubsampling: '4:2:0' as const,
          }
        : {
            quality: 58,
            effort: defaultEffort,
          };
    return {
      ...base,
      ...(opts.lossless !== undefined ? { lossless: opts.lossless } : {}),
      ...(opts.effort !== undefined ? { effort: clampEffort(opts.effort, 0, 9) } : {}),
      ...(opts.chromaSubsampling !== undefined ? { chromaSubsampling: opts.chromaSubsampling } : {}),
      ...(q !== undefined ? { quality: q } : {}),
    };
  }

  if (targetFormat === 'jxl') {
    const lossless = opts.lossless === true;
    const baseQuality = mode === 'auto' ? 78 : 75;
    const defaultEffort = pixels <= 500_000 ? 6 : 4;
    return {
      quality: lossless ? 100 : (q ?? baseQuality),
      effort: clampEffort(opts.effort, 1, 9) ?? defaultEffort,
      lossless,
      progressive: opts.progressive ?? false,
    };
  }

  if (targetFormat === 'gif') {
    const base =
      mode === 'auto'
        ? { effort: 7, colours: 256, dither: 1.0 }
        : { effort: 7, colours: 256 };
    const mappedColours =
      opts.colours ??
      (q !== undefined && opts.lossless !== true
        ? Math.max(8, Math.min(256, Math.round(4 + 252 * Math.pow(q / 100, 1.5))))
        : undefined);
    const mappedDither = opts.dither ?? (q !== undefined && q < 50 ? 0 : undefined);
    return {
      ...base,
      ...(opts.effort !== undefined ? { effort: clampEffort(opts.effort, 1, 10) } : {}),
      ...(mappedColours !== undefined ? { colours: mappedColours } : {}),
      ...(mappedDither !== undefined ? { dither: mappedDither } : {}),
      ...(q !== undefined ? { quality: q } : {}),
    };
  }

  // tiff
  const defaultTiffCompression =
    opts.lossless === true
      ? ('lzw' as const)
      : q !== undefined
        ? ('webp' as const)
        : mode === 'auto'
          ? decoded.hasAlpha
            ? ('lzw' as const)
            : ('webp' as const)
          : ('lzw' as const);
  const base =
    mode === 'auto' || q !== undefined
      ? {
          compression: defaultTiffCompression,
          quality: 82,
        }
      : {
          compression: defaultTiffCompression,
        };
  return {
    ...base,
    ...(opts.tiffCompression !== undefined ? { compression: opts.tiffCompression } : {}),
    ...(q !== undefined ? { quality: q } : {}),
  };
}

function mapSharpFailure(err: unknown): DecodeError {
  if (err instanceof DecodeError) return err;
  const msg = err instanceof Error ? err.message : '';
  if (/Unable to parse color|expected .* for background|color/i.test(msg)) {
    return new DecodeError(400, 'INVALID_OPTION', 'Invalid option or background color value');
  }
  if (/pixel limit|Input image exceeds/i.test(msg)) {
    return new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'Image exceeds maximum pixel limit');
  }
  return new DecodeError(422, 'INVALID_IMAGE', 'Corrupt or truncated image data');
}

async function encodePngFrame(
  chain: Sharp,
  decoded: DecodedInput,
  mode: 'auto' | 'manual',
  opts: CompressionOptions,
  qualityOverride?: number,
): Promise<{ data: Buffer; info: OutputInfo; params: Record<string, unknown> }> {
  if (
    mode === 'auto' &&
    qualityOverride === undefined &&
    opts.quality === undefined &&
    opts.palette === undefined &&
    opts.lossless !== true &&
    opts.targetSizeKb === undefined
  ) {
    const palParams = buildEncoderParams('png', mode, decoded, { ...opts, palette: true });
    const lossParams = buildEncoderParams('png', mode, decoded, { ...opts, palette: false });
    const [pal, loss] = await Promise.all([
      chain.clone().png(palParams).toBuffer({ resolveWithObject: true }),
      chain.clone().png(lossParams).toBuffer({ resolveWithObject: true }),
    ]);
    return pal.data.length <= loss.data.length
      ? { ...pal, params: palParams }
      : { ...loss, params: lossParams };
  }

  const params = buildEncoderParams('png', mode, decoded, opts, qualityOverride);
  const res = await chain.clone().png(params).toBuffer({ resolveWithObject: true });
  return { ...res, params };
}

async function encodeOnce(
  base: Sharp,
  targetFormat: ConcreteFormat,
  decoded: DecodedInput,
  mode: 'auto' | 'manual',
  opts: CompressionOptions,
  qualityOverride?: number,
  outputPixels?: number,
): Promise<EncodedAttempt> {
  try {
    if (targetFormat === 'jxl') {
      const params = buildEncoderParams('jxl', mode, decoded, opts, qualityOverride, outputPixels) as {
        quality: number;
        effort: number;
        lossless: boolean;
        progressive: boolean;
      };
      const { data: raw, info } = await base
        .clone()
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const encodeJxl = await getJxlEncoder();
      const imageData = {
        data: new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength),
        width: info.width,
        height: info.height,
      } as ImageData;
      const ab = await encodeJxl(imageData, params);
      const data = Buffer.from(new Uint8Array(ab));
      return {
        data,
        info: {
          format: 'jxl',
          size: data.length,
          width: info.width,
          height: info.height,
          channels: decoded.hasAlpha ? 4 : 3,
          premultiplied: false,
          hasAlpha: decoded.hasAlpha,
        },
        params,
      };
    }

    if (targetFormat === 'ico') {
      if (opts.icoSizes && opts.icoSizes.length > 0) {
        const sizes = [...new Set(opts.icoSizes)].sort((a, b) => a - b);
        const frames: Array<{ data: Buffer; width: number; height: number; hasAlpha: boolean }> = [];
        let lastParams: Record<string, unknown> = {};
        for (const size of sizes) {
          const sizedChain = base.clone().resize({
            width: size,
            height: size,
            fit: 'contain',
            background: { r: 0, g: 0, b: 0, alpha: 0 },
          });
          const frame = await encodePngFrame(sizedChain, decoded, mode, opts, qualityOverride);
          frames.push({
            data: frame.data,
            width: frame.info.width,
            height: frame.info.height,
            hasAlpha: frame.info.channels === 4,
          });
          lastParams = frame.params;
        }
        const icoBuf = packPngsToIco(frames);
        const largest = frames[frames.length - 1];
        return {
          data: icoBuf,
          info: {
            format: 'ico',
            size: icoBuf.length,
            width: largest.width,
            height: largest.height,
            channels: largest.hasAlpha ? 4 : 3,
            premultiplied: false,
            hasAlpha: largest.hasAlpha,
          },
          params: { ...lastParams, icoSizes: sizes },
        };
      }

      const frame = await encodePngFrame(base, decoded, mode, opts, qualityOverride);
      const icoBuf = packPngsToIco([
        { data: frame.data, width: frame.info.width, height: frame.info.height },
      ]);
      return {
        data: icoBuf,
        info: {
          format: 'ico',
          size: icoBuf.length,
          width: frame.info.width,
          height: frame.info.height,
          channels: frame.info.channels,
          premultiplied: false,
          hasAlpha: frame.info.channels === 4,
        },
        params: frame.params,
      };
    }

    let chain = base.clone();
    if (targetFormat === 'jpeg' && (decoded.hasAlpha || opts.background !== undefined)) {
      chain = chain.flatten({ background: opts.background ?? '#ffffff' });
    }

    const params = buildEncoderParams(targetFormat, mode, decoded, opts, qualityOverride, outputPixels);

    if (targetFormat === 'jpeg') chain = chain.jpeg(params);
    else if (targetFormat === 'png') chain = chain.png(params);
    else if (targetFormat === 'webp') chain = chain.webp(params);
    else if (targetFormat === 'avif') chain = chain.avif(params);
    else if (targetFormat === 'gif') {
      const { quality: _gifQuality, ...sharpGifParams } = params;
      chain = chain.gif(sharpGifParams);
    } else chain = chain.tiff(params);

    const { data, info } = await chain.toBuffer({ resolveWithObject: true });
    return { data, info, params };
  } catch (err) {
    throw mapSharpFailure(err);
  }
}

async function encodeWithTargetSize(
  base: Sharp,
  targetFormat: ConcreteFormat,
  decoded: DecodedInput,
  mode: 'auto' | 'manual',
  opts: CompressionOptions,
  outputPixels?: number,
): Promise<EncodedAttempt & { targetSizeReached: boolean }> {
  const targetBytes = Math.round((opts.targetSizeKb ?? 0) * 1024);
  const adjustedOpts: CompressionOptions =
    targetFormat === 'png' || targetFormat === 'ico'
      ? { ...opts, lossless: false, palette: true }
      : { ...opts, lossless: false };

  const capQuality = Math.min(100, Math.max(1, Math.round(opts.quality ?? 95)));
  const highAttempt = await encodeOnce(base, targetFormat, decoded, mode, adjustedOpts, capQuality, outputPixels);
  if (highAttempt.data.length <= targetBytes) {
    return { ...highAttempt, targetSizeReached: true };
  }

  const minQuality = Math.min(10, capQuality);
  if (capQuality <= minQuality) {
    return { ...highAttempt, targetSizeReached: false };
  }

  const lowAttempt = await encodeOnce(base, targetFormat, decoded, mode, adjustedOpts, minQuality, outputPixels);
  if (lowAttempt.data.length > targetBytes) {
    return { ...lowAttempt, targetSizeReached: false };
  }

  let lo = minQuality + 1;
  let hi = capQuality - 1;
  let best = lowAttempt;
  for (let step = 0; step < 6 && lo <= hi; step++) {
    const mid = Math.floor((lo + hi) / 2);
    const attempt = await encodeOnce(base, targetFormat, decoded, mode, adjustedOpts, mid, outputPixels);
    if (attempt.data.length <= targetBytes) {
      best = attempt;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return { ...best, targetSizeReached: true };
}

export async function processImageBuffer(
  inputBuffer: Buffer,
  params: ProcessRequestOptions,
  maxInputPixels: number,
): Promise<ProcessResult> {
  const mode = params.mode ?? 'auto';
  const requestedFormat = params.format ?? 'auto';
  const opts = params.options ?? {};
  const autoOrient = opts.autoOrient ?? true;
  const stripMetadata = opts.stripMetadata ?? true;

  const decoded = await decodeToSharp(inputBuffer, maxInputPixels);
  let base = decoded.sharpInput;
  const pipelineSteps = ['decode'];

  if (autoOrient && decoded.isNativeSharp) {
    base = base.rotate();
    pipelineSteps.push('autoOrient');
  }

  const swapped = autoOrient && decoded.orientation >= 5 && decoded.orientation <= 8;
  const orientedW = swapped ? decoded.height : decoded.width;
  const orientedH = swapped ? decoded.width : decoded.height;

  const hasScaleResize = params.resize?.scalePercent !== undefined;
  const hasPixelResize =
    params.resize?.width !== undefined || params.resize?.height !== undefined;
  const hasResize = hasScaleResize || hasPixelResize;

  let targetFormat: ConcreteFormat;
  if (requestedFormat === 'auto') {
    if (mode === 'manual') {
      targetFormat = isEncodableFormat(decoded.detectedFormat) ? decoded.detectedFormat : 'webp';
    } else {
      targetFormat = 'webp';
    }
  } else {
    targetFormat = requestedFormat;
  }

  let estW = orientedW;
  let estH = orientedH;
  if (hasScaleResize && params.resize?.scalePercent !== undefined) {
    const factor = params.resize.scalePercent / 100;
    estW = Math.max(1, Math.round(orientedW * factor));
    estH = Math.max(1, Math.round(orientedH * factor));
    if (estW * estH > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'Target resize dimensions exceed maximum pixel limit');
    }
    if (targetFormat === 'ico' && !opts.icoSizes?.length && (estW > 256 || estH > 256)) {
      const cap = Math.min(256 / estW, 256 / estH);
      estW = Math.max(1, Math.round(estW * cap));
      estH = Math.max(1, Math.round(estH * cap));
    }
    base = base.resize({ width: estW, height: estH, fit: 'fill', withoutEnlargement: false });
    pipelineSteps.push('resize');
  } else if (hasPixelResize) {
    const rw = params.resize?.width;
    const rh = params.resize?.height;
    const fit = params.resize?.fit ?? 'inside';
    const noUpscale = params.resize?.withoutEnlargement ?? true;

    if (rw !== undefined && rh !== undefined) {
      if (fit === 'inside' || fit === 'outside') {
        const rawRatio = fit === 'inside' ? Math.min(rw / orientedW, rh / orientedH) : Math.max(rw / orientedW, rh / orientedH);
        const ratio = noUpscale ? Math.min(rawRatio, 1) : rawRatio;
        estW = Math.max(1, Math.round(orientedW * ratio));
        estH = Math.max(1, Math.round(orientedH * ratio));
      } else {
        estW = noUpscale ? Math.min(rw, orientedW) : rw;
        estH = noUpscale ? Math.min(rh, orientedH) : rh;
      }
    } else if (rw !== undefined) {
      const ratio = noUpscale ? Math.min(rw / orientedW, 1) : rw / orientedW;
      estW = Math.max(1, Math.round(orientedW * ratio));
      estH = Math.max(1, Math.round(orientedH * ratio));
    } else if (rh !== undefined) {
      const ratio = noUpscale ? Math.min(rh / orientedH, 1) : rh / orientedH;
      estW = Math.max(1, Math.round(orientedW * ratio));
      estH = Math.max(1, Math.round(orientedH * ratio));
    }

    if (estW * estH > maxInputPixels) {
      throw new DecodeError(400, 'PIXEL_LIMIT_EXCEEDED', 'Target resize dimensions exceed maximum pixel limit');
    }

    if (targetFormat === 'ico' && !opts.icoSizes?.length && (estW > 256 || estH > 256)) {
      const cap = Math.min(256 / estW, 256 / estH);
      estW = Math.max(1, Math.round(estW * cap));
      estH = Math.max(1, Math.round(estH * cap));
      base = base.resize({
        width: estW,
        height: estH,
        fit,
        withoutEnlargement: noUpscale,
      });
    } else {
      base = base.resize({ width: rw, height: rh, fit, withoutEnlargement: noUpscale });
    }
    pipelineSteps.push('resize');
  } else if (targetFormat === 'ico' && !opts.icoSizes?.length && (orientedW > 256 || orientedH > 256)) {
    const cap = Math.min(256 / orientedW, 256 / orientedH);
    estW = Math.max(1, Math.round(orientedW * cap));
    estH = Math.max(1, Math.round(orientedH * cap));
    base = base.resize({ width: 256, height: 256, fit: 'inside', withoutEnlargement: true });
    pipelineSteps.push('resize');
  }

  if (!stripMetadata) {
    base = base.keepMetadata();
  }

  const outputPixels = estW * estH;
  let attempt: EncodedAttempt;
  let targetSizeReached: boolean | undefined;

  const runEncode = async (fmt: ConcreteFormat): Promise<EncodedAttempt> => {
    if (opts.targetSizeKb !== undefined) {
      const targeted = await encodeWithTargetSize(base, fmt, decoded, mode, opts, outputPixels);
      targetSizeReached = targeted.targetSizeReached;
      return targeted;
    }

    if (
      mode === 'auto' &&
      fmt === 'png' &&
      opts.quality === undefined &&
      opts.palette === undefined &&
      opts.lossless !== true
    ) {
      const [paletted, lossless] = await Promise.all([
        encodeOnce(base, 'png', decoded, mode, { ...opts, palette: true }, undefined, outputPixels),
        encodeOnce(base, 'png', decoded, mode, { ...opts, palette: false }, undefined, outputPixels),
      ]);
      return paletted.data.length <= lossless.data.length ? paletted : lossless;
    }

    return encodeOnce(base, fmt, decoded, mode, opts, undefined, outputPixels);
  };

  attempt = await runEncode(targetFormat);

  const allowSizeGuard =
    mode === 'auto' &&
    !hasResize &&
    !opts.icoSizes?.length &&
    opts.targetSizeKb === undefined &&
    opts.lossless !== true &&
    (opts.quality === undefined || opts.quality < 95);

  const needsTransformOrStrip =
    (autoOrient && decoded.orientation > 1) || (stripMetadata && decoded.hasSensitiveMetadata);
  const canPassthroughRaw = allowSizeGuard && !needsTransformOrStrip;

  let sizeGuardTriggered = false;

  if (
    allowSizeGuard &&
    requestedFormat === 'auto' &&
    isEncodableFormat(decoded.detectedFormat) &&
    decoded.detectedFormat !== targetFormat &&
    attempt.data.length >= inputBuffer.length
  ) {
    if (canPassthroughRaw) {
      targetFormat = decoded.detectedFormat;
      attempt = {
        data: inputBuffer,
        info: {
          format: decoded.detectedFormat,
          size: inputBuffer.length,
          width: orientedW,
          height: orientedH,
          channels: decoded.hasAlpha ? 4 : 3,
          premultiplied: false,
          hasAlpha: decoded.hasAlpha,
        },
        params: { passthrough: true },
      };
      sizeGuardTriggered = true;
    } else {
      const sameFmtAttempt = await runEncode(decoded.detectedFormat);
      if (sameFmtAttempt.data.length < attempt.data.length) {
        targetFormat = decoded.detectedFormat;
        attempt = sameFmtAttempt;
      }
    }
  } else if (
    canPassthroughRaw &&
    targetFormat === decoded.detectedFormat &&
    attempt.data.length >= inputBuffer.length
  ) {
    attempt = {
      data: inputBuffer,
      info: {
        format: decoded.detectedFormat,
        size: inputBuffer.length,
        width: orientedW,
        height: orientedH,
        channels: decoded.hasAlpha ? 4 : 3,
        premultiplied: false,
        hasAlpha: decoded.hasAlpha,
      },
      params: { passthrough: true },
    };
    sizeGuardTriggered = true;
  }

  if (targetFormat === 'jpeg' && (decoded.hasAlpha || opts.background !== undefined)) {
    pipelineSteps.push('flatten');
  }
  pipelineSteps.push(sizeGuardTriggered ? `passthrough:${targetFormat}` : `encode:${targetFormat}`);

  const outBytes = attempt.data.length;
  const savingsPercent =
    inputBuffer.length > 0
      ? Number((((inputBuffer.length - outBytes) / inputBuffer.length) * 100).toFixed(2))
      : 0;
  const { baseName, filename } = sanitizeImageName(params.name, targetFormat);

  return {
    buffer: attempt.data,
    mimeType: MIME_TYPES[targetFormat],
    outputFormat: targetFormat,
    name: baseName,
    filename,
    width: attempt.info.width,
    height: attempt.info.height,
    hasAlpha: targetFormat !== 'jpeg' && attempt.info.channels === 4,
    input: {
      format: decoded.detectedFormat,
      width: decoded.width,
      height: decoded.height,
      bytes: inputBuffer.length,
      hasAlpha: decoded.hasAlpha,
    },
    savingsPercent,
    pipeline: pipelineSteps,
    sizeGuardTriggered,
    ...(targetSizeReached !== undefined ? { targetSizeReached } : {}),
    appliedParams: attempt.params,
  };
}
