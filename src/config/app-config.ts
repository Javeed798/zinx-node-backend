import { z } from 'zod';

export type NodeEnv = 'development' | 'test' | 'production';
export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

/** Treat blank `.env` values as unset (common when a key is left empty). */
function optionalEnvString(minLength = 1) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    minLength > 1 ? z.string().min(minLength).optional() : z.string().min(minLength).optional(),
  );
}

const AppConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  SERVICE_NAME: z.string().min(1).default('zinx-api'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),
  CORS_ORIGIN: z.string().min(1).default('http://localhost:3000'),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (value) =>
        value.startsWith('postgres://') || value.startsWith('postgresql://'),
      'DATABASE_URL must be a postgres connection string',
    ),
  MIGRATE_DATABASE_URL: z
    .string()
    .min(1)
    .refine(
      (value) =>
        value.startsWith('postgres://') || value.startsWith('postgresql://'),
      'MIGRATE_DATABASE_URL must be a postgres connection string',
    )
    .optional(),
  REDIS_URL: z
    .string()
    .min(1, 'REDIS_URL is required')
    .refine(
      (value) => value.startsWith('redis://') || value.startsWith('rediss://'),
      'REDIS_URL must be a redis connection string',
    ),
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
  AUTH_REFRESH_TTL_SECONDS: z.coerce.number().int().min(60).default(2_592_000),
  AUTH_OTP_TTL_SECONDS: z.coerce.number().int().min(60).default(600),
  AUTH_OTP_PEPPER: z.string().min(16, 'AUTH_OTP_PEPPER must be at least 16 characters'),
  AUTH_OTP_RESEND_SECONDS: z.coerce.number().int().min(10).default(60),
  AUTH_LOGIN_MAX_FAILED: z.coerce.number().int().min(3).default(5),
  AUTH_LOCK_SECONDS: z.coerce.number().int().min(60).default(900),
  SMTP_HOST: z.string().min(1).default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  SMTP_USER: z.string().email().optional(),
  SMTP_PASS: z.string().min(1).optional(),
  MAIL_FROM: z.string().min(1).optional(),
  FRONTEND_URL: z.string().url().default('http://localhost:3000'),
  API_PUBLIC_URL: z.string().url().optional(),
  STRIPE_API_BASE: z.string().url().optional(),
  RAZORPAY_API_BASE: z.string().url().optional(),
  PAYU_MERCHANT_KEY: optionalEnvString(),
  PAYU_MERCHANT_SALT: optionalEnvString(),
  PAYU_ENV: z.enum(['test', 'prod']).default('test'),
  PAYU_BASE_URL: z.string().url().optional(),
  PAYU_INFO_URL: z.string().url().optional(),
  PAYU_STUB: z.enum(['true', 'false']).optional(),
  PAYU_S2S_CARDS: z.enum(['true', 'false']).default('false'),
  BILLING_GST_PERCENT: z.coerce.number().min(0).max(40).default(18),
  INVITATION_TTL_SECONDS: z.coerce.number().int().min(3600).default(604_800),
  PLATFORM_OWNER_EMAIL: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().email().optional(),
  ),
  PLATFORM_OWNER_PASSWORD: optionalEnvString(10),
  PLATFORM_OWNER_FIRST_NAME: z.string().min(1).max(80).default('Product'),
  PLATFORM_OWNER_LAST_NAME: z.string().min(1).max(80).default('Owner'),
  STORAGE_DRIVER: z.enum(['local', 'minio']).default('minio'),
  LOCAL_STORAGE_ROOT: z.string().min(1).default('storage'),
  MINIO_ENDPOINT: z.string().url().default('http://127.0.0.1:9000'),
  MINIO_REGION: z.string().min(1).default('us-east-1'),
  MINIO_BUCKET: z.string().min(1).default('zinx'),
  MINIO_ACCESS_KEY: z.string().min(1).default('zinx'),
  MINIO_SECRET_KEY: z.string().min(8).default('zinx-minio-dev-secret'),
});

export class AppConfig {
  private constructor(
    readonly nodeEnv: NodeEnv,
    readonly port: number,
    readonly serviceName: string,
    readonly logLevel: LogLevel,
    readonly corsOrigin: string,
    readonly databaseUrl: string,
    readonly migrateDatabaseUrl: string,
    readonly redisUrl: string,
    readonly jwtAccessSecret: string,
    readonly jwtAccessTtlSeconds: number,
    readonly authRefreshTtlSeconds: number,
    readonly authOtpTtlSeconds: number,
    readonly authOtpPepper: string,
    readonly authOtpResendSeconds: number,
    readonly authLoginMaxFailed: number,
    readonly authLockSeconds: number,
    readonly smtpHost: string,
    readonly smtpPort: number,
    readonly smtpSecure: boolean,
    readonly smtpUser: string | undefined,
    readonly smtpPass: string | undefined,
    readonly mailFrom: string,
    readonly frontendUrl: string,
    readonly invitationTtlSeconds: number,
    readonly platformOwnerEmail: string | undefined,
    readonly platformOwnerPassword: string | undefined,
    readonly platformOwnerFirstName: string,
    readonly platformOwnerLastName: string,
    readonly storageDriver: 'local' | 'minio',
    readonly localStorageRoot: string,
    readonly minioEndpoint: string,
    readonly minioRegion: string,
    readonly minioBucket: string,
    readonly minioAccessKey: string,
    readonly minioSecretKey: string,
    readonly apiPublicUrl: string,
    /** Provider API roots; overridable so tests can point at a stand-in. */
    readonly stripeApiBase: string,
    readonly razorpayApiBase: string,
    readonly billingGstPercent: number,
    readonly payu: {
      merchantKey: string;
      merchantSalt: string;
      env: 'test' | 'prod';
      paymentBase?: string;
      infoBase?: string;
      stub: boolean;
      s2sCards: boolean;
    },
  ) {}

