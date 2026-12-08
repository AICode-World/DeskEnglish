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
  issueSessionTokens,
  verifyRefreshToken,
  rotateSessionTokens,
  revokeSession,
  revokeAllSessions,
} from '../services/auth';
import { clearRateLimit, consumeRateLimit } from '../services/rate-limit';
import { sendVerifyCode, verifyCode } from '../services/verify-code';

export const authRoutes = new Hono();

/** 统一错误响应 */
const fail = (c: Context, status: ContentfulStatusCode, message: string, error = 'AUTH_ERROR') =>
  c.json({ error, message }, status);

/** 验证码通道关闭时的统一回应：明确告诉客户端「别走这条路」，而不是含糊报错 */
const codeDisabled = (c: Context) =>
  fail(c, 403, '验证码登录暂未开放，请使用密码登录', 'CODE_LOGIN_DISABLED');

/** 固定 Argon2id 哈希：账号不存在时也执行一次校验，降低账号枚举的时序信号。 */
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$tfbtQexP8bJ9OxPT/qWXDw$kn7H+7Ex4uaEZEISoZ6eRSX1G+tuFRVdxsDG5YQ/lNQ';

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
      set: { userId, lastSeenAt: new Date(), platform },
    });
}

/** 构造认证响应 */
async function authResponse(user: any, deviceId: string): Promise<AuthResponse> {
  const tokens = await issueSessionTokens(user.id, deviceId, user.tokenVersion);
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
  const rateKey = `register:${body.email ?? body.phone}`;
  const rate = await consumeRateLimit(rateKey, 5, 15 * 60);
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds));
    return fail(c, 429, '注册尝试过于频繁，请稍后再试', 'RATE_LIMITED');
  }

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
    await clearRateLimit(rateKey).catch(() => {});
    return c.json(await authResponse(inserted[0], body.deviceId), 201);
  } catch (err) {
    console.error('[register] 失败:', err);
    return fail(c, 500, '注册失败', 'INTERNAL_ERROR');
  }
});

/** POST /api/auth/login —— 登录（邮箱/手机号 + 密码/验证码） */
authRoutes.post('/login', zValidator('json', loginSchema), async (c) => {
  const body = c.req.valid('json');
  const target = body.email ?? body.phone!;
  const rateKey = `login:${target}`;
  const rate = await consumeRateLimit(rateKey, 10, 15 * 60);
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds));
    return fail(c, 429, '登录尝试过于频繁，请稍后再试', 'RATE_LIMITED');
  }
  const user = await findUserBy(body);
  // 账号不存在与密码错误给同一响应，避免用登录接口枚举已注册的邮箱/手机号
  if (!user) {
    if (body.password) await verifyPassword(DUMMY_PASSWORD_HASH, body.password);
    return fail(c, 401, '账号或密码不正确', 'INVALID_CREDENTIALS');
  }
  if (user.status !== 'active') return fail(c, 403, '账号已被禁用', 'ACCOUNT_DISABLED');

  if (body.code && !VERIFY_CODE_ENABLED) return codeDisabled(c);

  if (body.code) {
    // 验证码登录：账号不存在 register 流程会自动注册；这里账号已存在则校验 code
    const ok = await verifyCode(target, 'login', body.code);
    if (!ok) return fail(c, 400, '验证码错误或已过期', 'INVALID_CODE');
  } else if (body.password) {
    const ok = await verifyPassword(user.passwordHash, body.password);
    if (!ok) return fail(c, 401, '账号或密码不正确', 'INVALID_CREDENTIALS');
  } else {
    return fail(c, 400, '需要提供密码或验证码', 'MISSING_CREDENTIAL');
  }

  await upsertDevice(user.id, body.deviceId, body.platform);
  await clearRateLimit(rateKey).catch(() => {});
  return c.json(await authResponse(user, body.deviceId));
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

  const passwordHash = await hashPassword(newPassword);
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        passwordHash,
        tokenVersion: user.tokenVersion + 1,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));
  });
  await revokeAllSessions(user.id);
  return c.json({ ok: true });
});

/** POST /api/auth/refresh —— 刷新 access token */
authRoutes.post('/refresh', zValidator('json', refreshSchema), async (c) => {
  const { refreshToken } = c.req.valid('json');
  const payload = verifyRefreshToken(refreshToken);
  if (!payload) return fail(c, 401, 'refresh token 无效或已过期', 'INVALID_TOKEN');
  const rate = await consumeRateLimit(`refresh:${payload.sid}`, 60, 60);
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds));
    return fail(c, 429, '刷新过于频繁，请稍后再试', 'RATE_LIMITED');
  }

  const tokens = await rotateSessionTokens(payload, refreshToken);
  if (!tokens) return fail(c, 401, '会话已失效，请重新登录', 'SESSION_REVOKED');
  return c.json({ tokenType: 'Bearer', ...tokens });
});

/** POST /api/auth/logout —— 仅注销 Refresh Token 对应的当前设备会话 */
authRoutes.post('/logout', zValidator('json', refreshSchema), async (c) => {
  const { refreshToken } = c.req.valid('json');
  const payload = verifyRefreshToken(refreshToken);
  if (payload) await revokeSession(payload.sid);
  return c.json({ ok: true });
});
