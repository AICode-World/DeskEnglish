/**
 * 账号路由：GET /api/me（账号信息）、DELETE /api/me（注销并删除全部数据）
 */
import { Hono } from 'hono';
import type { AuthVariables } from '../middleware/auth';
import { eq } from 'drizzle-orm';
import { db } from '../db/index';
import {
  users,
  devices,
  reviewEvents,
  userWordState,
  settings,
  aiUsage,
  feedbacks,
  verifyCodes,
  authSessions,
} from '@desk-english/shared/schema';

export const meRoutes = new Hono<{ Variables: AuthVariables }>();

/** GET /me —— 当前账号信息 */
meRoutes.get('/', async (c) => {
  const userId = c.get('userId');
  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (rows.length === 0) return c.json({ error: 'USER_NOT_FOUND', message: '账号不存在' }, 404);
  const u = rows[0];
  return c.json({
    id: u.id,
    email: u.email,
    phone: u.phone,
    emailVerified: u.emailVerified,
    phoneVerified: u.phoneVerified,
    status: u.status,
    createdAt: u.createdAt,
  });
});

/** DELETE /me —— 注销账号并删除该用户全部数据（合规必需） */
meRoutes.delete('/', async (c) => {
  const userId = c.get('userId');
  try {
    await db.transaction(async (tx) => {
      // 先取用户的邮箱/手机号，用于清理按 target 存储的验证码
      const userRows = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
      const targets = userRows.length
        ? ([userRows[0].email, userRows[0].phone].filter(Boolean) as string[])
        : [];

      // 删除顺序：先子表（有外键），最后 users
      await tx.delete(aiUsage).where(eq(aiUsage.userId, userId));
      await tx.delete(feedbacks).where(eq(feedbacks.userId, userId));
      await tx.delete(settings).where(eq(settings.userId, userId));
      await tx.delete(userWordState).where(eq(userWordState.userId, userId));
      await tx.delete(reviewEvents).where(eq(reviewEvents.userId, userId));
      await tx.delete(authSessions).where(eq(authSessions.userId, userId));
      await tx.delete(devices).where(eq(devices.userId, userId));
      for (const target of targets) {
        await tx.delete(verifyCodes).where(eq(verifyCodes.target, target));
      }
      await tx.delete(users).where(eq(users.id, userId));
    });
    return c.json({ ok: true });
  } catch (err) {
    console.error('[me] 注销失败:', err);
    return c.json({ error: 'DELETE_FAILED', message: '注销失败，请稍后重试' }, 500);
  }
});
