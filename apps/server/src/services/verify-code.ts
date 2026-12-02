/**
 * 验证码服务：生成、发送、校验
 * TODO: sendCode 中的邮件/短信发送为占位实现，拿到服务商凭证后替换
 */
import { randomInt, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../db/index';
import { verifyCodes } from '@desk-english/shared/schema';
import type { VerifyScene } from '@desk-english/shared/contracts';

const CODE_TTL_MS = 5 * 60 * 1000; // 5 分钟有效
const RESEND_LIMIT_MS = 60 * 1000; // 60 秒限发
const MAX_ATTEMPTS = 5; // 单条最多尝试 5 次

/** 验证码哈希（明文不落库，用 SHA-256 + target 加盐） */
function hash(code: string, target: string): string {
  return createHash('sha256').update(`${code}:${target}`).digest('hex');
}

/** 常量时间比较，防时序攻击 */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * 发送入口：根据渠道分发（当前为占位实现）。
 * 占位期间验证码只在本机开发时打到控制台；生产环境绝不输出明文，
 * 否则任何能看日志的人都能登录任意账号。
 */
async function deliver(channel: 'email' | 'sms', target: string, code: string): Promise<void> {
  // TODO: 接入 Resend / 阿里云短信 SDK
  // 邮件：await resend.emails.send({ from, to: target, subject, html })
  // 短信：await aliyunSms.send({ phone: target, signName, templateCode, params: { code } })
  if (process.env.NODE_ENV === 'production') {
    console.warn(`[verify-code] 未接入发送服务商，${channel} 验证码发送被跳过`);
    return;
  }
  console.log(`[verify-code] 发送 ${channel} 到 ${target}: ${code}（仅开发环境，生产不会输出）`);
}

/** 发送验证码：先做限流，再生成并落库 */
export async function sendVerifyCode(
  target: string,
  channel: 'email' | 'sms',
  scene: VerifyScene
): Promise<{ ok: boolean; message?: string }> {
  const now = new Date();

  // 60 秒内同 target 限发一条
  const recent = await db
    .select({ id: verifyCodes.id })
    .from(verifyCodes)
    .where(and(eq(verifyCodes.target, target), gt(verifyCodes.createdAt, new Date(now.getTime() - RESEND_LIMIT_MS))))
    .limit(1);
  if (recent.length > 0) {
    return { ok: false, message: '发送过于频繁，请 60 秒后再试' };
  }

  const code = String(randomInt(100000, 999999));
  await db.insert(verifyCodes).values({
    id: randomUUID(),
    target,
    channel,
    scene,
    codeHash: hash(code, target),
    expiresAt: new Date(now.getTime() + CODE_TTL_MS),
    attemptCount: 0,
    createdAt: now,
  });

  await deliver(channel, target, code);
  return { ok: true };
}

/** 校验验证码：成功返回 true（并标记为已消费），失败返回 false */
export async function verifyCode(
  target: string,
  scene: VerifyScene,
  code: string
): Promise<boolean> {
  const row = await db
    .select()
    .from(verifyCodes)
    .where(
      and(
        eq(verifyCodes.target, target),
        eq(verifyCodes.scene, scene),
        isNull(verifyCodes.consumedAt),
        gt(verifyCodes.expiresAt, new Date())
      )
    )
    // 取最新一条：用户重新发送后，只有新码有效，旧码不该再参与比对
    .orderBy(desc(verifyCodes.createdAt))
    .limit(1);

  if (row.length === 0) return false;
  const record = row[0];
  if (record.attemptCount >= MAX_ATTEMPTS) return false;

  const matched = safeEqual(hash(code, target), record.codeHash);

  // 无论成功与否都累加尝试次数（失败也要计数，防暴力破解）
  await db
    .update(verifyCodes)
    .set({ attemptCount: record.attemptCount + 1 })
    .where(eq(verifyCodes.id, record.id));

  if (!matched) return false;

  // 校验成功：标记消费
  await db
    .update(verifyCodes)
    .set({ consumedAt: new Date() })
    .where(eq(verifyCodes.id, record.id));
  return true;
}
