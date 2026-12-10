import { z } from 'zod';

const emptyToUndefined = (val: unknown) =>
  typeof val === 'string' && val.trim() === '' ? undefined : val;

const normalizeFormat = (val: unknown) => {
  if (typeof val !== 'string') return val;
  const lower = val.trim().toLowerCase();
  if (lower === '') return undefined;
  if (lower === 'jpg') return 'jpeg';
  if (lower === 'tif') return 'tiff';
  return lower;
};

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
    icoSizes: z.array(z.number().int().min(1).max(256)).min(1).max(6).optional(),
    stripMetadata: z.boolean().optional(),
    autoOrient: z.boolean().optional(),
    background: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .min(1)
        .max(32)
        .regex(/^(#[0-9a-f]{3,8}|rgb\([^)]+\)|rgba\([^)]+\)|[a-z]{3,20})$/i, 'Invalid background color format')
        .optional(),
    ),
  })
  .strict();

const ImgbbSchema = z
  .object({
    apiKey: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(256).optional()),
    expiration: z.preprocess(
      (val) => {
        if (typeof val === 'string') {
          const s = val.trim().toLowerCase();
          if (s === '') return undefined;
          if (s === 'never' || s === '0') return 0;
        }
        return val;
      },
      z.union([z.number().int().min(60).max(15_552_000), z.literal(0), z.null()]).optional(),
    ),
  })
  .strict();

const WebhookSchema = z
  .object({
    url: z.string().trim().min(1).max(2048),
    method: z.enum(['POST', 'PUT']).optional(),
    payloadFormat: z.enum(['multipart', 'binary', 'json']).optional().default('multipart'),
    fileFieldName: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(64).optional()),
    extraFields: z
      .record(z.string().min(1).max(64), z.string().max(4096))
      .refine((rec) => Object.keys(rec).length <= 20, 'Maximum 20 extraFields allowed')
      .optional(),
    headers: z
      .record(z.string().min(1).max(128), z.string().max(4096))
      .refine((rec) => Object.keys(rec).length <= 30, 'Maximum 30 headers allowed')
      .optional(),
    cookie: z.preprocess(emptyToUndefined, z.string().max(4096).optional()),
    timeoutMs: z.number().int().min(1000).max(30_000).optional(),
  })
  .strict();

const BaseProcessFields = {
  base64: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  url: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(2048).optional()),
  name: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(128).optional()),
  output: z.enum(['base64', 'imgbb', 'webhook']).optional().default('base64'),
  includeDataUri: z.boolean().optional().default(false),
  format: z.preprocess(
    normalizeFormat,
    z
      .enum(['auto', 'jpeg', 'png', 'webp', 'avif', 'gif', 'tiff', 'ico', 'jxl'])
      .optional()
      .default('auto'),
  ),
  mode: z.enum(['auto', 'manual']).optional().default('auto'),
  quality: z.number().int().min(1).max(100).optional(),
  targetSizeKb: z.number().positive().max(100_000).optional(),
  resize: ResizeSchema.optional(),
  options: OptionsSchema.optional(),
  imgbb: ImgbbSchema.optional(),
  webhook: WebhookSchema.optional(),
};

function validateProcessCrossFields(
  val: {
    base64?: string;
    url?: string;
    output?: 'base64' | 'imgbb' | 'webhook';
    format?: string;
    quality?: number;
    targetSizeKb?: number;
    resize?: { scalePercent?: number; width?: number; height?: number };
    options?: { quality?: number; targetSizeKb?: number; icoSizes?: number[] };
    imgbb?: unknown;
    webhook?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  if (
    val.quality !== undefined &&
    val.options?.quality !== undefined &&
    val.quality !== val.options.quality
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Top-level quality conflicts with options.quality',
      path: ['quality'],
    });
  }

  if (
    val.targetSizeKb !== undefined &&
    val.options?.targetSizeKb !== undefined &&
    val.targetSizeKb !== val.options.targetSizeKb
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Top-level targetSizeKb conflicts with options.targetSizeKb',
      path: ['targetSizeKb'],
    });
  }
  const hasBase64 = val.base64 !== undefined && val.base64.trim().length > 0;
  const hasUrl = val.url !== undefined && val.url.trim().length > 0;
  if (hasBase64 === hasUrl) {
    ctx.addIssue({
      code: 'custom',
      message: 'Provide exactly one of base64 or url',
      path: [hasBase64 && hasUrl ? 'url' : 'base64'],
    });
  }

  if (val.output === 'webhook' && !val.webhook) {
    ctx.addIssue({
      code: 'custom',
      message: "webhook configuration is required when output is 'webhook'",
      path: ['webhook'],
    });
  }
  if (val.output !== 'webhook' && val.webhook !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: "webhook is only valid when output is 'webhook'",
      path: ['webhook'],
    });
  }
  if (val.output !== 'imgbb' && val.imgbb !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: "imgbb is only valid when output is 'imgbb'",
      path: ['imgbb'],
    });
  }

  if (val.options?.icoSizes !== undefined) {
    if (val.format !== 'ico') {
      ctx.addIssue({
        code: 'custom',
        message: "options.icoSizes is only valid when format is 'ico'",
        path: ['options', 'icoSizes'],
      });
    }
    if (
      val.resize &&
      (val.resize.scalePercent !== undefined ||
        val.resize.width !== undefined ||
        val.resize.height !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'options.icoSizes cannot be combined with resize',
        path: ['options', 'icoSizes'],
      });
    }
  }
}

export const ProcessInputSchema = z
  .object(BaseProcessFields)
  .strict()
  .superRefine(validateProcessCrossFields);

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
  .superRefine(validateProcessCrossFields);

export type ProcessPayload = z.infer<typeof ProcessInputSchema>;
export type DemoProcessPayload = z.infer<typeof DemoProcessSchema>;
