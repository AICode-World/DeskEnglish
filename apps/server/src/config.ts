/**
 * 运行时配置：集中读取环境变量，在进程启动阶段完成校验。
 *
 * 校验放在模块加载期而不是第一个请求里，配置有问题时进程直接退出，
 * 不带默认值对外服务。令牌密钥尤其如此：缺省值一旦被使用，
 * 任何人拿到源码就能伪造任意用户的令牌。
 */

/** 开发环境的兜底密钥：只在非生产环境生效，且不参与任何持久化 */
const DEV_JWT_SECRET = 'dev-only-secret-change-me';

export interface RuntimeConfig {
  /** 是否生产环境（NODE_ENV=production） */
  isProduction: boolean;
  /** 令牌签名密钥 */
  jwtSecret: string;
  /** access token 有效期（秒） */
  accessTtl: number;
  /** refresh token 有效期（秒） */
  refreshTtl: number;
  /** 服务端代理 AI 释义用的上游地址与模型 */
  aiBaseUrl: string;
  aiModel: string;
  /** 每用户每日调用次数 / token 数上限 */
  aiDailyCallLimit: number;
  aiDailyTokenLimit: number;
}

/**
 * 读一个正整数配置项。写成数字以外的值（如 `AI_DAILY_CALL_LIMIT=abc`）时
 * 回落默认值：直接 Number() 会得到 NaN，比较永远为 false，限流等于被关掉。
 */
function readPositiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * 读取并校验配置。
 * @param env 环境变量来源，默认取 process.env；测试可传入自定义对象
 * @throws 生产环境缺少 JWT_SECRET 时抛错
 */
export function readConfig(env: Record<string, string | undefined> = process.env): RuntimeConfig {
  const isProduction = env.NODE_ENV === 'production';
  const secret = env.JWT_SECRET?.trim();

  if (!secret) {
    if (isProduction) {
      throw new Error(
        '生产环境必须配置 JWT_SECRET（可用 openssl rand -base64 32 生成）：缺少它时令牌可被任意伪造'
      );
    }
  }
  if (isProduction && secret && secret.length < 32) {
    throw new Error('生产环境 JWT_SECRET 至少需要 32 个字符');
  }

  return {
    isProduction,
    jwtSecret: secret || DEV_JWT_SECRET,
    accessTtl: readPositiveNumber(env.JWT_ACCESS_TTL, 7200),
    refreshTtl: readPositiveNumber(env.JWT_REFRESH_TTL, 2592000),
    aiBaseUrl: env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com',
    aiModel: env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat',
    aiDailyCallLimit: readPositiveNumber(env.AI_DAILY_CALL_LIMIT, 100),
    aiDailyTokenLimit: readPositiveNumber(env.AI_DAILY_TOKEN_LIMIT, 500000),
  };
}

/** 进程内共享的配置实例 */
export const config: RuntimeConfig = readConfig();