  static load(env: NodeJS.ProcessEnv = process.env): AppConfig {
    const parsed = AppConfigSchema.safeParse(env);

    if (!parsed.success) {
      const lines = parsed.error.issues
        .map((issue) => `  ${issue.path.join('.') || 'env'}: ${issue.message}`)
        .join('\n');
      throw new Error(`Invalid environment:\n${lines}`);
    }

    const data = parsed.data;
    assertProductionReady(data, env);
    return new AppConfig(
      data.NODE_ENV,
      data.PORT,
      data.SERVICE_NAME,
      data.LOG_LEVEL,
      data.CORS_ORIGIN,
      data.DATABASE_URL,
      data.MIGRATE_DATABASE_URL ?? data.DATABASE_URL,
      data.REDIS_URL,
      data.JWT_ACCESS_SECRET,
      data.JWT_ACCESS_TTL_SECONDS,
      data.AUTH_REFRESH_TTL_SECONDS,
      data.AUTH_OTP_TTL_SECONDS,
      data.AUTH_OTP_PEPPER,
      data.AUTH_OTP_RESEND_SECONDS,
      data.AUTH_LOGIN_MAX_FAILED,
      data.AUTH_LOCK_SECONDS,
      data.SMTP_HOST,
      data.SMTP_PORT,
      data.SMTP_SECURE,
      data.SMTP_USER,
      data.SMTP_PASS,
      data.MAIL_FROM ?? (data.SMTP_USER ? `Holqen <${data.SMTP_USER}>` : 'Holqen <no-reply@holqen.local>'),
      data.FRONTEND_URL.replace(/\/$/, ''),
      data.INVITATION_TTL_SECONDS,
      data.PLATFORM_OWNER_EMAIL,
      data.PLATFORM_OWNER_PASSWORD,
      data.PLATFORM_OWNER_FIRST_NAME,
      data.PLATFORM_OWNER_LAST_NAME,
      data.STORAGE_DRIVER,
      data.LOCAL_STORAGE_ROOT,
      data.MINIO_ENDPOINT,
      data.MINIO_REGION,
      data.MINIO_BUCKET,
      data.MINIO_ACCESS_KEY,
      data.MINIO_SECRET_KEY,
      (data.API_PUBLIC_URL ?? `http://localhost:${data.PORT}`).replace(/\/$/, ''),
      (data.STRIPE_API_BASE ?? 'https://api.stripe.com').replace(/\/$/, ''),
      (data.RAZORPAY_API_BASE ?? 'https://api.razorpay.com').replace(/\/$/, ''),
      data.BILLING_GST_PERCENT,
      {
        merchantKey: data.PAYU_MERCHANT_KEY ?? (data.NODE_ENV === 'production' ? '' : 'stub-key'),
        merchantSalt: data.PAYU_MERCHANT_SALT ?? (data.NODE_ENV === 'production' ? '' : 'stub-salt'),
        env: data.PAYU_ENV,
        paymentBase: data.PAYU_BASE_URL,
        infoBase: data.PAYU_INFO_URL,
        stub:
          data.PAYU_STUB === 'true' ||
          (data.PAYU_STUB !== 'false' && data.NODE_ENV !== 'production' && !data.PAYU_MERCHANT_KEY),
        s2sCards: data.PAYU_S2S_CARDS === 'true',
      },
    );
  }

  get smtpConfigured(): boolean {
    return Boolean(this.smtpUser && this.smtpPass);
  }

  get isProduction(): boolean {
    return this.nodeEnv === 'production';
  }
}

function looksLocal(value: string): boolean {
  return /localhost|127\.0\.0\.1/i.test(value);
}

function assertProductionReady(
  data: z.infer<typeof AppConfigSchema>,
  env: NodeJS.ProcessEnv,
): void {
  if (data.NODE_ENV !== 'production') return;

  const problems: string[] = [];
  if (!data.SMTP_USER || !data.SMTP_PASS) problems.push('SMTP_USER and SMTP_PASS are required');
  if (data.STORAGE_DRIVER !== 'minio') problems.push('STORAGE_DRIVER must be minio (S3-compatible)');
  if (!data.PAYU_MERCHANT_KEY || !data.PAYU_MERCHANT_SALT) {
    problems.push('PAYU_MERCHANT_KEY and PAYU_MERCHANT_SALT are required');
  }
  if (data.PAYU_STUB === 'true') problems.push('PAYU_STUB must be off');
  if (looksLocal(data.CORS_ORIGIN) || looksLocal(data.FRONTEND_URL)) {
    problems.push('CORS_ORIGIN and FRONTEND_URL must be public URLs');
  }
  const apiPublic = data.API_PUBLIC_URL ?? '';
  if (!apiPublic || looksLocal(apiPublic)) problems.push('API_PUBLIC_URL must be a public URL');
  if (!env.TRUST_PROXY?.trim()) problems.push('TRUST_PROXY is required');
  if (!env.METRICS_TOKEN?.trim()) problems.push('METRICS_TOKEN is required');

  if (problems.length) {
    throw new Error(`Invalid production environment:\n${problems.map((line) => `  ${line}`).join('\n')}`);
  }
}
