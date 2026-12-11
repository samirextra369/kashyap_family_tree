import { z } from 'zod';
import { resolveRedisTarget } from '../../redis/redis-connection';
import { databasePoolMax } from '../../database/pool-config';
import { devLoginEnabled } from '../../modules/auth/dev/dev-login.policy';
import { devHeuristicOnlyScan } from '../../modules/profile/malware-scan.policy';
import { communityReactionConfig, COMMUNITY_REACTION_TYPES, CommunityReactionConfig } from './community-reactions';
import { ProcessRole, processRole } from '../runtime/process-role';

/**
 * Typed, validated application config (backlog E0-2, review A-6).
 *
 * - Validated once at boot; any problem stops startup with a list of variable names.
 * - Error messages never echo values, so secrets cannot leak into logs.
 * - New code reads config through `loadAppConfig()` / the APP_CONFIG provider.
 *   Existing `process.env` readers migrate gradually; their variables are still
 *   validated here so typos and unsafe combinations fail at boot.
 */

const BOOLEAN_FLAGS = [
  'AUTH_DEV_LOGIN_ENABLED', 'MALWARE_SCAN_DEV_HEURISTIC_ONLY', 'USE_PG_MEM', 'USE_REAL_POSTGRES',
  'SEED_ADMINS', 'RUN_ORPHAN_WORKER', 'RUN_LEGACY_MEDIA_WORKER', 'RUN_IMAGE_WORKER', 'CHAT_MEDIA_ENABLED',
  'COMMUNITY_REELS_ENABLED', 'CHAT_CALLS_ENABLED', 'AUTH_EMAIL_PILOT_ENABLED', 'ALLOW_SIMULATED_NOTIFICATIONS',
  'ALLOW_IN_MEMORY_AUTH_FALLBACK', 'MEDIA_S3_FORCE_PATH_STYLE', 'MEDIA_REQUIRE_BUCKET_VERSIONING',
  'SIMULATE_SCANNER_FAILURE', 'USE_SPARROW_SMS', 'MIN_AGE_ENFORCEMENT_ENABLED',
  'AUTH_ACCESS_INVITES_ENFORCED', 'ANALYTICS_ENABLED', 'CALENDAR_REMINDER_EDGES_ENABLED', 'RETENTION_PURGE_ENABLED',
  'IMPORT_PROMOTION_ENABLED', 'BIRTHDAY_NOTIFICATIONS_ENABLED', 'CHAT_INLINE_ATTACHMENTS_ENABLED',
  'COMMUNITY_REACTION_COUNTS_PUBLIC', 'CHAT_BREAK_GLASS_ENABLED',
] as const;

/** Flags that must never be on in a deployed environment. */
const FORBIDDEN_WHEN_DEPLOYED = ['USE_PG_MEM', 'ALLOW_IN_MEMORY_AUTH_FALLBACK', 'SIMULATE_SCANNER_FAILURE'] as const;

const SECRET_MIN = 32;
const NODE_ENVS = ['development', 'test', 'staging', 'production'] as const;
/** Semantic version (major.minor.patch with optional pre-release/build metadata). */
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export type NodeEnv = (typeof NODE_ENVS)[number];

const int = (min: number, max: number) =>
  z.string().trim().regex(/^\d+$/, 'must be a whole number').transform(Number)
    .refine(n => n >= min && n <= max, `must be between ${min} and ${max}`);

const schema = z.object({
  NODE_ENV: z.string().optional().refine(v => v === undefined || (NODE_ENVS as readonly string[]).includes(v),
    `must be one of ${NODE_ENVS.join(', ')}`),
  PORT: int(1, 65535).optional(),
  TRUST_PROXY: z.string().optional().refine(v => v === undefined || v === 'false' || /^[0-5]$/.test(v),
    'must be false or a hop count from 0 to 5'),
  CORS_ORIGINS: z.string().optional().refine(v => v === undefined || v.split(',').map(s => s.trim()).filter(Boolean)
    .every(o => /^https?:\/\/[^/\s]+$/.test(o)), 'must be a comma-separated list of http(s) origins without paths'),
  MIN_APP_VERSION: z.string().trim().optional().refine(v => v === undefined || SEMVER.test(v),
    'must be a semantic version such as 1.4.0'),
  MIN_AGE_YEARS: int(13, 21).optional(),
  CHAT_RESYNC_SECONDS: int(15, 600).optional(),
  CHAT_DEGRADED_POLL_SECONDS: int(2, 30).optional(),
  CHAT_AUTH_RECHECK_SECONDS: int(5, 60).optional(),
  PUSH_BATCH_SIZE: int(1, 500).optional(),
  PUSH_MAX_PARALLEL_BATCHES: int(1, 16).optional(),
  NOTIFICATION_IDLE_INTERVAL_MS: int(1_000, 60_000).optional(),
  NOTIFICATION_BACKLOG_INTERVAL_MS: int(0, 5_000).optional(),
  THROTTLE_LIMIT: int(1, 1_000_000).optional(),
  THROTTLE_TTL_MS: int(1_000, 3_600_000).optional(),
  DATABASE_URL: z.string().optional().refine(v => v === undefined || /^postgres(ql)?:\/\//.test(v),
    'must start with postgres:// or postgresql://'),
  JWT_SECRET: z.string().optional(),
  EMAIL_OTP_HASH_KEY: z.string().optional(),
  ACCESS_INVITE_HASH_KEY: z.string().optional(),
  MEDIA_HMAC_SECRET: z.string().optional(),
  MFA_ENCRYPTION_KEY: z.string().optional(),
  ANALYTICS_HASH_KEY: z.string().optional(),
  ANALYTICS_RETENTION_DAYS: int(1, 3650).optional(),
  COMMUNITY_REACTION_TYPE: z.string().optional().refine(v => v === undefined || v === '' || (COMMUNITY_REACTION_TYPES as readonly string[]).includes(v),
    `must be one of ${COMMUNITY_REACTION_TYPES.join(', ')}`),
}).passthrough();

