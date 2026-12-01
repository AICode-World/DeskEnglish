/**
 * 自动更新封装
 *
 * 说明：
 * - 桌面端走 tauri-plugin-updater：比对最新版本 → 下载 → 安装 → 重启
 * - 更新只替换程序文件，不触碰 appdata/words.db，因此复习记录完整保留
 * - 未配置公钥时（开发环境）会静默失败，不影响正常使用
 */
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { getVersion } from '@tauri-apps/api/app';

export type UpdateStatus =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'uptodate'; version: string }
  | { kind: 'available'; version: string; notes: string; date: string | null }
  | { kind: 'downloading'; progress: number }
  | { kind: 'ready'; version: string }
  | { kind: 'error'; message: string }
  | { kind: 'unavailable'; message: string };

/** 当前应用版本 */
export async function currentVersion(): Promise<string> {
  try {
    return await getVersion();
  } catch {
    return '未知';
  }
}

let pendingUpdate: Update | null = null;

/**
 * 检查是否有新版本。
 * @returns 可用更新信息；null 表示已是最新或检查失败
 */
export async function checkForUpdate(
  onStatus: (s: UpdateStatus) => void
): Promise<UpdateStatus> {
  onStatus({ kind: 'checking' });
  try {
    const update = await check();
    if (!update) {
      const v = await currentVersion();
      const s: UpdateStatus = { kind: 'uptodate', version: v };
      onStatus(s);
      return s;
    }

    pendingUpdate = update;
    const s: UpdateStatus = {
      kind: 'available',
      version: update.version,
      notes: update.body ?? '',
      date: update.date ?? null,
    };
    onStatus(s);
    return s;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 未配置 pubkey / 无法访问端点时，属于「当前环境不支持」而非错误
    const unavailable =
      msg.includes('pubkey') ||
      msg.includes('endpoint') ||
      msg.includes('Could not fetch') ||
      msg.includes('network');

    const s: UpdateStatus = unavailable
      ? { kind: 'unavailable', message: '当前版本未启用自动更新，可手动下载新版本覆盖安装' }
      : { kind: 'error', message: msg };
    onStatus(s);
    return s;
  }
}

/**
 * 下载并安装待处理的更新，完成后重启应用。
 * 注意：重启前请确保本地数据已落盘（SQLite 写入是即时的，无需额外处理）。
 */
export async function downloadAndInstall(
  onStatus: (s: UpdateStatus) => void
): Promise<void> {
  if (!pendingUpdate) {
    onStatus({ kind: 'error', message: '没有待安装的更新，请先检查更新' });
    return;
  }

  try {
    let total = 0;
    let done = 0;

    await pendingUpdate.downloadAndInstall((event) => {
      switch (event.event) {
        case 'Started':
          total = event.data.contentLength ?? 0;
          onStatus({ kind: 'downloading', progress: 0 });
          break;
        case 'Progress':
          done += event.data.chunkLength;
          onStatus({
            kind: 'downloading',
            progress: total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 50,
          });
          break;
        case 'Finished':
          onStatus({ kind: 'downloading', progress: 100 });
          break;
      }
    });

    onStatus({ kind: 'ready', version: pendingUpdate.version });
    // 稍等让 UI 显示「正在重启」，再重启进程
    await new Promise((r) => setTimeout(r, 600));
    await relaunch();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onStatus({ kind: 'error', message: `安装失败：${msg}` });
  }
}