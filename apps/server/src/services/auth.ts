/**
 * 认证工具：密码哈希、JWT 签发与校验
 */
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { config } from '../config';

/** 密钥与有效期统一来自启动期校验过的配置，不在各处重复读环境变量 */
const JWT_SECRET = config.jwtSecret;
const ACCESS_TTL = config.accessTtl;
const REFRESH_TTL = config.refreshTtl;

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