export interface AppConfig {
  nodeEnv: NodeEnv;
  /** staging or production: real users or real-like data; strictest rules apply. */
  deployed: boolean;
  port: number;
  trustProxy: false | number;
  corsOrigins: string[] | undefined;
  /** Lowest supported app version (ADR-0010); "0.0.0" means no forced upgrade. */
  minAppVersion: string;
  throttle: { limit: number; ttlMs: number };
  /** IAM-08 / D-07 (pending sign-off): reject profile saves below the minimum age. Default off. */
  minAge: { enforcementEnabled: boolean; years: number };
  /** IAM-09 (story E1-3): gate new sign-ups behind access_invites. Default off. */
  auth: { accessInvites: { enforced: boolean; hashKey: string } };
  /** E0-5: chat sockets are pushed by Redis signals; these are the safety nets. */
  chat: { resyncSeconds: number; degradedPollSeconds: number; authRecheckSeconds: number };
  /** E0-6: batched push sends. batchSize is the FCM tokens per call (max 500); the dispatcher polls faster while a backlog exists. */
  push: { batchSize: number; maxParallelBatches: number; idleIntervalMs: number; backlogIntervalMs: number };
  /** E5-5 / A-14: first-party pseudonymous pilot analytics (default off). */
  analytics: { enabled: boolean; hashKey: string; retentionDays: number };
  /** E4-7 / D-12 (pending sign-off): early-event, late-publish coalescing, and opt-in device-tz quiet hours. Default off. */
  calendar: { reminderEdgesEnabled: boolean };
  /** R1-2 / doc 19 section 2: worker retention purge. Default off = dry run (counts only, nothing deleted). */
  retention: { purgeEnabled: boolean };
  /** R1-3 / GEN-14: kill switch for the genealogy import promotion workflow. Default off. */
  importPromotion: { enabled: boolean };
  /** MSG-08 (pending owner sign-off): dual-approved admin break-glass reading of chat content. Default off (endpoints 404). */
  chatBreakGlass: { enabled: boolean };
  /** R1-8 / LIFE-01: kill switch for birthday notifications (AD dates only while D-04 is off). Default off. */
  birthdays: { enabled: boolean };
  /** COM-03 / D-09 (pending sign-off): reaction type (default like) and whether counts are shown to every viewer (default author only). */
  communityReactions: CommunityReactionConfig;
  devLoginEnabled: boolean;
  devHeuristicOnlyScan: boolean;
  /** api | worker | all (default). See platform/runtime/process-role.ts. */
  role: ProcessRole;
}

