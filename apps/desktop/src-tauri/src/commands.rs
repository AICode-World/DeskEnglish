/**
 * Tauri IPC 命令集合：前端通过 invoke() 调用
 */
use crate::overlay::{self, HitRegion, HIT_REGIONS};
use crate::tts;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

/// 首次启动把内置词库导入运行时库（不覆盖已有复习数据）。
/// 由前端 initDb() 显式调用，避免 setup 阶段的异步时序问题。
#[tauri::command]
pub async fn ensure_wordbook(app: AppHandle) -> Result<(), String> {
    crate::db_seed::ensure_wordbook(&app).await
}

/// 显示悬浮窗并启动命中检测（前端就绪后调用）。
/// 关键：命中检测会让窗口全穿透，只能作用于 pet 浮窗；
/// 若被 main 设置窗口误调用，设置页会变得完全点不动。
#[tauri::command]
pub fn show_pet_window(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "pet" {
        return Ok(());
    }
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    overlay::spawn_hit_test_loop(window);
    Ok(())
}

/// 隐藏悬浮窗到托盘
#[tauri::command]
pub fn hide_pet_window(window: WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|e| e.to_string())
}

/// 完全退出程序（设置面板的退出按钮调用）
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// 手动设置全窗口穿透（仅供 pet 浮窗使用，禁止作用于普通窗口）
#[tauri::command]
pub fn set_clickthrough(window: WebviewWindow, on: bool) -> Result<(), String> {
    if window.label() != "pet" {
        return Ok(());
    }
    overlay::apply_clickthrough(&window, on).map_err(|e| e.to_string())
}

/// 切换浮窗置顶（与点击穿透解耦）：关掉后浮窗不再压住其他程序窗口
#[tauri::command]
pub fn set_pinned(window: WebviewWindow, on: bool) -> Result<(), String> {
    if window.label() != "pet" {
        return Ok(());
    }
    overlay::set_pinned(&window, on).map_err(|e| e.to_string())
}

/// 前端上报可交互矩形（窗口内 CSS 逻辑坐标，由 overlay 换算成屏幕物理坐标）
/// 前端在布局变化/窗口缩放时调用，例如卡片区域、按钮区域
#[tauri::command]
pub fn set_hit_regions(regions: Vec<HitRegion>) -> Result<(), String> {
    let mut guard = HIT_REGIONS.lock().map_err(|e| e.to_string())?;
    *guard = regions;
    Ok(())
}

/// 隐藏设置窗口，并通知浮窗恢复置顶。
/// 程序化 hide() 不会触发 CloseRequested，浮窗收不到恢复信号，
/// 因此设置页的「关闭设置窗口」按钮统一走这个命令。
#[tauri::command]
pub fn hide_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        w.hide().map_err(|e| e.to_string())?;
    }
    let _ = app.emit("settings-hidden", ());
    Ok(())
}

/// 系统 TTS 播放单词（Windows SAPI / 平台原生）
/// 朗读要等子进程跑完，用 spawn_blocking 挪到阻塞线程池，
/// 否则会占住异步运行时的工作线程，拖慢同步、搜索等其他命令。
#[tauri::command]
pub async fn speak_text(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || tts::speak(&text))
        .await
        .map_err(|e| format!("语音任务失败：{e}"))?
}

/// ============ 凭据存储 ============
/// 开发阶段落盘到配置目录的 auth.json；生产环境应改用系统凭据管理器（keyring）。
/// 风险提示：明文存储 token 在服务提权/文件被读取时可被窃取，发布前必须替换。

fn auth_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取配置目录失败: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    Ok(dir.join("auth.json"))
}

/// 保存 token 与当前用户，供下次启动恢复登录态
#[tauri::command]
pub fn save_tokens(
    app: AppHandle,
    access_token: String,
    refresh_token: String,
    user_id: Option<String>,
) -> Result<(), String> {
    let payload = TokenPair {
        access: access_token,
        refresh: refresh_token,
        user_id,
    };
    let json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    std::fs::write(auth_file(&app)?, json).map_err(|e| format!("保存凭据失败: {e}"))
}

/// 读取上次保存的登录态；文件不存在或损坏时返回 None
#[tauri::command]
pub fn load_tokens(app: AppHandle) -> Result<Option<TokenPair>, String> {
    let path = auth_file(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(path).map_err(|e| format!("读取凭据失败: {e}"))?;
    match serde_json::from_str::<TokenPair>(&content) {
        Ok(pair) => Ok(Some(pair)),
        Err(e) => {
            eprintln!("[DeskEnglish] 凭据文件损坏，已忽略: {e}");
            Ok(None)
        }
    }
}

/// 退出登录时清除凭据
#[tauri::command]
pub fn clear_tokens(app: AppHandle) -> Result<(), String> {
    let path = auth_file(&app)?;
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| format!("清除凭据失败: {e}"))?;
    }
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct TokenPair {
    pub access: String,
    pub refresh: String,
    pub user_id: Option<String>,
}
