/**
 * Tauri IPC 命令集合：前端通过 invoke() 调用。
 *
 * 与浮动窗口相关的命令只在桌面端注册（见 lib.rs 的 invoke_handler）：
 * 移动端没有 pet/main 两个 WebviewWindow，也没有点击穿透概念，
 * 前端在这些平台上不会调用它们。
 */
use crate::tts;
#[cfg(desktop)]
use crate::overlay::{self, HitRegion, HIT_REGIONS};
// Manager 提供的 path() 被 auth_file / read_auth_file / write_auth 无条件使用，
// 这些函数在移动端也存在，所以导入不能放进 cfg(desktop)。
use tauri::{AppHandle, Manager};
#[cfg(desktop)]
use tauri::{Emitter, LogicalSize, Size, WebviewWindow};

/// 首次启动把内置词库导入运行时库（不覆盖已有复习数据）。
/// 由前端 initDb() 显式调用，避免 setup 阶段的异步时序问题。
#[tauri::command]
pub async fn ensure_wordbook(app: AppHandle) -> Result<(), String> {
    crate::db_seed::ensure_wordbook(&app).await
}

/// 显示悬浮窗并启动命中检测（前端就绪后调用）。
/// 关键：命中检测会让窗口全穿透，只能作用于 pet 浮窗；
/// 若被 main 设置窗口误调用，设置页会变得完全点不动。
#[cfg(desktop)]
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
#[cfg(desktop)]
#[tauri::command]
pub fn hide_pet_window(window: WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|e| e.to_string())
}

/// 启动官方卸载程序并退出本进程。
/// 卸载器位置：NSIS 装在安装目录下的 `uninstall.exe`，MSI 记在注册表 UninstallString。
/// 找不到时返回错误，由前端提示改走系统「应用和功能」，不静默失败。
#[tauri::command]
pub fn uninstall_app(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let uninstaller = find_uninstaller()?;
        let mut command = match &uninstaller.command {
            UninstallCommand::Executable(path, args) => {
                let mut command = std::process::Command::new(path);
                command.args(args);
                command
            }
            UninstallCommand::Msi { product_code } => {
                let mut command = std::process::Command::new("msiexec.exe");
                command.args(["/X", product_code]);
                command
            }
        };

        // 先起卸载器，确认起来后再退：直接 exit 会连带杀掉刚拉起的子进程
        command
            .creation_flags_windows()
            .spawn()
            .map_err(|e| format!("启动卸载程序失败：{e}"))?;

        // 给卸载器一点时间完成句柄切换，避免它被本进程退出打断
        std::thread::sleep(std::time::Duration::from_millis(500));
        app.exit(0);
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("当前系统请在系统的应用管理中卸载".into())
    }
}

#[cfg(target_os = "windows")]
enum UninstallCommand {
    Executable(std::path::PathBuf, Vec<String>),
    Msi { product_code: String },
}

#[cfg(target_os = "windows")]
struct Uninstaller {
    command: UninstallCommand,
}

/// 定位卸载程序：优先安装目录的 uninstall.exe，其次直接读取 Unicode 注册表。
/// 不能调用 reg.exe：其中文安装路径会按控制台代码页损坏，导致目录匹配失败。
#[cfg(target_os = "windows")]
fn find_uninstaller() -> Result<Uninstaller, String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY};
    use winreg::RegKey;

    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径：{e}"))?;
    let exe_dir = exe.parent().ok_or("无法获取程序所在目录")?;

    let candidate = exe_dir.join("uninstall.exe");
    if candidate.exists() {
        return Ok(Uninstaller {
            command: UninstallCommand::Executable(candidate, Vec::new()),
        });
    }

    // MSI 通常写在 HKLM 的 64 位视图，NSIS 单用户安装写在 HKCU。
    let roots = [
        (HKEY_CURRENT_USER, KEY_READ | KEY_WOW64_64KEY),
        (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_64KEY),
        (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_32KEY),
    ];
    let subkey = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    for (root, flags) in roots {
        let Ok(key) = RegKey::predef(root).open_subkey_with_flags(subkey, flags) else { continue };
        for name in key.enum_keys().flatten() {
            let Ok(item) = key.open_subkey_with_flags(name, KEY_READ) else { continue };
            let install_location = item.get_value::<String, _>("InstallLocation").ok();
            let display_icon = item.get_value::<String, _>("DisplayIcon").ok();
            let location_matches = install_location
                .as_deref()
                .is_some_and(|location| dir_matches(location, exe_dir));
            let icon_matches = display_icon.as_deref().is_some_and(|icon| {
                let path = icon.split(',').next().unwrap_or(icon).trim().trim_matches('"');
                same_file(std::path::Path::new(path), &exe)
            });
            if !location_matches && !icon_matches {
                continue;
            }
            if let Ok(raw) = item.get_value::<String, _>("UninstallString") {
                if let Some(command) = parse_uninstall_command(&raw) {
                    return Ok(Uninstaller { command });
                }
            }
        }
    }

    Err("未找到卸载程序，请到系统「应用和功能」里卸载「桌面词点」".into())
}

