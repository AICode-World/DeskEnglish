/**
 * 同步元数据仓储：设备标识与同步游标。
 *
 * 单行表（id 固定为 1）：一台设备只保留一条记录，
 * device_id 首次生成后不再变化，事件 ID 依赖它保持全局唯一。
 */
import type { SqlExecutor } from './sql';

export interface SyncMeta {
  device_id: string;
  last_sync_at: number;
  local_seq: number;
}

export function createSyncMetaRepository(db: SqlExecutor) {
  /** 获取或初始化同步元数据（device_id 首次生成） */
  async function getSyncMeta(): Promise<SyncMeta> {
    const rows = await db.select<SyncMeta[]>(
      `SELECT device_id, last_sync_at, local_seq FROM english_study_sync_meta WHERE id = 1`
    );
    if (rows.length > 0) return rows[0];

    const deviceId = crypto.randomUUID();
    await db.execute(
      `INSERT INTO english_study_sync_meta (id, device_id, last_sync_at, local_seq)
       VALUES (1, $1, 0, 0)
       ON CONFLICT(id) DO NOTHING`,
      [deviceId]
    );
    const inserted = await db.select<SyncMeta[]>(
      `SELECT device_id, last_sync_at, local_seq FROM english_study_sync_meta WHERE id = 1`
    );
    return inserted[0];
  }

  /** 更新同步游标：只在下行成功之后推进 */
  async function updateSyncCursor(serverTime: number): Promise<void> {
    await db.execute(`UPDATE english_study_sync_meta SET last_sync_at = $1 WHERE id = 1`, [
      serverTime,
    ]);
  }

  return { getSyncMeta, updateSyncCursor };
}
