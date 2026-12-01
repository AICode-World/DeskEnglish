/**
 * 认证工具：密码哈希、JWT 签发与校验
 */
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET ?? 'dev-only-secret-change-me';
const ACCESS_TTL = Number(process.env.JWT_ACCESS_TTL ?? 7200);
const REFRESH_TTL = Number(process.env.JWT_REFRESH_TTL ?? 2592000);

/** JWT 载荷：uid 用户标识 + did 设备标识 */
export interface JwtPayload extends jwt.JwtPayload {
  uid: string;
  did: string;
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

/** 签发 access + refresh 双 token */
export function issueTokens(userId: string, deviceId: string) {
  const payload = { uid: userId, did: deviceId };
  const accessToken = jwt.sign({ ...payload, type: 'access' }, JWT_SECRET, {
    expiresIn: ACCESS_TTL,
  });
  const refreshToken = jwt.sign({ ...payload, type: 'refresh' }, JWT_SECRET, {
    expiresIn: REFRESH_TTL,
  });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL };
}

/** 校验 access token，返回 uid/did；失败返回 null */
export function verifyAccessToken(token: string): JwtPayload | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET) as JwtPayload;
    if (payload.type !== 'access') return null;
    return payload;
  } catch {
    return null;
  }
}

/** 校验 refresh token */
export function verifyRefreshToken(token: string): JwtPayload | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET) as JwtPayload;
    if (payload.type !== 'refresh') return null;
    return payload;
  } catch {
    return null;
  }
}
