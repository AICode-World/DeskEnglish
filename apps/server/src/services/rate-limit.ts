/** 数据库级固定窗口限流，适用于多实例部署。 */
import { client } from '../db/index';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export async function consumeRateLimit(
  key: string,
  limit: number,
  windowSeconds: number
): Promise<RateLimitResult> {
  const now = Date.now();
  const threshold = new Date(now - windowSeconds * 1000);
  if (Math.random() < 0.01) {
    await client`
      DELETE FROM english_study_auth_rate_limits
      WHERE window_started_at < now() - interval '1 day'
    `;
  }
  const rows = await client<{ attempts: number; window_started_at: Date }[]>`
    INSERT INTO english_study_auth_rate_limits
      (key, window_started_at, attempts)
    VALUES (${key}, now(), 1)
    ON CONFLICT (key) DO UPDATE SET
      window_started_at = CASE
        WHEN english_study_auth_rate_limits.window_started_at < ${threshold}
        THEN now()
        ELSE english_study_auth_rate_limits.window_started_at
      END,
      attempts = CASE
        WHEN english_study_auth_rate_limits.window_started_at < ${threshold}
        THEN 1
        ELSE english_study_auth_rate_limits.attempts + 1
      END
    RETURNING attempts, window_started_at
  `;
  const row = rows[0];
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((new Date(row.window_started_at).getTime() + windowSeconds * 1000 - now) / 1000)
  );
  return {
    allowed: row.attempts <= limit,
    remaining: Math.max(0, limit - row.attempts),
    retryAfterSeconds: Math.min(retryAfterSeconds, windowSeconds),
  };
}

export async function clearRateLimit(key: string): Promise<void> {
  await client`DELETE FROM english_study_auth_rate_limits WHERE key = ${key}`;
}
