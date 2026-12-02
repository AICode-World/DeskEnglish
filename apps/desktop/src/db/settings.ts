/**
 * 设置仓储：键值型配置的读写。
 *
 * 设置项以 key/value 存放，新增配置不需要改表结构；
 * 业务层的取值默认值也放在这里，避免散落在界面上。
 */
import type { SqlExecutor } from './sql';

export interface SettingRow {
  value: string;
}

export function createSettingRepository(db: SqlExecutor) {
  /** 读取一项设置；未设置返回 null */
  async function getSetting(key: string): Promise<string | null> {
    const rows = await db.select<SettingRow[]>(
      `SELECT value FROM english_study_settings WHERE key = $1`,
      [key]
    );
    return rows[0]?.value ?? null;
  }

  /** 写入一项设置（不存在则插入） */
  async function setSetting(key: string, value: string): Promise<void> {
    await db.execute(
      `INSERT INTO english_study_settings (key, value, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      [key, value, Date.now()]
    );
  }

  /** 每日学习目标：未设置时取调用方给的默认批量 */
  async function getDailyGoal(fallback: number): Promise<number> {
    const value = await getSetting('daily_goal');
    const parsed = value ? Number.parseInt(value, 10) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  /** 每日学习目标可调范围 5-100，超出范围直接拒绝，避免出现取不到词的设置 */
  async function setDailyGoal(goal: number): Promise<void> {
    if (goal < 5 || goal > 100) {
      throw new Error('每日目标应在 5-100 之间');
    }
    await setSetting('daily_goal', String(goal));
  }

  /** 当前选中的词库：默认四级完整 */
  async function getCurrentBook(): Promise<string> {
    const value = await getSetting('current_book');
    return value || 'cet4_full';
  }

  async function setCurrentBook(tag: string): Promise<void> {
    await setSetting('current_book', tag);
  }

  return {
    getSetting,
    setSetting,
    getDailyGoal,
    setDailyGoal,
    getCurrentBook,
    setCurrentBook,
  };
}
