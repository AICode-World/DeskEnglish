use std::io::Write;
use tauri::{AppHandle, Manager};

const MAX_LOG_BYTES: u64 = 1024 * 1024;

/// 写本地滚动诊断日志。消息已在客户端脱敏并限长。
#[tauri::command]
pub fn append_client_diagnostic(app: AppHandle, entry: String) -> Result<(), String> {
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("获取日志目录失败: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建日志目录失败: {e}"))?;
    let path = dir.join("client.log");
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > MAX_LOG_BYTES {
        let rotated = dir.join("client.log.1");
        let _ = std::fs::remove_file(&rotated);
        let _ = std::fs::rename(&path, &rotated);
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("打开诊断日志失败: {e}"))?;
    let line = entry.chars().take(4_000).collect::<String>();
    writeln!(file, "{}", line.replace('\0', "")).map_err(|e| format!("写入诊断日志失败: {e}"))
}
