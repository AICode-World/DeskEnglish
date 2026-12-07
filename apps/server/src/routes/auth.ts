/**
 * 认证路由：注册、登录、发送验证码、重置密码、刷新 token
 * 支持 邮箱/手机号 × 密码/验证码 四种组合
 */
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { zValidator } from '@hono/zod-validator';
import { and, eq, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '../db/index';
import { users, devices } from '@desk-english/shared/schema';
import {
  registerSchema,
  loginSchema,
  sendCodeSchema,
  resetPasswordSchema,
  refreshSchema,
  VERIFY_CODE_ENABLED,
  type AuthResponse,
} from '@desk-english/shared/contracts';
import {
  hashPassword,
  verifyPassword,
  issueTokens,
  verifyRefreshToken,
} from '../services/auth';
import { sendVerifyCode, verifyCode } from '../services/verify-code';

export const authRoutes = new Hono();

/** 统一错误响应 */
const fail = (c: Context, status: ContentfulStatusCode, message: string, error = 'AUTH_ERROR') =>
  c.json({ error, message }, status);

/** 验证码通道关闭时的统一回应：明确告诉客户端「别走这条路」，而不是含糊报错 */
const codeDisabled = (c: Context) =>
  fail(c, 403, '验证码登录暂未开放，请使用密码登录', 'CODE_LOGIN_DISABLED');

/** 根据标识（邮箱或手机号）查用户 */
async function findUserBy(target: { email?: string; phone?: string }) {
  const conditions = [];
  if (target.email) conditions.push(eq(users.email, target.email));
  if (target.phone) conditions.push(eq(users.phone, target.phone));
  if (conditions.length === 0) return null;
  const rows = await db.select().from(users).where(or(...conditions)).limit(1);
  return rows[0] ?? null;
}

/** 登记设备（登录/注册时调用） */
async function upsertDevice(userId: string, deviceId: string, platform: string) {
  await db
    .insert(devices)
    .values({ id: deviceId, userId, platform, lastSeenAt: new Date() })
    .onConflictDoUpdate({
      target: devices.id,
      set: { lastSeenAt: new Date(), platform },
    });
}

/** 构造认证响应 */
function authResponse(user: any, deviceId: string): AuthResponse {
  const tokens = issueTokens(user.id, deviceId);
  return {
    tokenType: 'Bearer',
    ...tokens,
    user: {
      id: user.id,
      email: user.email,
      phone: user.phone,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
    },
  };
}

/** POST /api/auth/send-code —— 发送验证码 */
authRoutes.post('/send-code', zValidator('json', sendCodeSchema), async (c) => {
  if (!VERIFY_CODE_ENABLED) return codeDisabled(c);

  const { target, channel, scene } = c.req.valid('json');
  const result = await sendVerifyCode(target, channel, scene);
  return result.ok
    ? c.json({ ok: true })
    : fail(c, 429, result.message ?? '发送失败', 'RATE_LIMITED');
});

/** POST /api/auth/register —— 注册（标识 + 密码或验证码） */
authRoutes.post('/register', zValidator('json', registerSchema), async (c) => {
  const body = c.req.valid('json');

  // 通道关闭期间不接受验证码注册，避免客户端拿不到码却一直在校验失败
  if (body.code && !VERIFY_CODE_ENABLED) return codeDisabled(c);

  // 若用验证码，先校验（场景固定 register，防止跨场景复用）
  if (body.code) {
    const target = body.email ?? body.phone!;
    const ok = await verifyCode(target, 'register', body.code);
    if (!ok) return fail(c, 400, '验证码错误或已过期', 'INVALID_CODE');
  }

  // 检查标识是否已存在
  const existing = await findUserBy(body);
  if (existing) return fail(c, 409, '该邮箱或手机号已注册', 'ALREADY_EXISTS');

  const userId = randomUUID();
  const passwordHash = body.password ? await hashPassword(body.password) : null;
  const isEmail = Boolean(body.email);

  try {
    const inserted = await db
      .insert(users)
      .values({
        id: userId,
        email: body.email ?? null,
        phone: body.phone ?? null,
        passwordHash,
        emailVerified: isEmail && Boolean(body.code),
        phoneVerified: !isEmail && Boolean(body.code),
      })
      .returning();

    await upsertDevice(userId, body.deviceId, body.platform);
    return c.json(authResponse(inserted[0], body.deviceId), 201);
  } catch (err) {
    console.error('[register] 失败:', err);
    return fail(c, 500, '注册失败', 'INTERNAL_ERROR');
  }
});

/** POST /api/auth/login —— 登录（邮箱/手机号 + 密码/验证码） */
authRoutes.post('/login', zValidator('json', loginSchema), async (c) => {
  const body = c.req.valid('json');
  const user = await findUserBy(body);
  // 账号不存在与密码错误给同一响应，避免用登录接口枚举已注册的邮箱/手机号
  if (!user) return fail(c, 401, '账号或密码不正确', 'INVALID_CREDENTIALS');
  if (user.status !== 'active') return fail(c, 403, '账号已被禁用', 'ACCOUNT_DISABLED');

  if (body.code && !VERIFY_CODE_ENABLED) return codeDisabled(c);

  if (body.code) {
    // 验证码登录：账号不存在 register 流程会自动注册；这里账号已存在则校验 code
    const target = body.email ?? body.phone!;
    const ok = await verifyCode(target, 'login', body.code);
    if (!ok) return fail(c, 400, '验证码错误或已过期', 'INVALID_CODE');
  } else if (body.password) {
    const ok = await verifyPassword(user.passwordHash, body.password);
    if (!ok) return fail(c, 401, '账号或密码不正确', 'INVALID_CREDENTIALS');
  } else {
    return fail(c, 400, '需要提供密码或验证码', 'MISSING_CREDENTIAL');
  }

  await upsertDevice(user.id, body.deviceId, body.platform);
  return c.json(authResponse(user, body.deviceId));
});

/** POST /api/auth/reset-password —— 通过验证码重置密码 */
authRoutes.post('/reset-password', zValidator('json', resetPasswordSchema), async (c) => {
  // 重置密码依赖验证码，通道关闭期间这条路径走不通，直接说明原因
  if (!VERIFY_CODE_ENABLED) return codeDisabled(c);

  const { target, code, newPassword } = c.req.valid('json');
  const ok = await verifyCode(target, 'reset', code);
  if (!ok) return fail(c, 400, '验证码错误或已过期', 'INVALID_CODE');

  const isEmail = target.includes('@');
  const user = await findUserBy(isEmail ? { email: target } : { phone: target });
  if (!user) return fail(c, 404, '账号不存在', 'USER_NOT_FOUND');

  await db
    .update(users)
    .set({ passwordHash: await hashPassword(newPassword), updatedAt: new Date() })
    .where(eq(users.id, user.id));
  return c.json({ ok: true });
});

/** POST /api/auth/refresh —— 刷新 access token */
authRoutes.post('/refresh', zValidator('json', refreshSchema), async (c) => {
  const { refreshToken } = c.req.valid('json');
  const payload = verifyRefreshToken(refreshToken);
  if (!payload) return fail(c, 401, 'refresh token 无效或已过期', 'INVALID_TOKEN');

  const user = await db.select().from(users).where(eq(users.id, payload.uid)).limit(1);
  if (user.length === 0 || user[0].status !== 'active') {
    return fail(c, 401, '账号不可用', 'ACCOUNT_DISABLED');
  }

  const tokens = issueTokens(payload.uid, payload.did);
  return c.json({ tokenType: 'Bearer', ...tokens });
});
