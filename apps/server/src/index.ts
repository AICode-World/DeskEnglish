/**
 * Hono 服务端入口
 * 路由：/api/auth/*（认证） /api/sync（同步） /api/ai/*（AI） /api/me（账号）
 */
import 'dotenv/config';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { authRoutes } from './routes/auth';
import { syncRoutes } from './routes/sync';
import { aiRoutes } from './routes/ai';
import { meRoutes } from './routes/me';
import { requireAuth, type AuthVariables } from './middleware/auth';

const app = new Hono<{ Variables: AuthVariables }>();

/** 中间件 */
app.use('*', logger());
app.use(
  '/api/*',
  cors({
    origin: (process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173,tauri://localhost').split(','),
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  })
);

/** 健康检查（无需认证） */
app.get('/health', (c) => c.json({ status: 'ok', service: 'desk-english-server' }));

/** 认证路由（无需 token） */
app.route('/api/auth', authRoutes);

/** 受保护路由（需 access token） */
const protectedApp = new Hono<{ Variables: AuthVariables }>();
protectedApp.use('*', requireAuth);
protectedApp.route('/sync', syncRoutes);
protectedApp.route('/ai', aiRoutes);
protectedApp.route('/me', meRoutes);
app.route('/api', protectedApp);

/** 统一错误处理 */
app.onError((err, c) => {
  console.error('[server] 未捕获异常:', err);
  return c.json({ error: 'INTERNAL_ERROR', message: '服务器内部错误' }, 500);
});

app.notFound((c) => c.json({ error: 'NOT_FOUND', message: '接口不存在' }, 404));

const port = Number(process.env.PORT ?? 8787);
console.log(`[server] 启动于 http://localhost:${port}`);
serve({ fetch: app.fetch, port });
