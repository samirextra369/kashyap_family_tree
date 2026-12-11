import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * MSG-07: a member may file at most REPORT_QUOTA_PER_HOUR reports per hour, across chat
 * messages, community posts and comments. Counted per account (not per IP: a family often
 * shares one home network). Serialized per account so parallel requests cannot overshoot.
 */
export const REPORT_QUOTA_PER_HOUR = 20;

/** REPORT_QUOTA_PER_HOUR env (1-1000) overrides the default, e.g. for test suites that file many reports. */
export function reportQuotaPerHour(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.REPORT_QUOTA_PER_HOUR);
  return Number.isInteger(value) && value >= 1 && value <= 1000 ? value : REPORT_QUOTA_PER_HOUR;
}

interface Queryable { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }

export async function assertReportQuota(client: Queryable, userId: string, limit = reportQuotaPerHour()): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('report-quota:' || $1::text))`, [userId]);
  const row = (await client.query(
    `SELECT (SELECT count(*) FROM chat_message_reports WHERE reporter_id = $1 AND created_at > now() - interval '1 hour')
          + (SELECT count(*) FROM community_reports WHERE reporter_user_id = $1 AND created_at > now() - interval '1 hour')
          + (SELECT count(*) FROM community_comment_reports WHERE reporter_user_id = $1 AND created_at > now() - interval '1 hour')
          AS n`, [userId])).rows[0];
  if (Number(row?.n ?? 0) >= limit) {
    throw new HttpException(
      { statusCode: 429, code: 'REPORT_RATE_LIMITED', errorCode: 'REPORT_RATE_LIMITED',
        message: 'You have sent many reports recently. Please try again later.' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
