/**
 * 系统托盘与全局快捷键
 * 托盘菜单：显示/隐藏浮窗、打开设置、退出
 * 全局快捷键：Ctrl+Shift+D 切换浮窗显示
 */
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, Emitter, Manager,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// 构建系统托盘
pub fn build_tray(app: &App) -> Result<(), Box<dyn std::error::Error>> {
    let show = MenuItem::with_id(app, "show", "显示/隐藏单词卡", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "账号与设置", true, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "立即同步", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 DeskEnglish", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &settings, &sync, &quit])?;

    // 托盘图标：编译时嵌入 32x32 PNG，避免运行时路径依赖
    let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    let _tray = TrayIconBuilder::new()
        .icon(tray_icon)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("DeskEnglish - 桌面背单词")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("pet") {
                    if w.is_visible().unwrap_or(false) {
                        let _ = w.hide();
                    } else {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
            "settings" => {
                // 设置是独立的普通窗口，直接显示，不触碰浮窗的穿透状态
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            "sync" => {
                let _ = app.emit("tray-sync", ());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // 左键单击托盘图标切换浮窗
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("pet") {
                    if w.is_visible().unwrap_or(false) {
                        let _ = w.hide();
                    } else {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
        })
        .build(app)?;

    Ok(())
}

/// 注册全局快捷键 Ctrl+Shift+D 切换浮窗
pub fn register_shortcuts(app: &App) -> Result<(), Box<dyn std::error::Error>> {
    let shortcut = app.global_shortcut();
    shortcut.on_shortcut(
        Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyD),
        |app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                if let Some(w) = app.get_webview_window("pet") {
                    if w.is_visible().unwrap_or(false) {
                        let _ = w.hide();
                    } else {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
        },
    )?;
    Ok(())
}
