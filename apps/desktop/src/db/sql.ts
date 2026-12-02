/**
 * 数据访问的最小契约。
 *
 * 各仓储只依赖这个接口，不直接引用 Tauri 的数据库插件：
 * 这样 SQL 可以在普通 Node 环境下对着真实 SQLite 验证，
 * 仓储也不绑定某一个运行时的连接方式。
 */
export interface SqlExecutor {
  /** 查询多行 */
  select<T>(sql: string, params?: unknown[]): Promise<T>;
  /** 执行写入、更新或建表 */
  execute(sql: string, params?: unknown[]): Promise<unknown>;
}
