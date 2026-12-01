/**
 * 数据库连接与统一作用域
 * 所有业务查询必须通过 withUser(userId) 注入 user_id 过滤，防止数据隔离漏洞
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

/**
 * 用户作用域封装（务必在涉及用户数据的查询中使用）
 * 用法示例：
 *   const rows = await withUser(userId, (u) =>
 *     db.select().from(reviewEvents).where(eq(reviewEvents.userId, u))
 *   );
 */
export function withUser<T>(userId: string, fn: (uid: string) => Promise<T>): Promise<T> {
  if (!userId) throw new Error('withUser: userId 不能为空');
  return fn(userId);
}

/** 健康检查：启动后探测数据库连通性 */
export async function checkDbConnection(): Promise<boolean> {
  try {
    await client`SELECT 1`;
    return true;
  } catch (err) {
    console.error('[db] 连接失败:', err);
    return false;
  }
}
