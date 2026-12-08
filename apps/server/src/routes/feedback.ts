/**
 * 意见反馈路由：POST /api/feedback
 * 匿名可提交；登录用户由 optionalAuth 从 token 注入 userId。
 */
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { db } from '../db/index';
import { feedbacks } from '@desk-english/shared/schema';
import { feedbackSchema } from '@desk-english/shared/contracts';
import type { AuthVariables } from '../middleware/auth';
import { consumeRateLimit } from '../services/rate-limit';

export const feedbackRoutes = new Hono<{ Variables: AuthVariables }>();

/** 登录用户按 userId，匿名用户按反向代理提供的来源 IP。 */
function rateLimitKey(userId: string | undefined, forwarded?: string, realIp?: string): string {
  if (userId) return `user:${userId}`;
  return `ip:${forwarded?.split(',')[0]?.trim() || realIp || 'anonymous'}`;
}

feedbackRoutes.post('/', zValidator('json', feedbackSchema), async (c) => {
  const userId = (c.get('userId') as string | undefined) ?? undefined;
  const key = rateLimitKey(userId, c.req.header('x-forwarded-for'), c.req.header('x-real-ip'));
  const rate = await consumeRateLimit(`feedback:${key}`, 5, 10 * 60);
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds));
    return c.json({ error: 'RATE_LIMITED', message: '提交太频繁了，请稍后再试' }, 429);
  }

  const input = c.req.valid('json');

  try {
    await db.insert(feedbacks).values({
      id: randomUUID(),
      userId,
      category: input.category,
      content: input.content,
      contact: input.contact ?? null,
      appVersion: input.appVersion ?? null,
      os: input.os ?? null,
      currentBook: input.currentBook ?? null,
      diagnostics: input.diagnostics ? JSON.stringify(input.diagnostics) : null,
      status: 'new',
    });
    return c.json({ ok: true });
  } catch (err) {
    console.error('[feedback] 保存失败:', err);
    return c.json({ error: 'SAVE_FAILED', message: '反馈保存失败，请稍后重试' }, 500);
  }
});
