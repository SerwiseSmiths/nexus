import { z } from 'zod';
import { ConfigLoader } from './configLoader';
import { logger } from '@/utils/logger';

const envSchema = z.object({
  NODE_ENV: z.enum(['local', 'development', 'production', 'test']).default('local'),
  PORT: z.string().transform(Number).default(3000),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'http', 'debug']).default('info'),
  DATABASE_URL: z.string().url(),
  DIRECT_URL: z.string().url().optional(),
  CORS_ORIGIN: z.string().default('*'),
  JWT_SECRET: z.string().min(8),
  JWT_ACCESS_EXPIRY: z.string().default('30d'),
  JWT_REFRESH_EXPIRY: z.string().default('60d'),
  HANUOTP_API_KEY: z.string().optional(),
  HANUOTP_TEMPLATE_SID: z.string().default('default'),
  CLOUDINARY_CLOUD_NAME: z.string().min(1),
  CLOUDINARY_API_KEY: z.string().min(1),
  CLOUDINARY_API_SECRET: z.string().min(1),
  OLA_MAPS_API_KEY: z.string().min(1),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  // Secret channel watchtower listens on for every realtime event (see
  // RealtimeService.emitToAdmin). Broadcast channels are joinable by anyone holding
  // the anon key, so this must be unguessable — unset disables the admin mirror.
  // No length check here on purpose: envSchema.parse runs at boot, and a bad value for an
  // optional live-feed must never stop nexus from starting (see emitToAdmin instead).
  SUPABASE_ADMIN_CHANNEL: z.string().optional(),
  STRAPI_URL: z.string().url().default('http://localhost:1337'),
  STRAPI_API_TOKEN: z.string().optional(),
  // TTL for the in-memory cache in front of watchtower's CMS reads (strapi.service.ts) —
  // a backstop so cached content self-heals even if an invalidation call from watchtower
  // is ever missed. Explicit invalidation (POST /cache/invalidate, see cache.route.ts)
  // clears entries immediately on write, well before this expires.
  CACHE_TTL_SECONDS: z.string().transform(Number).default(300),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  APP_URL: z.string().url().optional(),
  // Separate deploy keys per app — enforces that a radix deploy can only
  // touch radix-* channels and a serwise deploy can only touch serwise-*
  // channels (see otaServer.service.ts's scopedDatabaseForApp).
  RADIX_OTA_DEPLOY_API_KEY: z.string().min(32),
  SERWISE_OTA_DEPLOY_API_KEY: z.string().min(32),
  // Server-side rollback floor: no bundle created before this date is ever
  // servable again (including explicit rollback), regardless of what
  // minBundleId a client request sends. Defaults to the policy's original
  // cutoff so the floor still applies even if Firebase Remote Config is
  // ever missing this key for an environment (dev/prod) — never silently
  // falls back to "no floor at all".
  OTA_MIN_BUNDLE_DATE: z.string().datetime().default('2026-01-01T00:00:00Z'),
  // Complaint auto-assignment tuning (docs/complaint-assignment-algorithm.md §9).
  // All optional with defaults, so a missing Remote Config key never blocks boot.
  ASSIGNMENT_MAX_DISTANCE_KM: z.string().transform(Number).default(15),
  ASSIGNMENT_MAX_OPEN_JOBS: z.string().transform(Number).default(4),
  ASSIGNMENT_OFFER_TIMEOUT_MINUTES: z.string().transform(Number).default(5),
  ASSIGNMENT_WORKLOAD_WINDOW_DAYS: z.string().transform(Number).default(7),
  ASSIGNMENT_MISSED_OFFERS_BEFORE_OFF_DUTY: z.string().transform(Number).default(3),
  // Unassigned complaints older than this are left for an admin instead of
  // being auto-offered when a provider comes on duty.
  ASSIGNMENT_WAITING_MAX_AGE_DAYS: z.string().transform(Number).default(7),
  // Daily pool release (docs/complaint-assignment-algorithm.md §7): at this
  // IST hour, pooled complaints someone declined start a new round, so the
  // providers who declined them become eligible again (ranked last).
  ASSIGNMENT_POOL_RELEASE_HOUR_IST: z.string().transform(Number).default(9),
  // Push hours (IST, [start, end)): inside them every on-duty provider is
  // offered complaints and gets the push even with the app closed. Outside
  // them only on-duty providers with the app open (a heartbeat within
  // ASSIGNMENT_ONLINE_WINDOW_SECONDS) are offered; the rest get waiting
  // complaints when they open the app. start > end wraps past midnight.
  ASSIGNMENT_PUSH_HOURS_START_IST: z.string().transform(Number).default(9),
  ASSIGNMENT_PUSH_HOURS_END_IST: z.string().transform(Number).default(17),
  ASSIGNMENT_ONLINE_WINDOW_SECONDS: z.string().transform(Number).default(150),
  // A round that started less than this long before the release time is
  // left alone until the next day's release (no re-offering a job someone
  // declined minutes ago).
  ASSIGNMENT_POOL_MIN_ROUND_MINUTES: z.string().transform(Number).default(60),
  // Shared secret for POST /jobs/assignment-sweep (an external scheduler or
  // Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`). Unset disables
  // that endpoint.
  CRON_SECRET: z.string().optional(),
  // Provider locations (docs/provider-location.md). Unset = location tracking
  // is off: its endpoints answer 503 and nothing else is affected.
  MONGODB_URI: z.string().optional(),
  MONGODB_DB_NAME: z.string().default('serwise_location'),
});

