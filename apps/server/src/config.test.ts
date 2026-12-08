import { describe, expect, it } from 'vitest';
import { readConfig } from './config';

describe('运行时配置', () => {
  it('生产环境缺少 JWT_SECRET 时拒绝启动', () => {
    expect(() => readConfig({ NODE_ENV: 'production' })).toThrow(/JWT_SECRET/);
  });

  it('生产环境配置了密钥就使用该密钥', () => {
    const cfg = readConfig({
      NODE_ENV: 'production',
      JWT_SECRET: '  real-secret-at-least-32-characters-long  ',
    });
    expect(cfg.isProduction).toBe(true);
    expect(cfg.jwtSecret).toBe('real-secret-at-least-32-characters-long');
  });

  it('生产环境拒绝过短的 JWT_SECRET', () => {
    expect(() =>
      readConfig({ NODE_ENV: 'production', JWT_SECRET: 'too-short' })
    ).toThrow(/至少需要 32/);
  });

  it('非生产环境缺密钥时使用开发兜底，不影响本地起服务', () => {
    const cfg = readConfig({ NODE_ENV: 'development' });
    expect(cfg.isProduction).toBe(false);
    expect(cfg.jwtSecret).not.toBe('');
  });

  it('有效期缺省时按 2 小时 / 30 天计算', () => {
    const cfg = readConfig({ NODE_ENV: 'development' });
    expect(cfg.accessTtl).toBe(7200);
    expect(cfg.refreshTtl).toBe(2592000);
  });
});
