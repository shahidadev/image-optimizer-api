import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { processImageBuffer } from '../src/lib/pipeline.js';

async function makeGradientPng(width: number, height: number, alpha = false): Promise<Buffer> {
  const channels = alpha ? 4 : 3;
  const raw = Buffer.allocUnsafe(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      raw[idx] = (x * 7 + y * 3) % 256;
      raw[idx + 1] = (x * 11 + y * 5) % 256;
      raw[idx + 2] = (x * 13 + y * 17) % 256;
      if (alpha) {
        raw[idx + 3] = x < width / 2 && y < height / 2 ? 0 : 255;
      }
    }
  }
  return sharp(raw, { raw: { width, height, channels } }).png({ compressionLevel: 0 }).toBuffer();
}

describe('processImageBuffer', () => {
  it('resizes via scalePercent (including upscaling >100%) and pixel dimensions in single pass', async () => {
    const input = await makeGradientPng(200, 100);

    const halved = await processImageBuffer(
      input,
      { format: 'webp', resize: { scalePercent: 50 } },
      10_000_000,
    );
    expect(halved.outputFormat).toBe('webp');
    expect(halved.width).toBe(100);
    expect(halved.height).toBe(50);
    expect(halved.pipeline).toContain('resize');

    const upscaled = await processImageBuffer(
      input,
      { format: 'png', resize: { scalePercent: 150 } },
      10_000_000,
    );
    expect(upscaled.width).toBe(300);
    expect(upscaled.height).toBe(150);

    const boxed = await processImageBuffer(
      input,
      { format: 'jpeg', resize: { width: 80, height: 80, fit: 'inside' } },
      10_000_000,
    );
    expect(boxed.width).toBe(80);
    expect(boxed.height).toBe(40);
  });

  it('preserves transparency for alpha formats and flattens onto background for jpeg', async () => {
    const transparentPng = await makeGradientPng(32, 32, true);

    for (const fmt of ['png', 'webp', 'avif', 'gif'] as const) {
      const res = await processImageBuffer(transparentPng, { format: fmt }, 10_000_000);
      expect(res.hasAlpha, `expected alpha for ${fmt}`).toBe(true);
      const { data, info } = await sharp(res.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      expect(info.channels).toBe(4);
      expect(data[3]).toBeLessThan(15);
    }

    const jpgRes = await processImageBuffer(
      transparentPng,
      { format: 'jpeg', options: { background: '#00ff00' } },
      10_000_000,
    );
    expect(jpgRes.hasAlpha).toBe(false);
    const pixel = await sharp(jpgRes.buffer).raw().toBuffer();
    expect(pixel[1]).toBeGreaterThan(200);
    expect(pixel[0]).toBeLessThan(40);
  });

  it('auto mode optimizes large images, prevents format:auto bloat on compact AVIF, and never leaks EXIF/orientation', async () => {
    const bloatedPng = await makeGradientPng(180, 180);
    const optimized = await processImageBuffer(bloatedPng, { mode: 'auto', format: 'auto' }, 10_000_000);
    expect(optimized.buffer.length).toBeLessThan(bloatedPng.length);

    // Compact gradient AVIF that would grow significantly if converted to quality-82 WebP
    const gradientPng = await makeGradientPng(160, 160);
    const tinyAvif = await sharp(gradientPng).avif({ quality: 25 }).toBuffer();

    const autoOnTiny = await processImageBuffer(tinyAvif, { mode: 'auto', format: 'auto' }, 10_000_000);
    expect(autoOnTiny.buffer.length).toBeLessThanOrEqual(tinyAvif.length);
    expect(autoOnTiny.outputFormat).toBe('avif');
    expect(autoOnTiny.sizeGuardTriggered).toBe(true);

    // JPEG with EXIF orientation 6 (60x30 stored -> 30x60 upright) + sensitive EXIF tag
    const rotatedExifJpeg = await sharp({
      create: { width: 60, height: 30, channels: 3, background: { r: 220, g: 120, b: 40 } },
    })
      .jpeg({ quality: 25 })
      .withMetadata({ orientation: 6, exif: { IFD0: { Make: 'SecretCam' } } })
      .toBuffer();

    const strippedRes = await processImageBuffer(
      rotatedExifJpeg,
      { mode: 'auto', format: 'jpeg', options: { stripMetadata: true, autoOrient: true } },
      10_000_000,
    );
    const outMeta = await sharp(strippedRes.buffer).metadata();
    expect(strippedRes.sizeGuardTriggered).toBe(false);
    expect(outMeta.exif).toBeUndefined();
    expect(outMeta.width).toBe(30);
    expect(outMeta.height).toBe(60);
  });

  it('allows explicit options to override auto mode defaults and disables no-bloat guard for lossless', async () => {
    const input = await makeGradientPng(160, 160);
    const q40 = await processImageBuffer(
      input,
      { mode: 'auto', format: 'jpeg', options: { quality: 40 } },
      10_000_000,
    );
    const q90 = await processImageBuffer(
      input,
      { mode: 'auto', format: 'jpeg', options: { quality: 90 } },
      10_000_000,
    );
    expect(q40.buffer.length).toBeLessThan(q90.buffer.length);

    const tinyJpeg = await sharp({
      create: { width: 40, height: 40, channels: 3, background: { r: 50, g: 90, b: 130 } },
    })
      .jpeg({ quality: 25 })
      .toBuffer();

    const losslessWebp = await processImageBuffer(
      tinyJpeg,
      { mode: 'auto', format: 'webp', options: { lossless: true } },
      10_000_000,
    );
    expect(losslessWebp.sizeGuardTriggered).toBe(false);
  });

  it('binary-searches quality for targetSizeKb and reports targetSizeReached accurately', async () => {
    // Noisy 240x240 image so targetSizeKb meaningfully differentiates qualities
    const raw = Buffer.allocUnsafe(240 * 240 * 3);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 73 + (i >> 3) * 19) % 256;
    }
    const noisyPng = await sharp(raw, { raw: { width: 240, height: 240, channels: 3 } }).png().toBuffer();

    const hit = await processImageBuffer(
      noisyPng,
      { format: 'jpeg', options: { targetSizeKb: 25 } },
      10_000_000,
    );
    expect(hit.targetSizeReached).toBe(true);
    expect(hit.buffer.length).toBeLessThanOrEqual(25 * 1024);

    const impossible = await processImageBuffer(
      noisyPng,
      { format: 'jpeg', options: { targetSizeKb: 1 } },
      10_000_000,
    );
    expect(impossible.targetSizeReached).toBe(false);
    expect(impossible.outputFormat).toBe('jpeg');
  });

  it('supports all 6 output formats cleanly', async () => {
    const input = await makeGradientPng(32, 32);
    for (const fmt of ['jpeg', 'png', 'webp', 'avif', 'gif', 'tiff'] as const) {
      const res = await processImageBuffer(input, { format: fmt, mode: 'manual' }, 10_000_000);
      expect(res.outputFormat).toBe(fmt);
      expect(res.buffer.length).toBeGreaterThan(0);
    }
  });

  it('rejects truncated PNG/JPEG with 422 DecodeError, clamps per-format effort, and caps upscaled output pixels', async () => {
    const validPng = await makeGradientPng(100, 100);
    const truncatedPng = validPng.subarray(0, Math.floor(validPng.length / 2));
    await expect(processImageBuffer(truncatedPng, { format: 'webp' }, 10_000_000)).rejects.toMatchObject({
      status: 422,
      code: 'INVALID_IMAGE',
    });

    const validJpg = await sharp(validPng).jpeg({ quality: 80 }).toBuffer();
    const truncatedJpg = validJpg.subarray(0, Math.floor(validJpg.length / 2));
    await expect(processImageBuffer(truncatedJpg, { format: 'webp' }, 10_000_000)).rejects.toMatchObject({
      status: 422,
      code: 'INVALID_IMAGE',
    });

    // Out-of-range per-format effort values must clamp cleanly instead of throwing sharp Error
    const webpMaxEffort = await processImageBuffer(validPng, { format: 'webp', mode: 'manual', options: { effort: 9 } }, 10_000_000);
    expect(webpMaxEffort.outputFormat).toBe('webp');
    const gifMinEffort = await processImageBuffer(validPng, { format: 'gif', mode: 'manual', options: { effort: 0 } }, 10_000_000);
    expect(gifMinEffort.outputFormat).toBe('gif');
    const pngMinEffort = await processImageBuffer(validPng, { format: 'png', mode: 'manual', options: { effort: 0, palette: true } }, 10_000_000);
    expect(pngMinEffort.outputFormat).toBe('png');

    // Upscaled output pixel count exceeding maxInputPixels must fail with 400 PIXEL_LIMIT_EXCEEDED
    await expect(
      processImageBuffer(validPng, { format: 'webp', resize: { scalePercent: 400 } }, 50_000),
    ).rejects.toMatchObject({ status: 400, code: 'PIXEL_LIMIT_EXCEEDED' });
  });
});
