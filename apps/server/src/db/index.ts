/**
 * 数据库连接。
 *
 * 用户数据隔离的约定：每个路由从 token 取 userId（requireAuth 注入到
 * c.get('userId')），并在 WHERE 里显式带上 eq(<表>.userId, userId)；
 * 不要接受客户端传入的 userId。
 */
import 'dotenv/config';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '@desk-english/shared/schema';

const databaseUrl =
  process.env.DATABASE_URL ?? 'postgres://user:pass@localhost:5432/desk_english';

/** postgres.js 客户端：生产环境限制连接池大小，避免多实例打爆 PG */
export const client = postgres(databaseUrl, {
  max: Number(process.env.DB_POOL_MAX ?? 10),
  idle_timeout: 20,
  connect_timeout: 10,
});

/** Drizzle 实例，注入完整 schema 供关系查询使用 */
export const db = drizzle(client, { schema });

