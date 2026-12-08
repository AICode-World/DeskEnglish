import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';

/** 本地诊断只记录错误类型与脱敏后的短消息，不上传网络。 */
function sanitize(value: string): string {
  return value
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/\b(sk|sk-proj|sk-ant)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_API_KEY]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b1[3-9]\d{9}\b/g, '[REDACTED_PHONE]')
    .replace(/\b[A-Za-z0-9_-]{48,}\b/g, '[REDACTED_TOKEN]')
    .slice(0, 2_000);
}

let reporting = false;

export async function reportDiagnostic(source: string, error: unknown): Promise<void> {
  if (reporting) return;
  reporting = true;
  try {
    const detail = error instanceof Error
      ? `${error.name}: ${error.message}\n${error.stack ?? ''}`
      : String(error);
    const platform = /android/i.test(navigator.userAgent)
      ? 'android'
      : /macintosh/i.test(navigator.userAgent)
        ? 'macos'
        : 'windows';
    const version = await getVersion().catch(() => 'unknown');
    await invoke('append_client_diagnostic', {
      entry: `[${source}] v${version} ${platform}\n${sanitize(detail)}`,
    });
  } catch {
    // 诊断失败不能再次触发诊断，避免递归。
  } finally {
    reporting = false;
  }
}