#[cfg(target_os = "windows")]
fn same_file(left: &std::path::Path, right: &std::path::Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy()),
        _ => false,
    }
}

/// 注册表里的安装目录与当前 exe 目录是否同一处（忽略尾部分隔符、短文件名与大小写）。
#[cfg(target_os = "windows")]
fn dir_matches(install_location: &str, target_dir: &std::path::Path) -> bool {
    let left = std::path::Path::new(install_location.trim().trim_matches('"'));
    match (left.canonicalize(), target_dir.canonicalize()) {
        (Ok(left), Ok(right)) => left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy()),
        _ => install_location
            .trim()
            .trim_matches('"')
            .trim_end_matches(['\\', '/'])
            .eq_ignore_ascii_case(target_dir.to_string_lossy().trim_end_matches(['\\', '/'])),
    }
}

/// 支持 NSIS 的带参数路径与 MSI 的 MsiExec.exe /X{产品代码}。
#[cfg(target_os = "windows")]
fn parse_uninstall_command(raw: &str) -> Option<UninstallCommand> {
    let raw = raw.trim();
    if raw.len() >= 2 && raw.starts_with('"') {
        let end = raw[1..].find('"')? + 1;
        let path = std::path::PathBuf::from(&raw[1..end]);
        let args = raw[end + 1..].split_whitespace().map(str::to_string).collect();
        return Some(UninstallCommand::Executable(path, args));
    }
    // 未加引号但路径含空格（如 C:\Program Files\x\uninstall.exe /S）：
    // 不能按空白切，否则路径会被截断成 C:\Program，必须从 .exe 处切开。
    let (program, rest) = match exe_boundary(raw) {
        Some((program, rest)) => (program, rest),
        None => {
            let mut parts = raw.split_whitespace();
            let program = parts.next()?;
            let rest = raw[program.len()..].to_string();
            (program.to_string(), rest)
        }
    };
    let args: Vec<String> = rest.split_whitespace().map(str::to_string).collect();
    if program.eq_ignore_ascii_case("msiexec.exe") {
        let index = args.iter().position(|arg| {
            arg.get(..2).is_some_and(|prefix| prefix.eq_ignore_ascii_case("/x")) && arg.len() > 2
        })?;
        let code = args[index][2..].trim_matches(['"', '{', '}']).to_string();
        if !code.is_empty() {
            return Some(UninstallCommand::Msi { product_code: code });
        }
    }
    Some(UninstallCommand::Executable(std::path::PathBuf::from(program), args))
}

/// 在未加引号的命令行里找可执行文件边界：返回 (可执行文件, 其后的参数部分)。
/// 找第一个 `.exe`（大小写不敏感）并在其后切开；找不到返回 None。
#[cfg(target_os = "windows")]
fn exe_boundary(raw: &str) -> Option<(String, String)> {
    let lower = raw.to_ascii_lowercase();
    let index = lower.find(".exe")? + ".exe".len();
    Some((raw[..index].to_string(), raw[index..].to_string()))
}

#[cfg(target_os = "windows")]
trait NoConsoleWindow {
    fn creation_flags_windows(&mut self) -> &mut Self;
}

#[cfg(target_os = "windows")]
impl NoConsoleWindow for std::process::Command {
    fn creation_flags_windows(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        self.creation_flags(CREATE_NO_WINDOW)
    }
}

