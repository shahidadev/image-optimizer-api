import { z } from 'zod';

const ResizeSchema = z
  .object({
    scalePercent: z.number().min(1).max(400).optional(),
    width: z.number().int().min(1).max(16384).optional(),
    height: z.number().int().min(1).max(16384).optional(),
    fit: z.enum(['inside', 'cover', 'contain', 'fill', 'outside']).optional(),
    withoutEnlargement: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.scalePercent !== undefined && (val.width !== undefined || val.height !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'resize.scalePercent cannot be combined with width or height',
        path: ['scalePercent'],
      });
    }
  });

const OptionsSchema = z
  .object({
    quality: z.number().int().min(1).max(100).optional(),
    targetSizeKb: z.number().positive().max(100_000).optional(),
    lossless: z.boolean().optional(),
    nearLossless: z.boolean().optional(),
    effort: z.number().int().min(0).max(9).optional(),
    mozjpeg: z.boolean().optional(),
    progressive: z.boolean().optional(),
    chromaSubsampling: z.enum(['4:2:0', '4:4:4']).optional(),
    palette: z.boolean().optional(),
    colours: z.number().int().min(2).max(256).optional(),
    compressionLevel: z.number().int().min(0).max(9).optional(),
    dither: z.number().min(0).max(1).optional(),
    alphaQuality: z.number().int().min(0).max(100).optional(),
    smartSubsample: z.boolean().optional(),
    webpPreset: z.enum(['default', 'photo', 'picture', 'drawing', 'icon', 'text']).optional(),
    tiffCompression: z.enum(['lzw', 'deflate', 'jpeg', 'webp']).optional(),
    stripMetadata: z.boolean().optional(),
    autoOrient: z.boolean().optional(),
    background: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^(#[0-9a-f]{3,8}|rgb\([^)]+\)|rgba\([^)]+\)|[a-z]{3,20})$/i, 'Invalid background color format')
      .optional(),
  })
  .strict();

const BaseProcessFields = {
  base64: z.string().min(1).optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  output: z.enum(['base64', 'tmpfiles']).optional().default('base64'),
  expireSeconds: z.number().int().min(60).max(172800).optional(),
  includeDataUri: z.boolean().optional().default(false),
  format: z.enum(['auto', 'jpeg', 'png', 'webp', 'avif', 'gif', 'tiff']).optional().default('auto'),
  mode: z.enum(['auto', 'manual']).optional().default('auto'),
  resize: ResizeSchema.optional(),
  options: OptionsSchema.optional(),
};

function validateInputSource(
  val: { base64?: string; url?: string },
  ctx: z.RefinementCtx,
): void {
  const hasBase64 = val.base64 !== undefined && val.base64.trim().length > 0;
  const hasUrl = val.url !== undefined && val.url.trim().length > 0;
  if (hasBase64 === hasUrl) {
    ctx.addIssue({
      code: 'custom',
      message: 'Provide exactly one of base64 or url',
      path: [hasBase64 && hasUrl ? 'url' : 'base64'],
    });
  }
}

export const ProcessInputSchema = z
  .object(BaseProcessFields)
  .strict()
  .superRefine(validateInputSource);

export const DemoProcessSchema = z
  .object({
    ...BaseProcessFields,
    challenge: z
      .object({
        token: z.string().min(1),
        answer: z.string().min(1).max(32),
        honeypot: z.string().optional().default(''),
      })
      .strict(),
  })
  .strict()
  .superRefine(validateInputSource);

export type ProcessPayload = z.infer<typeof ProcessInputSchema>;
export type DemoProcessPayload = z.infer<typeof DemoProcessSchema>;
