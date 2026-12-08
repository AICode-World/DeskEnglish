/**
 * 桌面词点 Tauri 原生层
 * 职责：透明浮窗、点击穿透与命中检测、托盘、快捷键、TTS 桥接、凭据存储
 * 注意：这里只写系统级能力，业务逻辑全部在前端 TS
 */
mod android_overlay_bridge;
mod commands;
mod db_seed;
mod diagnostics;
mod mobile_services;
#[cfg(desktop)]
mod overlay;
mod secret_store;
mod sync_store;
mod tts;
// 托盘与全局快捷键仅桌面端可用；移动端没有 tray-icon 概念，
// 不加 cfg 会在 Android/iOS 构建时报 API 缺失。
#[cfg(desktop)]
mod tray;
mod wordbook_import;

// 只有桌面 setup 块里的 get_webview_window 需要 Manager；
// 移动端 setup 仅 `let _ = app;`，无条件导入会产生 unused_imports 警告。
#[cfg(desktop)]
use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 移动端不会追加任何插件，此时无需 mut（避免 unused_mut 警告）
    #[cfg_attr(mobile, allow(unused_mut))]
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));
    let mut builder = builder
        .plugin(mobile_services::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        // AI 直连：用户自带密钥时由 Rust 层请求厂商接口，避免 webview 跨域拦截
        .plugin(tauri_plugin_http::init())
        // 外链：设置页里的「去申请密钥」需要在系统浏览器打开
        .plugin(tauri_plugin_opener::init());

    // 自动更新仅桌面端有意义（移动端应用商店负责分发），
    // 且插件在移动端 target 上会引入不必要的依赖。
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            // 更新完成后 relaunch；移动端没有这条更新链，不注册即可
            .plugin(tauri_plugin_process::init());
    }

    builder
        .invoke_handler(build_invoke_handler())
        .setup(|app| {
            // 桌面端：初始化悬浮窗（配置见 tauri.conf.json）
            // 移动端没有 pet 窗口（Android 用系统悬浮窗），必须跳过，
            // 否则 get_webview_window 返回 None 会让 expect 直接 panic。
            #[cfg(desktop)]
            {
                if let Some(pet) = app.get_webview_window("pet") {
                    overlay::init_pet_window(&pet)?;
                }
            }

            // 设置窗口：点系统关闭按钮时隐藏而非销毁，保证下次能再次 show
            #[cfg(desktop)]
            if let Some(main) = app.get_webview_window("main") {
                let main_handle = main.clone();
                main.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = main_handle.hide();
                        // 通知浮窗恢复置顶（设置窗口打开期间是临时取消置顶的）
                        let _ = main_handle.emit("settings-hidden", ());
                    }
                });
            }

            // 移动端不使用 app 参数，显式忽略避免 unused_variables
            #[cfg(mobile)]
            let _ = app;

            // 桌面端：系统托盘（移动端无此概念）
            #[cfg(desktop)]
            tray::build_tray(app)?;

            // 前端就绪后显示窗口（visible:false 启动，不抢焦点）
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动桌面词点失败");
}

/// 命令注册表：窗口类命令只在桌面端存在，用两份清单而不是给每个命令加 cfg，
/// 这样 generate_handler! 的参数类型在任何平台都能对上。
#[cfg(desktop)]
fn build_invoke_handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        commands::ensure_wordbook,
        diagnostics::append_client_diagnostic,
        commands::show_pet_window,
        commands::hide_pet_window,
        commands::uninstall_app,
        commands::set_clickthrough,
        commands::set_pinned,
        commands::set_hit_regions,
        commands::hide_settings_window,
        commands::speak_text,
        commands::save_tokens,
        commands::load_tokens,
        commands::clear_tokens,
        secret_store::save_ai_secret,
        secret_store::load_ai_secret,
        secret_store::clear_ai_secret,
        sync_store::append_review_event,
        sync_store::apply_sync_result,
        commands::set_pet_shape,
        android_overlay_bridge::overlay_permission_status,
        android_overlay_bridge::request_overlay_permission,
        android_overlay_bridge::start_floating_overlay,
        android_overlay_bridge::stop_floating_overlay,
        android_overlay_bridge::prefetch_overlay_batch,
        android_overlay_bridge::drain_overlay_events,
        wordbook_import::preview_wordbook_import,
        wordbook_import::commit_wordbook_import,
    ]
}

#[cfg(mobile)]
fn build_invoke_handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        commands::ensure_wordbook,
        diagnostics::append_client_diagnostic,
        commands::uninstall_app,
        commands::speak_text,
        commands::save_tokens,
        commands::load_tokens,
        commands::clear_tokens,
        secret_store::save_ai_secret,
        secret_store::load_ai_secret,
        secret_store::clear_ai_secret,
        sync_store::append_review_event,
        sync_store::apply_sync_result,
        android_overlay_bridge::overlay_permission_status,
        android_overlay_bridge::request_overlay_permission,
        android_overlay_bridge::start_floating_overlay,
        android_overlay_bridge::stop_floating_overlay,
        android_overlay_bridge::prefetch_overlay_batch,
        android_overlay_bridge::drain_overlay_events,
        wordbook_import::preview_wordbook_import,
        wordbook_import::commit_wordbook_import,
    ]
}