#[cfg(all(test, target_os = "windows"))]
mod uninstall_tests {
    use super::{dir_matches, parse_uninstall_command, UninstallCommand};

    #[test]
    fn parses_msi_uninstall_command() {
        let command = parse_uninstall_command("MsiExec.exe /X{产品代码}").unwrap();
        assert!(matches!(command, UninstallCommand::Msi { .. }), "应识别为 MSI 卸载命令");
        if let UninstallCommand::Msi { product_code } = command {
            assert_eq!(product_code, "产品代码");
        }
    }

    #[test]
    fn matches_install_directory_with_trailing_separator() {
        let dir = std::env::current_dir().unwrap();
        // 使用正斜杠尾部分隔符，验证 Windows 路径规范化
        let with_separator = format!("{}/", dir.display());
        assert!(dir_matches(&with_separator, &dir));
    }
}

/// 手动设置全窗口穿透（仅供 pet 浮窗使用，禁止作用于普通窗口）
#[cfg(desktop)]
#[tauri::command]
pub fn set_clickthrough(window: WebviewWindow, on: bool) -> Result<(), String> {
    if window.label() != "pet" {
        return Ok(());
    }
    overlay::apply_clickthrough(&window, on).map_err(|e| e.to_string())
}

/// 切换浮窗置顶（与点击穿透解耦）：关掉后浮窗不再压住其他程序窗口
#[cfg(desktop)]
#[tauri::command]
pub fn set_pinned(window: WebviewWindow, on: bool) -> Result<(), String> {
    if window.label() != "pet" {
        return Ok(());
    }
    overlay::set_pinned(&window, on).map_err(|e| e.to_string())
}

/// 前端上报可交互矩形（窗口内 CSS 逻辑坐标，由 overlay 换算成屏幕物理坐标）
/// 前端在布局变化/窗口缩放时调用，例如卡片区域、按钮区域
#[cfg(desktop)]
#[tauri::command]
pub fn set_hit_regions(regions: Vec<HitRegion>) -> Result<(), String> {
    let mut guard = HIT_REGIONS.lock().map_err(|e| e.to_string())?;
    *guard = regions;
    Ok(())
}

/// 隐藏设置窗口，并通知浮窗恢复置顶。
/// 程序化 hide() 不会触发 CloseRequested，浮窗收不到恢复信号，
/// 因此设置页的「关闭设置窗口」按钮统一走这个命令。
#[cfg(desktop)]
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

// ============ 凭据存储 ============
// token 交给系统凭据管理器：Windows 凭据管理器、macOS 钥匙串、Linux 会话密钥环。
// 不再明文落盘，所以进程被读内存、用户目录被翻这两种情况都拿不到可直接复用的凭据。
// Android 没有等价 API，退回应用私有目录 auth.json：其他应用（未 root）读不到，
// 但 root 设备、adb backup 仍可能拿到，这一点需要在发布说明里讲清楚。
// 只被下面三个 cfg 桌面平台的 keyring_* 函数使用；Android/iOS 不编译这些函数，
// 若常量无 cfg 会成为 dead_code 警告（移动端 release 构建里刷屏）。
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
const KEYRING_SERVICE: &str = "com.deskenglish.token";
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
const KEYRING_ACCOUNT: &str = "session";

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
const KEYRING_BACKEND: bool = true;
#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
const KEYRING_BACKEND: bool = false;

/// 写入系统凭据管理器。不支持的平台直接返回错误，由调用方退回文件
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn keyring_write(json: &str) -> Result<(), String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .map_err(|e| format!("打开系统凭据管理器失败: {e}"))?
        .set_password(json)
        .map_err(|e| format!("写入系统凭据失败: {e}"))
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn keyring_write(_json: &str) -> Result<(), String> {
    Err("当前平台没有系统凭据管理器".to_string())
}

/// 读取系统凭据：`Ok(None)` 表示「没存过」，`Err` 表示后端不可用
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn keyring_read() -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .map_err(|e| format!("打开系统凭据管理器失败: {e}"))?;
    match entry.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!("读取系统凭据失败: {err}")),
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn keyring_read() -> Result<Option<String>, String> {
    Ok(None)
}

