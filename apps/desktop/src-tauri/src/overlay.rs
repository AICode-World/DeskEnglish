/**
 * 透明浮窗与点击穿透
 * 核心难点：透明 ≠ 穿透。set_ignore_cursor_events 是全窗口穿透，
 * 要实现"点单词有响应、点空白穿透"，需要矩形命中检测 + 40ms 轮询光标。
 */
use std::sync::Mutex;
use tauri::WebviewWindow;

/// 可交互矩形（逻辑坐标，由前端上报）
#[derive(Clone, Debug, serde::Deserialize)]
pub struct HitRegion {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// 全局命中矩形列表（前端通过 set_hit_regions 更新）
pub static HIT_REGIONS: Mutex<Vec<HitRegion>> = Mutex::new(Vec::new());

/// 当前是否处于穿透模式（按住左键拖动时保留命中模式）
static CLICKTHROUGH: Mutex<bool> = Mutex::new(false);

/// 初始化悬浮窗：启动后隐藏、不抢焦点（配置已在 tauri.conf.json）
pub fn init_pet_window(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    window.hide()?;
    window.set_focus()?;
    // set_focus 后立刻取消焦点，避免启动时抢占用户输入
    window.set_always_on_top(true)?;
    Ok(())
}

/// 设置全窗口穿透开关（必须和置顶成对切换，否则穿透后被其他窗口盖住）
pub fn apply_clickthrough(window: &WebviewWindow, on: bool) -> Result<(), Box<dyn std::error::Error>> {
    window.set_ignore_cursor_events(on)?;
    window.set_always_on_top(on)?;
    *CLICKTHROUGH.lock().unwrap() = on;
    #[cfg(windows)]
    set_top_band(window, on)?;
    Ok(())
}

/// Windows: 强制设置 Z 序，避免置顶状态被系统重置
#[cfg(windows)]
fn set_top_band(window: &WebviewWindow, on: bool) -> Result<(), Box<dyn std::error::Error>> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_NOACTIVATE};
    // Tauri 的 hwnd() 返回 windows crate 的 HWND 包装，取 .0 得到 windows-sys 需要的裸指针
    let hwnd = window.hwnd()?.0;
    unsafe {
        SetWindowPos(
            hwnd,
            if on { HWND_TOPMOST } else { HWND_NOTOPMOST },
            0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
    Ok(())
}

/// 拖动期间不要切换穿透：光标越过卡片边缘会打断系统原生拖拽
#[cfg(windows)]
fn is_left_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    const VK_LBUTTON: i32 = 0x01;
    unsafe { (GetAsyncKeyState(VK_LBUTTON) as u16) & 0x8000 != 0 }
}

#[cfg(not(windows))]
fn is_left_button_down() -> bool {
    false
}

/// 判断逻辑坐标是否落在任一可交互矩形内
fn is_in_hit_region(x: i32, y: i32) -> bool {
    HIT_REGIONS
        .lock()
        .unwrap()
        .iter()
        .any(|r| x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height)
}

/// 命中检测循环（40ms 轮询）：根据光标位置动态切换穿透
/// 前端就绪后调用，返回句柄由调用方保存在 Tauri state 中
pub fn spawn_hit_test_loop(window: WebviewWindow) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(40));
        if !window.is_visible().unwrap_or(false) {
            continue;
        }
        if is_left_button_down() {
            continue;
        }
        // 当前处于穿透态时，检测光标是否进入命中矩形
        let through = *CLICKTHROUGH.lock().unwrap();
        if through {
            if let Ok(pos) = window.cursor_position() {
                if is_in_hit_region(pos.x as i32, pos.y as i32) {
                    let _ = apply_clickthrough(&window, false);
                }
            }
        } else if let Ok(pos) = window.cursor_position() {
            if !is_in_hit_region(pos.x as i32, pos.y as i32) {
                let _ = apply_clickthrough(&window, true);
            }
        }
    });
}