export type Config = z.infer<typeof envSchema>;

// Keys with no `.optional()`/`.default()` — these must resolve to a real value for
// envSchema.parse() to succeed. Drives ConfigLoader's fast-path (see configLoader.ts):
// once every one of these is set directly as a Vercel/local env var, cold starts skip
// the Firebase Remote Config network round trip entirely.
const REQUIRED_ENV_KEYS = Object.keys(envSchema.shape).filter(
  (key) => !envSchema.shape[key as keyof typeof envSchema.shape].isOptional(),
);

let config: any = {
  port: 3000,
  cors: {
    origin: '*',
  },
  jwt: {},
  hanuOtp: {},
};

export const initializeConfig = async () => {
  await ConfigLoader.init(REQUIRED_ENV_KEYS);

  // Resolve all keys from the schema using the prefix logic
  const resolvedEnv: any = {};
  const schemaKeys = Object.keys(envSchema.shape);

  for (const key of schemaKeys) {
    resolvedEnv[key] = ConfigLoader.resolve(key);
  }

  const parsed = envSchema.parse(resolvedEnv);

  // Inject resolved variables into process.env for Prisma
  process.env.DATABASE_URL = parsed.DATABASE_URL;
  if (parsed.DIRECT_URL) {
    process.env.DIRECT_URL = parsed.DIRECT_URL;
  }

  // Map to the final config object structure
  Object.assign(config, {
    env: parsed.NODE_ENV,
    port: parsed.PORT,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    directUrl: parsed.DIRECT_URL,
    cors: {
      origin: parsed.CORS_ORIGIN,
    },
    jwt: {
      secret: parsed.JWT_SECRET,
      accessExpiry: parsed.JWT_ACCESS_EXPIRY,
      refreshExpiry: parsed.JWT_REFRESH_EXPIRY,
    },
    hanuOtp: {
      apiKey: parsed.HANUOTP_API_KEY,
      templateSid: parsed.HANUOTP_TEMPLATE_SID,
    },
    cloudinary: {
      cloudName: parsed.CLOUDINARY_CLOUD_NAME,
      apiKey: parsed.CLOUDINARY_API_KEY,
      apiSecret: parsed.CLOUDINARY_API_SECRET,
    },
    olaMapsApiKey: parsed.OLA_MAPS_API_KEY,
    supabase: {
      url: parsed.SUPABASE_URL,
      serviceRoleKey: parsed.SUPABASE_SERVICE_ROLE_KEY,
      adminChannel: parsed.SUPABASE_ADMIN_CHANNEL,
    },
    strapiUrl: parsed.STRAPI_URL,
    strapiApiToken: parsed.STRAPI_API_TOKEN,
    cache: {
      ttlSeconds: parsed.CACHE_TTL_SECONDS,
    },
    razorpay: {
      keyId:         parsed.RAZORPAY_KEY_ID,
      keySecret:     parsed.RAZORPAY_KEY_SECRET,
      webhookSecret: parsed.RAZORPAY_WEBHOOK_SECRET,
    },
    appUrl: parsed.APP_URL,
    ota: {
      radixDeployApiKey: parsed.RADIX_OTA_DEPLOY_API_KEY,
      serwiseDeployApiKey: parsed.SERWISE_OTA_DEPLOY_API_KEY,
      minBundleDate: parsed.OTA_MIN_BUNDLE_DATE,
    },
    assignment: {
      maxDistanceKm:             parsed.ASSIGNMENT_MAX_DISTANCE_KM,
      maxOpenJobs:               parsed.ASSIGNMENT_MAX_OPEN_JOBS,
      offerTimeoutMinutes:       parsed.ASSIGNMENT_OFFER_TIMEOUT_MINUTES,
      workloadWindowDays:        parsed.ASSIGNMENT_WORKLOAD_WINDOW_DAYS,
      missedOffersBeforeOffDuty: parsed.ASSIGNMENT_MISSED_OFFERS_BEFORE_OFF_DUTY,
      waitingMaxAgeDays:         parsed.ASSIGNMENT_WAITING_MAX_AGE_DAYS,
      poolReleaseHourIst:        parsed.ASSIGNMENT_POOL_RELEASE_HOUR_IST,
      poolMinRoundMinutes:       parsed.ASSIGNMENT_POOL_MIN_ROUND_MINUTES,
      pushHoursStartIst:         parsed.ASSIGNMENT_PUSH_HOURS_START_IST,
      pushHoursEndIst:           parsed.ASSIGNMENT_PUSH_HOURS_END_IST,
      onlineWindowSeconds:       parsed.ASSIGNMENT_ONLINE_WINDOW_SECONDS,
    },
    cronSecret: parsed.CRON_SECRET,
    mongo: {
      uri:    parsed.MONGODB_URI,
      dbName: parsed.MONGODB_DB_NAME,
    },
  });

  return config;
};

