/**
 * 认证中间件：从 Authorization: Bearer <token> 解析 uid/did
 * 所有需要登录的路由挂载此中间件，uid 注入到 context Variables
 */
import { createMiddleware } from 'hono/factory';
import { sessionAllowsAccess, verifyAccessToken } from '../services/auth';

/** 认证后的上下文变量类型 */
export interface AuthVariables {
  userId: string;
  deviceId: string;
}

/** requireAuth 中间件：校验 access token */
export const requireAuth = createMiddleware<{ Variables: AuthVariables }>(async (c, next) => {
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    return c.json({ error: 'UNAUTHORIZED', message: '缺少 Bearer token' }, 401);
  }
  const token = header.slice(7);
  const payload = verifyAccessToken(token);
  if (!payload || !(await sessionAllowsAccess(payload))) {
    return c.json({ error: 'UNAUTHORIZED', message: 'token 无效或已过期' }, 401);
  }
  c.set('userId', payload.uid);
  c.set('deviceId', payload.did);
  await next();
});

/**
 * optionalAuth 中间件：有有效 token 就注入用户身份，没有或失效也继续。
 * 用于匿名可提交的接口（意见反馈）；token 失效不该挡住用户说话。
 */
export const optionalAuth = createMiddleware<{ Variables: AuthVariables }>(async (c, next) => {
  const header = c.req.header('Authorization');
  if (header?.startsWith('Bearer ')) {
    const payload = verifyAccessToken(header.slice(7));
    if (payload && (await sessionAllowsAccess(payload))) {
      c.set('userId', payload.uid);
      c.set('deviceId', payload.did);
    }
  }
  await next();
});