/// 删除系统凭据；删不掉也不该阻止退出登录，只留日志
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn keyring_clear() {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(err) => eprintln!("[桌面词点] 删除系统凭据失败: {err}"),
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn keyring_clear() {}

/// 旧版本与本机兜底用的文件路径（Android 的唯一存储位置）
fn auth_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取配置目录失败: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    Ok(dir.join("auth.json"))
}

/// 读旧版明文文件；用于迁移和钥匙串不可用时的兜底
fn read_auth_file(app: &AppHandle) -> Result<Option<String>, String> {
    let path = auth_file(app)?;
    if !path.exists() {
        return Ok(None);
    }
    std::fs::read_to_string(path)
        .map(Some)
        .map_err(|e| format!("读取凭据失败: {e}"))
}

/// 写入凭据。钥匙串失败时退回文件，并留日志——
/// 宁可降级成旧行为，也不要让用户因为系统策略而登录不了。
fn write_auth(app: &AppHandle, json: &str) -> Result<(), String> {
    match keyring_write(json) {
        Ok(()) => {
            // 迁移收尾：旧版明文文件里的内容已经进钥匙串，删掉
            if let Ok(path) = auth_file(app) {
                if path.exists() {
                    let _ = std::fs::remove_file(path);
                }
            }
            return Ok(());
        }
        Err(err) => {
            // Android 本来就没有后端，不刷日志；桌面端失败要留痕
            if KEYRING_BACKEND {
                eprintln!("[桌面词点] 系统凭据管理器写入失败，退回本地文件: {err}");
            }
        }
    }
    std::fs::write(auth_file(app)?, json).map_err(|e| format!("保存凭据失败: {e}"))
}

/// 读取凭据。钥匙串为空时会顺手把旧版明文文件迁移进来
fn read_auth(app: &AppHandle) -> Result<Option<String>, String> {
    match keyring_read() {
        Ok(Some(secret)) => Ok(Some(secret)),
        // 没存过：可能是首次登录，也可能是旧版本留下的明文文件
        Ok(None) => {
            let legacy = read_auth_file(app)?;
            if let Some(text) = &legacy {
                if keyring_write(text).is_ok() {
                    if let Ok(path) = auth_file(app) {
                        let _ = std::fs::remove_file(path);
                    }
                    eprintln!("[桌面词点] 旧版明文凭据已迁移到系统凭据管理器");
                }
            }
            Ok(legacy)
        }
        Err(err) => {
            if KEYRING_BACKEND {
                eprintln!("[桌面词点] 读取系统凭据失败，改读本地文件: {err}");
            }
            read_auth_file(app)
        }
    }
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
    write_auth(&app, &json)
}

/// 读取上次保存的登录态；不存在或损坏时返回 None
#[tauri::command]
pub fn load_tokens(app: AppHandle) -> Result<Option<TokenPair>, String> {
    let Some(content) = read_auth(&app)? else {
        return Ok(None);
    };
    match serde_json::from_str::<TokenPair>(&content) {
        Ok(pair) => Ok(Some(pair)),
        Err(e) => {
            eprintln!("[桌面词点] 凭据内容损坏，已忽略: {e}");
            Ok(None)
        }
    }
}

/// 退出登录时清除凭据：钥匙串和旧文件都清，避免残留
#[tauri::command]
pub fn clear_tokens(app: AppHandle) -> Result<(), String> {
    keyring_clear();
    let path = auth_file(&app)?;
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| format!("清除凭据失败: {e}"))?;
    }
    Ok(())
}

/// 切换词卡浮窗形态：竖版 320x440 / 横版 480x240（逻辑像素，DPI 无关）。
/// 只作用于 pet 窗口；尺寸变化后前端 resize 事件会重算命中区。
#[cfg(desktop)]
#[tauri::command]
pub fn set_pet_shape(window: WebviewWindow, wide: bool) -> Result<(), String> {
    if window.label() != "pet" {
        return Ok(());
    }
    let (w, h) = if wide { (480.0, 240.0) } else { (320.0, 440.0) };
    window
        .set_size(Size::Logical(LogicalSize::new(w, h)))
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct TokenPair {
    pub access: String,
    pub refresh: String,
    pub user_id: Option<String>,
}
