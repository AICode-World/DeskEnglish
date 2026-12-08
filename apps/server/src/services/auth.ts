/**
 * 认证工具：密码哈希、JWT 签发与校验
 */
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config';
import { db } from '../db/index';
import { authSessions, users } from '@desk-english/shared/schema';
import { and, eq, gt, isNull, lt } from 'drizzle-orm';

/** 密钥与有效期统一来自启动期校验过的配置，不在各处重复读环境变量 */
const JWT_SECRET = config.jwtSecret;
const ACCESS_TTL = config.accessTtl;
const REFRESH_TTL = config.refreshTtl;
const JWT_ISSUER = 'desk-english-server';
const JWT_AUDIENCE = 'desk-english-client';

/** JWT 载荷：uid 用户标识 + did 设备标识 */
export interface JwtPayload extends jwt.JwtPayload {
  uid: string;
  did: string;
  sid: string;
  ver: number;
  type: 'access' | 'refresh';
}

/** 密码哈希（argon2id，抗 GPU 破解） */
export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { type: argon2.argon2id });
}

/** 校验密码 */
export async function verifyPassword(hash: string | null, plain: string): Promise<boolean> {
  if (!hash) return false;
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

function signTokens(userId: string, deviceId: string, sessionId: string, tokenVersion: number) {
  const payload = {
    uid: userId,
    did: deviceId,
    sid: sessionId,
    ver: tokenVersion,
  };
  const accessToken = jwt.sign({ ...payload, type: 'access' }, JWT_SECRET, {
    expiresIn: ACCESS_TTL,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });
  const refreshToken = jwt.sign({ ...payload, type: 'refresh' }, JWT_SECRET, {
    expiresIn: REFRESH_TTL,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL };
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 创建新设备会话；同一用户的同一设备旧会话会先被撤销。 */
export async function issueSessionTokens(
  userId: string,
  deviceId: string,
  tokenVersion: number
) {
  const sessionId = randomUUID();
  const tokens = signTokens(userId, deviceId, sessionId, tokenVersion);
  await db.transaction(async (tx) => {
    await tx
      .update(authSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(authSessions.userId, userId),
          eq(authSessions.deviceId, deviceId),
          isNull(authSessions.revokedAt)
        )
      );
    await tx.delete(authSessions).where(lt(authSessions.expiresAt, new Date()));
    await tx.insert(authSessions).values({
      id: sessionId,
      userId,
      deviceId,
      refreshHash: hashRefreshToken(tokens.refreshToken),
      expiresAt: new Date(Date.now() + REFRESH_TTL * 1000),
    });
  });
  return tokens;
}

/** 轮换 Refresh Token，旧 token 在更新哈希后立即失效。 */
export async function rotateSessionTokens(
  payload: JwtPayload,
  currentRefreshToken: string
) {
  const session = await loadActiveSession(payload);
  if (!session) return null;
  if (session.refreshHash !== hashRefreshToken(currentRefreshToken)) {
    // 旧 Refresh Token 被重放时直接吊销会话，缩小泄露窗口。
    await revokeSession(payload.sid);
    return null;
  }

  const tokens = signTokens(payload.uid, payload.did, payload.sid, payload.ver);
  const updated = await db
    .update(authSessions)
    .set({
      refreshHash: hashRefreshToken(tokens.refreshToken),
      lastUsedAt: new Date(),
    })
    .where(
      and(
        eq(authSessions.id, payload.sid),
        eq(authSessions.refreshHash, hashRefreshToken(currentRefreshToken)),
        isNull(authSessions.revokedAt),
        gt(authSessions.expiresAt, new Date())
      )
    )
    .returning({ id: authSessions.id });
  if (updated.length === 0) return null;
  return tokens;
}

export async function revokeSession(sessionId: string): Promise<void> {
  await db
    .update(authSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(authSessions.id, sessionId), isNull(authSessions.revokedAt)));
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await db
    .update(authSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)));
}

async function loadActiveSession(payload: JwtPayload) {
  if (!payload.sid || !Number.isInteger(payload.ver)) return null;
  const rows = await db
    .select({
      refreshHash: authSessions.refreshHash,
      sessionExpiresAt: authSessions.expiresAt,
      revokedAt: authSessions.revokedAt,
      status: users.status,
      tokenVersion: users.tokenVersion,
    })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(
      and(
        eq(authSessions.id, payload.sid),
        eq(authSessions.userId, payload.uid),
        isNull(authSessions.revokedAt),
        gt(authSessions.expiresAt, new Date())
      )
    )
    .limit(1);
  const row = rows[0];
  if (!row || row.status !== 'active' || row.tokenVersion !== payload.ver) return null;
  return row;
}

/** Access Token 除了签名校验，还必须对应未撤销且版本匹配的会话。 */
export async function sessionAllowsAccess(payload: JwtPayload): Promise<boolean> {
  return (await loadActiveSession(payload)) !== null;
}

/** 校验 access token，返回 uid/did；失败返回 null */
export function verifyAccessToken(token: string): JwtPayload | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET, {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as JwtPayload;
    if (payload.type !== 'access' || !payload.sid || !Number.isInteger(payload.ver)) return null;
    return payload;
  } catch {
    return null;
  }
}

/** 校验 refresh token */
export function verifyRefreshToken(token: string): JwtPayload | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET, {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as JwtPayload;
    if (payload.type !== 'refresh' || !payload.sid || !Number.isInteger(payload.ver)) return null;
    return payload;
  } catch {
    return null;
  }
}
