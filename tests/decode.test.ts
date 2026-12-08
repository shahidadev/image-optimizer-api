import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import bmp from 'bmp-js';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { decodeToSharp, DecodeError, parseJxlDimensions, sniffImageFormat } from '../src/lib/decode.js';

const require = createRequire(import.meta.url);

function buildMultiLayerIco(layers: Array<{ width: number; height: number; png: Buffer }>): Buffer {
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + layers.length * dirEntrySize;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(layers.length, 4);

  const entries: Buffer[] = [];
  for (const layer of layers) {
    const entry = Buffer.alloc(dirEntrySize);
    entry.writeUInt8(layer.width >= 256 ? 0 : layer.width, 0);
    entry.writeUInt8(layer.height >= 256 ? 0 : layer.height, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(layer.png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += layer.png.length;
  }

  return Buffer.concat([header, ...entries, ...layers.map((l) => l.png)]);
}

describe('sniffImageFormat', () => {
  it('identifies magic bytes for supported formats and rejects HTML/text', () => {
    expect(sniffImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(sniffImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('png');
    expect(sniffImageFormat(Buffer.from('RIFF1234WEBP'))).toBe('webp');
    expect(sniffImageFormat(Buffer.from('GIF89a'))).toBe('gif');
    expect(sniffImageFormat(Buffer.from([0x49, 0x49, 0x2a, 0x00]))).toBe('tiff');
    expect(sniffImageFormat(Buffer.from('BM1234'))).toBe('bmp');
    expect(sniffImageFormat(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]))).toBe('ico');
    expect(sniffImageFormat(Buffer.from([0xff, 0x0a, 0x00, 0x00]))).toBe('jxl');
    expect(
      sniffImageFormat(Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a])),
    ).toBe('jxl');
    expect(sniffImageFormat(Buffer.from('  <svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe('svg');
    expect(sniffImageFormat(Buffer.from('<html><body>error</body></html>'))).toBeNull();
  });
});

describe('decodeToSharp', () => {
  it('decodes 24-bit BMP preserving exact RGB channel order and opaque alpha', async () => {
    // bmp-js expects ABGR bytes: pixel 0 = Red (255,0,0), pixel 1 = Blue (0,0,255)
    const abgr = Buffer.from([255, 0, 0, 255, 255, 255, 0, 0]);
    const encoded = bmp.encode({ data: abgr, width: 2, height: 1 });
    const decoded = await decodeToSharp(encoded.data, 100_000);

    expect(decoded.detectedFormat).toBe('bmp');
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect(decoded.hasAlpha).toBe(false);

    const raw = await decoded.sharpInput.raw().toBuffer();
    expect(Array.from(raw.subarray(0, 6))).toEqual([255, 0, 0, 0, 0, 255]);
  });

  it('decodes multi-layer ICO and selects the largest resolution with alpha intact', async () => {
    const smallPng = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const largePng = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 10, g: 200, b: 50, alpha: 0.5 } },
    })
      .png()
      .toBuffer();

    const icoBuf = buildMultiLayerIco([
      { width: 16, height: 16, png: smallPng },
      { width: 64, height: 64, png: largePng },
    ]);

    const decoded = await decodeToSharp(icoBuf, 100_000);
    expect(decoded.detectedFormat).toBe('ico');
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(64);
    expect(decoded.hasAlpha).toBe(true);
  });

  it('decodes real JXL buffer via @jsquash/jxl WASM into sharp', async () => {
    const encodeMod = (await import('@jsquash/jxl/encode')) as unknown as {
      init: (mod?: unknown) => Promise<unknown>;
      default: (data: { data: Uint8ClampedArray; width: number; height: number }) => Promise<ArrayBuffer>;
    };
    const encWasm = await WebAssembly.compile(
      readFileSync(require.resolve('@jsquash/jxl/codec/enc/jxl_enc.wasm')),
    );
    await encodeMod.init(encWasm);

    const width = 4;
    const height = 4;
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = 20;
      rgba[i * 4 + 1] = 180;
      rgba[i * 4 + 2] = 60;
      rgba[i * 4 + 3] = 255;
    }
    const jxlArrayBuffer = await encodeMod.default({ data: rgba, width, height });
    const jxlBuffer = Buffer.from(jxlArrayBuffer);

    const decoded = await decodeToSharp(jxlBuffer, 100_000);
    expect(decoded.detectedFormat).toBe('jxl');
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(4);
  });

  it('rejects decompression bombs and corrupt/non-image payloads cleanly', async () => {
    const png20 = await sharp({
      create: { width: 20, height: 20, channels: 3, background: { r: 100, g: 100, b: 100 } },
    })
      .png()
      .toBuffer();

    await expect(decodeToSharp(png20, 100)).rejects.toBeInstanceOf(DecodeError);
    await expect(decodeToSharp(Buffer.from('<html>not an image</html>'), 100_000)).rejects.toMatchObject({
      status: 400,
    });
    await expect(decodeToSharp(Buffer.from('BMcorrupt'), 100_000)).rejects.toMatchObject({
      status: 422,
    });
  });

  it('rejects JXL decompression bombs before WASM decode, rejects BMP palette bombs & zero dims with 422, and runs in compiled Node ESM', async () => {
    // Real 200x200 JXL (~small compressed payload) against maxInputPixels=5000 must fail BEFORE WASM decode
    const encodeMod = (await import('@jsquash/jxl/encode')) as unknown as {
      init: (mod?: unknown) => Promise<unknown>;
      default: (data: { data: Uint8ClampedArray; width: number; height: number }) => Promise<ArrayBuffer>;
    };
    const encWasm = await WebAssembly.compile(
      readFileSync(require.resolve('@jsquash/jxl/codec/enc/jxl_enc.wasm')),
    );
    await encodeMod.init(encWasm);
    const jxl200 = Buffer.from(
      await encodeMod.default({
        data: new Uint8ClampedArray(200 * 200 * 4).fill(128),
        width: 200,
        height: 200,
      }),
    );

    expect(parseJxlDimensions(jxl200)).toEqual({ width: 200, height: 200 });
    await expect(decodeToSharp(jxl200, 5_000)).rejects.toMatchObject({
      status: 400,
      code: 'PIXEL_LIMIT_EXCEEDED',
    });

    // BMP with 0 width -> 422 INVALID_IMAGE
    const zeroBmp = Buffer.alloc(54);
    zeroBmp.write('BM', 0, 'ascii');
    zeroBmp.writeUInt32LE(54, 10);
    zeroBmp.writeUInt32LE(40, 14);
    zeroBmp.writeUInt32LE(0, 18);
    zeroBmp.writeInt32LE(10, 22);
    zeroBmp.writeUInt16LE(1, 26);
    zeroBmp.writeUInt16LE(24, 28);
    await expect(decodeToSharp(zeroBmp, 100_000)).rejects.toMatchObject({
      status: 422,
      code: 'INVALID_IMAGE',
    });

    // 54-byte 8-bit BMP claiming 500,000,000 palette colors -> 422 INVALID_IMAGE without OOM
    const bombBmp = Buffer.alloc(54);
    bombBmp.write('BM', 0, 'ascii');
    bombBmp.writeUInt32LE(54, 10);
    bombBmp.writeUInt32LE(40, 14);
    bombBmp.writeUInt32LE(2, 18);
    bombBmp.writeInt32LE(2, 22);
    bombBmp.writeUInt16LE(1, 26);
    bombBmp.writeUInt16LE(8, 28);
    bombBmp.writeUInt32LE(500_000_000, 46);
    await expect(decodeToSharp(bombBmp, 100_000)).rejects.toMatchObject({
      status: 422,
      code: 'INVALID_IMAGE',
    });
  });
});
