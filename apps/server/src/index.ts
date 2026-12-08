/**
 * Hono 服务端入口
 * 路由：/api/auth/*（认证） /api/feedback（反馈） /api/sync（同步） /api/ai/*（AI） /api/me（账号）
 */
import 'dotenv/config';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import { authRoutes } from './routes/auth';
import { feedbackRoutes } from './routes/feedback';
import { syncRoutes } from './routes/sync';
import { aiRoutes } from './routes/ai';
import { meRoutes } from './routes/me';
import { optionalAuth, requireAuth, type AuthVariables } from './middleware/auth';

const app = new Hono<{ Variables: AuthVariables }>();

/** 中间件 */
app.use('*', logger());
app.use(
  '*',
  secureHeaders({
    // API 被 Tauri WebView 跨源调用，跨源访问边界由 CORS 白名单控制。
    crossOriginResourcePolicy: false,
  })
);
/**
 * 允许的来源。
 * Tauri 各平台的应用来源不同，漏一个就会表现为 CORS 错误、请求直接被拦：
 *   - Windows / Android：http://tauri.localhost（或 https://tauri.localhost）
 *   - macOS / Linux：tauri://localhost
 *   - 开发：http://localhost:5173
 * 这几项始终并入白名单，避免生产 .env 少写一条就整机不可用。
 */
const BUILTIN_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
];

const allowedOrigins = [
  ...(process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  ...BUILTIN_ORIGINS,
].filter((o, i, arr) => arr.indexOf(o) === i);

/** 健康检查也在 CORS 范围内：客户端要读响应体判断是否在线 */
app.use(
  '*',
  cors({
    origin: allowedOrigins,
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  })
);
app.use(
  '/api/*',
  bodyLimit({
    maxSize: 2 * 1024 * 1024,
    onError: (c) => c.json({ error: 'PAYLOAD_TOO_LARGE', message: '请求体过大' }, 413),
  })
);

/** 健康检查（无需认证） */
app.get('/health', (c) => c.json({ status: 'ok', service: 'desk-english-server' }));

/** 认证路由（无需 token） */
app.route('/api/auth', authRoutes);

/** 意见反馈（匿名可提交，登录时自动关联用户） */
app.use('/api/feedback', optionalAuth);
app.route('/api/feedback', feedbackRoutes);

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
console.log(`[server] 已启动，监听端口 ${port}`);
// 端口被占用、监听失败等属于启动期致命错误：必须打日志并退出，
// 否则进程会静默挂在那里，客户端只看到「连不上服务器」。
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[server] 监听成功 http://localhost:${info.port}`);
}).on('error', (err) => {
  console.error('[server] 启动失败:', err);
  process.exit(1);
});