export class ConfigValidationError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigValidationError';
  }
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const problems: string[] = [];
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) problems.push(`${issue.path.join('.')} ${issue.message}`);
  }
  const nodeEnv = ((NODE_ENVS as readonly string[]).includes(env.NODE_ENV || '') ? env.NODE_ENV : 'development') as NodeEnv;
  const deployed = nodeEnv === 'staging' || nodeEnv === 'production';

  for (const flag of BOOLEAN_FLAGS) {
    const v = env[flag];
    if (v !== undefined && v !== '' && v !== 'true' && v !== 'false') problems.push(`${flag} must be true or false`);
  }

  const accessInvitesEnforced = env.AUTH_ACCESS_INVITES_ENFORCED === 'true';
  const accessInviteHashKey = (env.ACCESS_INVITE_HASH_KEY || '').trim();
  if (accessInvitesEnforced && accessInviteHashKey.length < SECRET_MIN) {
    problems.push(`ACCESS_INVITE_HASH_KEY is required when AUTH_ACCESS_INVITES_ENFORCED=true and must be at least ${SECRET_MIN} characters`);
  }

  const analyticsEnabled = env.ANALYTICS_ENABLED === 'true';
  const analyticsHashKey = (env.ANALYTICS_HASH_KEY || '').trim();
  if (analyticsEnabled && analyticsHashKey.length < SECRET_MIN) {
    problems.push(`ANALYTICS_HASH_KEY is required when ANALYTICS_ENABLED=true and must be at least ${SECRET_MIN} characters`);
  }

  if (deployed) {
    if ((env.JWT_SECRET || '').trim().length < SECRET_MIN) problems.push(`JWT_SECRET is required in ${nodeEnv} and must be at least ${SECRET_MIN} characters`);
    for (const key of ['EMAIL_OTP_HASH_KEY', 'ACCESS_INVITE_HASH_KEY', 'MEDIA_HMAC_SECRET', 'MFA_ENCRYPTION_KEY', 'ANALYTICS_HASH_KEY'] as const) {
      if (env[key] !== undefined && env[key]!.trim().length < SECRET_MIN) problems.push(`${key} must be at least ${SECRET_MIN} characters in ${nodeEnv}`);
    }
    for (const flag of FORBIDDEN_WHEN_DEPLOYED) if (env[flag] === 'true') problems.push(`${flag} is not allowed in ${nodeEnv}`);
    if (!env.DATABASE_URL && !(env.DB_HOST && env.DB_USER && env.DB_PASSWORD && env.DB_NAME)) {
      problems.push(`DATABASE_URL (or DB_HOST, DB_USER, DB_PASSWORD, DB_NAME) is required in ${nodeEnv}`);
    }
  }

  // Reuse the existing single-purpose validators so the rules live in one place.
  const check = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch (e) { problems.push((e as Error).message); return fallback; } };
  check(() => resolveRedisTarget(env), undefined);
  check(() => databasePoolMax(env), 20);
  const devLogin = check(() => devLoginEnabled(env), false);
  const devScan = check(() => devHeuristicOnlyScan(env), false);
  const role = check(() => processRole(env), 'all' as ProcessRole);

  if (problems.length) throw new ConfigValidationError(problems);

  const data = parsed.success ? parsed.data : ({} as z.infer<typeof schema>);
  return Object.freeze({
    nodeEnv,
    deployed,
    port: data.PORT ?? 3000,
    trustProxy: data.TRUST_PROXY === undefined || data.TRUST_PROXY === 'false' ? false : Number(data.TRUST_PROXY),
    corsOrigins: data.CORS_ORIGINS?.split(',').map(s => s.trim()).filter(Boolean),
    minAppVersion: data.MIN_APP_VERSION ?? '0.0.0',
    throttle: {
      // Tests drive many requests from one IP; keep them unthrottled unless a limit is set explicitly.
      limit: data.THROTTLE_LIMIT ?? (nodeEnv === 'test' ? 1_000_000 : 300),
      ttlMs: data.THROTTLE_TTL_MS ?? 60_000,
    },
    minAge: { enforcementEnabled: env.MIN_AGE_ENFORCEMENT_ENABLED === 'true', years: data.MIN_AGE_YEARS ?? 16 },
    auth: { accessInvites: { enforced: accessInvitesEnforced, hashKey: accessInviteHashKey } },
    chat: { resyncSeconds: data.CHAT_RESYNC_SECONDS ?? 60, degradedPollSeconds: data.CHAT_DEGRADED_POLL_SECONDS ?? 5, authRecheckSeconds: data.CHAT_AUTH_RECHECK_SECONDS ?? 10 },
    push: { batchSize: data.PUSH_BATCH_SIZE ?? 500, maxParallelBatches: data.PUSH_MAX_PARALLEL_BATCHES ?? 4,
      idleIntervalMs: data.NOTIFICATION_IDLE_INTERVAL_MS ?? 5000, backlogIntervalMs: data.NOTIFICATION_BACKLOG_INTERVAL_MS ?? 250 },
    analytics: { enabled: analyticsEnabled, hashKey: analyticsHashKey, retentionDays: data.ANALYTICS_RETENTION_DAYS ?? 395 },
    calendar: { reminderEdgesEnabled: env.CALENDAR_REMINDER_EDGES_ENABLED === 'true' },
    retention: { purgeEnabled: env.RETENTION_PURGE_ENABLED === 'true' },
    importPromotion: { enabled: env.IMPORT_PROMOTION_ENABLED === 'true' },
    chatBreakGlass: { enabled: env.CHAT_BREAK_GLASS_ENABLED === 'true' },
    birthdays: { enabled: env.BIRTHDAY_NOTIFICATIONS_ENABLED === 'true' },
    communityReactions: communityReactionConfig(env),
    devLoginEnabled: devLogin,
    devHeuristicOnlyScan: devScan,
    role,
  });
}

/** ConfigModule `validate` hook: fail boot on invalid config, keep raw values for legacy readers. */
export function validateEnvironment(env: Record<string, unknown>): Record<string, unknown> {
  loadAppConfig(env as NodeJS.ProcessEnv);
  return env;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