export { config };

const POLL_INTERVAL_MS = 5 * 60 * 1_000;
let _pollingId: ReturnType<typeof setInterval> | null = null;

export const startConfigPolling = (): void => {
  if (ConfigLoader.getEnv() === 'local' || _pollingId !== null) return;

  _pollingId = setInterval(async () => {
    try {
      await ConfigLoader.refresh();

      const schemaKeys = Object.keys(envSchema.shape) as string[];
      const resolvedEnv: Record<string, string | undefined> = {};
      for (const key of schemaKeys) {
        resolvedEnv[key] = ConfigLoader.resolve(key);
      }

      const parsed = envSchema.parse(resolvedEnv);

      Object.assign(config, {
        supabase:    { url: parsed.SUPABASE_URL, serviceRoleKey: parsed.SUPABASE_SERVICE_ROLE_KEY, adminChannel: parsed.SUPABASE_ADMIN_CHANNEL },
        cloudinary:  { cloudName: parsed.CLOUDINARY_CLOUD_NAME, apiKey: parsed.CLOUDINARY_API_KEY, apiSecret: parsed.CLOUDINARY_API_SECRET },
        hanuOtp:     { apiKey: parsed.HANUOTP_API_KEY, templateSid: parsed.HANUOTP_TEMPLATE_SID },
        razorpay:    { keyId: parsed.RAZORPAY_KEY_ID, keySecret: parsed.RAZORPAY_KEY_SECRET, webhookSecret: parsed.RAZORPAY_WEBHOOK_SECRET },
        olaMapsApiKey: parsed.OLA_MAPS_API_KEY,
        strapiUrl:   parsed.STRAPI_URL,
        strapiApiToken: parsed.STRAPI_API_TOKEN,
        cache:       { ttlSeconds: parsed.CACHE_TTL_SECONDS },
        appUrl:      parsed.APP_URL,
      });

      logger.info('[Config] Background poll: config refreshed from Remote Config');
    } catch (error) {
      logger.warn('[Config] Background poll failed:', error);
    }
  }, POLL_INTERVAL_MS);
};
