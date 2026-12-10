import { existsSync, readFileSync } from 'node:fs';
import decodeIco from 'decode-ico';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { decodeToSharp } from '../src/lib/decode.js';
import { processImageBuffer, sanitizeImageName } from '../src/lib/pipeline.js';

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

  it('sanitizes custom image names safely without path traversal', () => {
    expect(sanitizeImageName('../../secret/my photo.png', 'webp')).toEqual({
      baseName: 'my-photo',
      filename: 'my-photo.webp',
    });
    expect(sanitizeImageName('...', 'jxl')).toEqual({
      baseName: 'processed',
      filename: 'processed.jxl',
    });
    expect(sanitizeImageName(undefined, 'ico')).toEqual({
      baseName: 'processed',
      filename: 'processed.ico',
    });
    expect(sanitizeImageName(`${'a'.repeat(79)}.ext-suffix`, 'webp')).toEqual({
      baseName: 'a'.repeat(79),
      filename: `${'a'.repeat(79)}.webp`,
    });
  });

  it('encodes optimized single-frame and multi-size .ico preserving alpha and 256px ICO bounds', async () => {
    const bigAlpha = await makeGradientPng(600, 300, true);
    const singleIco = await processImageBuffer(bigAlpha, { format: 'ico', name: 'favicon.png' }, 10_000_000);

    expect(singleIco.outputFormat).toBe('ico');
    expect(singleIco.mimeType).toBe('image/x-icon');
    expect(singleIco.name).toBe('favicon');
    expect(singleIco.filename).toBe('favicon.ico');
    expect(singleIco.width).toBe(256);
    expect(singleIco.height).toBe(128);
    expect(singleIco.hasAlpha).toBe(true);

    const parsedSingle = decodeIco(singleIco.buffer);
    expect(parsedSingle).toHaveLength(1);
    expect(parsedSingle[0].type).toBe('png');
    expect(parsedSingle[0].width).toBe(256);
    expect(parsedSingle[0].height).toBe(128);

    const multiIco = await processImageBuffer(
      bigAlpha,
      { format: 'ico', options: { icoSizes: [16, 48, 256] } },
      10_000_000,
    );
    expect(multiIco.width).toBe(256);
    expect(multiIco.height).toBe(256);
    const parsedMulti = decodeIco(multiIco.buffer);
    expect(parsedMulti.map((l) => l.width)).toEqual([16, 48, 256]);
    expect(multiIco.buffer.readUInt8(6 + 2 * 16)).toBe(0); // 256 encoded as 0 in ICONDIRENTRY
  });

  it('encodes optimized .jxl preserving alpha and supporting lossless and targetSizeKb', async () => {
    const alphaPng = await makeGradientPng(64, 64, true);

    const jxlAuto = await processImageBuffer(alphaPng, { format: 'jxl', mode: 'auto' }, 10_000_000);
    expect(jxlAuto.outputFormat).toBe('jxl');
    expect(jxlAuto.mimeType).toBe('image/jxl');
    expect(jxlAuto.hasAlpha).toBe(true);
    expect(jxlAuto.buffer.length).toBeLessThan(alphaPng.length);

    const roundTrip = await decodeToSharp(jxlAuto.buffer, 10_000_000);
    expect(roundTrip.detectedFormat).toBe('jxl');
    expect(roundTrip.width).toBe(64);
    expect(roundTrip.height).toBe(64);
    expect(roundTrip.hasAlpha).toBe(true);

    const jxlLossless = await processImageBuffer(
      alphaPng,
      { format: 'jxl', mode: 'manual', options: { lossless: true, effort: 3 } },
      10_000_000,
    );
    expect(jxlLossless.outputFormat).toBe('jxl');

    const jxlTargeted = await processImageBuffer(
      alphaPng,
      { format: 'jxl', options: { targetSizeKb: 4 } },
      10_000_000,
    );
    expect(jxlTargeted.targetSizeReached).toBe(true);
    expect(jxlTargeted.buffer.length).toBeLessThanOrEqual(4 * 1024);
  });

  it('does not trigger size-guard passthrough when encoding .ico input with requested icoSizes in auto mode', async () => {
    const tinyPng = await makeGradientPng(16, 16, true);
    const tinyIco = await processImageBuffer(tinyPng, { format: 'ico', mode: 'manual' }, 10_000_000);

    const expandedIco = await processImageBuffer(
      tinyIco.buffer,
      { format: 'ico', mode: 'auto', options: { icoSizes: [16, 48, 256] } },
      10_000_000,
    );

    expect(expandedIco.sizeGuardTriggered).toBe(false);
    expect(expandedIco.width).toBe(256);
    expect(expandedIco.height).toBe(256);
    expect(decodeIco(expandedIco.buffer).map((frame) => frame.width)).toEqual([16, 48, 256]);
  });

  it('supports combined resize and targetSizeKb in auto optimize mode', async () => {
    const bigPng = await makeGradientPng(200, 120, false);
    const autoResized = await processImageBuffer(
      bigPng,
      {
        mode: 'auto',
        format: 'auto',
        resize: { scalePercent: 50 },
        options: { targetSizeKb: 5 },
      },
      10_000_000,
    );

    expect(autoResized.width).toBe(100);
    expect(autoResized.height).toBe(60);
    expect(autoResized.pipeline).toContain('resize');
    expect(autoResized.targetSizeReached).toBe(true);
    expect(autoResized.buffer.length).toBeLessThanOrEqual(5 * 1024);
  });

  it('applies explicit quality percentage in auto mode across png, ico, gif, tiff, webp, jpeg and respects quality as targetSizeKb ceiling', async () => {
    const raw = Buffer.allocUnsafe(120 * 120 * 4);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 73 + (i >> 3) * 19) % 256;
    }
    const sample = await sharp(raw, { raw: { width: 120, height: 120, channels: 4 } })
      .png({ compressionLevel: 0 })
      .toBuffer();

    const gifSample = await (async () => {
      const w = 120;
      const h = 120;
      const buf = Buffer.allocUnsafe(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          buf[i] = Math.round(127 + 127 * Math.sin(x / 17) * Math.cos(y / 19));
          buf[i + 1] = Math.round(127 + 127 * Math.sin((x + y) / 23));
          buf[i + 2] = Math.round(127 + 127 * Math.cos((x - y) / 13));
          buf[i + 3] = 255;
        }
      }
      return sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
    })();

    for (const fmt of ['png', 'ico', 'gif', 'tiff', 'webp', 'jpeg'] as const) {
      const inputBuf = fmt === 'gif' || fmt === 'tiff' ? gifSample : sample;
      const lowQ = await processImageBuffer(
        inputBuf,
        { mode: 'auto', format: fmt, options: { quality: 30 } },
        10_000_000,
      );
      const highQ = await processImageBuffer(
        inputBuf,
        { mode: 'auto', format: fmt, options: { quality: 92 } },
        10_000_000,
      );
      expect(lowQ.appliedParams.quality).toBe(30);
      expect(highQ.appliedParams.quality).toBe(92);
      expect(lowQ.buffer.length, `expected q=30 < q=92 for ${fmt}`).toBeLessThan(highQ.buffer.length);
    }

    // Quality + generous targetSizeKb must honor quality as upper ceiling (not bump to 95)
    const noisy = Buffer.allocUnsafe(160 * 160 * 3);
    for (let i = 0; i < noisy.length; i++) {
      noisy[i] = (i * 73 + (i >> 3) * 19) % 256;
    }
    const noisyPng = await sharp(noisy, { raw: { width: 160, height: 160, channels: 3 } }).png().toBuffer();

    const capped = await processImageBuffer(
      noisyPng,
      { mode: 'auto', format: 'jpeg', options: { quality: 65, targetSizeKb: 500 } },
      10_000_000,
    );
    expect(capped.targetSizeReached).toBe(true);
    expect(capped.appliedParams.quality).toBe(65);

    // Quality + tight targetSizeKb steps down below quality ceiling (down to floor 10) to meet size budget
    const tightened = await processImageBuffer(
      noisyPng,
      { mode: 'auto', format: 'jpeg', options: { quality: 90, targetSizeKb: 4 } },
      10_000_000,
    );
    expect(tightened.targetSizeReached).toBe(true);
    expect(tightened.buffer.length).toBeLessThanOrEqual(4 * 1024);
    expect(Number(tightened.appliedParams.quality)).toBeLessThan(90);
    expect(Number(tightened.appliedParams.quality)).toBeGreaterThanOrEqual(10);
  });

  it('uses modern WebP effort, proportional alphaQuality, smartDeblock, and post-resize pixel effort without quality loss', async () => {
    const rgbaSample = await makeGradientPng(320, 320, true);
    const out = await processImageBuffer(
      rgbaSample,
      { mode: 'auto', format: 'webp', resize: { width: 256 }, options: { quality: 80 } },
      10_000_000,
    );
    expect(out.appliedParams.effort).toBe(6);
    expect(out.appliedParams.alphaQuality).toBe(80);
    expect(out.appliedParams.smartDeblock).toBe(true);

    const testImgPath = 'tests/test-img.png';
    if (existsSync(testImgPath)) {
      const fixture = readFileSync(testImgPath);
      const bench = await processImageBuffer(
        fixture,
        { mode: 'auto', format: 'webp', resize: { width: 256 }, options: { quality: 80 } },
        64_000_000,
      );
      expect(bench.width).toBe(256);
      expect(bench.hasAlpha).toBe(true);
      expect(bench.buffer.length).toBeLessThanOrEqual(21 * 1024);
    }
  });
});
