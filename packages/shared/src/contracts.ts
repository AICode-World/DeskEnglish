/**
 * API 请求/响应契约 —— 由 Drizzle schema 生成 + 手写接口专属Schema
 * 前后端共享，保证类型单一来源
 */
import { createInsertSchema } from 'drizzle-zod';
import { z } from 'zod';
import { reviewEvents, settings } from './schema';

/** 由 schema 自动生成的校验器（数据库层面） */
export const insertEventSchema = createInsertSchema(reviewEvents);
export const updateSettingSchema = createInsertSchema(settings);

/** ============ 认证相关 ============ */

/** 验证码发送场景 */
export const verifySceneSchema = z.enum(['register', 'login', 'reset', 'bind']);
export type VerifyScene = z.infer<typeof verifySceneSchema>;

/** 验证码渠道 */
export const verifyChannelSchema = z.enum(['email', 'sms']);

/** 登录标识基础字段（邮箱或手机号至少一个，由上层 schema refine 保证） */
export const identityFields = {
  email: z.string().email('邮箱格式不正确').optional(),
  phone: z.string().regex(/^\+?[1-9]\d{6,14}$/, '手机号格式不正确').optional(),
};

/** 登录标识校验（单独使用时） */
export const identitySchema = z.object(identityFields).refine((v) => Boolean(v.email || v.phone), {
  message: '邮箱和手机号至少提供一个',
});
export type Identity = z.infer<typeof identitySchema>;

/** 校验标识至少有一个的公共 refine */
const hasIdentity = (v: { email?: string; phone?: string }) => Boolean(v.email || v.phone);

/** 发送验证码请求 */
export const sendCodeSchema = z.object({
  target: z.string().min(1, '接收方不能为空'),
  channel: verifyChannelSchema,
  scene: verifySceneSchema,
});
export type SendCodeInput = z.infer<typeof sendCodeSchema>;

/** 注册请求：标识 + 凭证（密码或验证码二选一） */
export const registerSchema = z
  .object({
    ...identityFields,
    password: z.string().min(8, '密码至少 8 位').optional(),
    code: z.string().length(6, '验证码为 6 位').optional(),
    codeScene: verifySceneSchema.default('register'),
    deviceId: z.string().min(1, '设备标识不能为空'),
    platform: z.enum(['windows', 'android', 'macos', 'ios']).default('windows'),
  })
  .refine(hasIdentity, { message: '邮箱和手机号至少提供一个' })
  .refine((v) => Boolean(v.password || v.code), { message: '密码和验证码至少提供一个' });
export type RegisterInput = z.infer<typeof registerSchema>;

/** 登录请求：标识 + 凭证（密码或验证码二选一） */
export const loginSchema = z
  .object({
    ...identityFields,
    password: z.string().optional(),
    code: z.string().length(6, '验证码为 6 位').optional(),
    deviceId: z.string().min(1, '设备标识不能为空'),
    platform: z.enum(['windows', 'android', 'macos', 'ios']).default('windows'),
  })
  .refine(hasIdentity, { message: '邮箱和手机号至少提供一个' })
  .refine((v) => Boolean(v.password || v.code), { message: '密码和验证码至少提供一个' });
export type LoginInput = z.infer<typeof loginSchema>;

/** 重置密码请求 */
export const resetPasswordSchema = z.object({
  target: z.string().min(1),
  code: z.string().length(6),
  newPassword: z.string().min(8, '新密码至少 8 位'),
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

/** 刷新 token 请求 */
export const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

/** ============ 认证响应 ============ */

/** 登录/注册成功后返回的用户信息（不含敏感字段） */
export const authUserSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  emailVerified: z.boolean(),
  phoneVerified: z.boolean(),
});
export type AuthUser = z.infer<typeof authUserSchema>;

/** 登录/注册响应 */
export const authResponseSchema = z.object({
  tokenType: z.literal('Bearer'),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number().describe('access token 有效期（秒）'),
  user: authUserSchema,
});
export type AuthResponse = z.infer<typeof authResponseSchema>;

/** ============ 同步相关 ============ （详细协议见 sync.ts） */

/** 单条上行事件（比数据库 schema 更严格，userId 从 token 注入不接受客户端传） */
export const syncEventSchema = z.object({
  eventId: z.string().min(1),
  wordId: z.string().min(1),
  grade: z.number().int().min(1).max(4),
  reviewedAt: z.number().int(),
  deviceId: z.string().min(1),
});
export type SyncEvent = z.infer<typeof syncEventSchema>;

/** ============ AI 代理 ============ */

/** AI 释义请求 */
export const aiExplainSchema = z.object({
  word: z.string().min(1).max(100),
  context: z.string().max(500).optional().describe('可选上下文，如例句场景'),
});
export type AiExplainInput = z.infer<typeof aiExplainSchema>;

/** ============ 通用错误响应 ============ */
export const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
