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

  return {
    isProduction,
    jwtSecret: secret || DEV_JWT_SECRET,
    accessTtl: Number(env.JWT_ACCESS_TTL ?? 7200),
    refreshTtl: Number(env.JWT_REFRESH_TTL ?? 2592000),
  };
}

/** 进程内共享的配置实例 */
export const config: RuntimeConfig = readConfig();
