/**
 * 透明浮窗与点击穿透
 * 核心难点：透明 ≠ 穿透。set_ignore_cursor_events 是全窗口穿透，
 * 要实现"点单词有响应、点空白穿透"，需要矩形命中检测 + 40ms 轮询光标。
 *
 * 平台差异：
 *   本模块的能力（置顶、光标轮询、Z 序、穿透）全部是桌面端 API。
 *   Android/iOS 的 `WebviewWindow` 没有 set_always_on_top / cursor_position 等方法，
 *   若照常编译会报 E0599 no method found。
 *   因此移动端只保留数据类型（前端仍会上报矩形），实际逻辑全部 cfg(desktop) 掉，
 *   由 commands.rs 中的空实现兜底，保证接口一致、编译通过。
 */
use std::sync::Mutex;

/// 可交互矩形（逻辑坐标，由前端上报）
/// 该类型在两端都需要：前端无条件调用 set_hit_regions。
/// 移动端只接收不读取（无穿透逻辑），故允许 dead_code。
#[derive(Clone, Debug, serde::Deserialize)]
#[cfg_attr(mobile, allow(dead_code))]
pub struct HitRegion {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// 全局命中矩形列表（前端通过 set_hit_regions 更新）
pub static HIT_REGIONS: Mutex<Vec<HitRegion>> = Mutex::new(Vec::new());

// ══════════════════════════════════════════════════════════
// 桌面端：完整的浮窗与穿透实现
// ══════════════════════════════════════════════════════════

#[cfg(desktop)]
mod desktop_impl {
    use super::HIT_REGIONS;
    use std::sync::Mutex;
    use tauri::WebviewWindow;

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
    pub fn apply_clickthrough(
        window: &WebviewWindow,
        on: bool,
    ) -> Result<(), Box<dyn std::error::Error>> {
        window.set_ignore_cursor_events(on)?;
        window.set_always_on_top(on)?;
        *CLICKTHROUGH.lock().unwrap() = on;
        #[cfg(windows)]
        set_top_band(window, on)?;
        Ok(())
    }

    /// Windows: 强制设置 Z 序，避免置顶状态被系统重置
    #[cfg(windows)]
    fn set_top_band(
        window: &WebviewWindow,
        on: bool,
    ) -> Result<(), Box<dyn std::error::Error>> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        };
        // Tauri 的 hwnd() 返回 windows crate 的 HWND 包装，取 .0 得到 windows-sys 需要的裸指针
        let hwnd = window.hwnd()?.0;
        unsafe {
            SetWindowPos(
                hwnd,
                if on { HWND_TOPMOST } else { HWND_NOTOPMOST },
                0,
                0,
                0,
                0,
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
}

#[cfg(desktop)]
pub use desktop_impl::{apply_clickthrough, init_pet_window, spawn_hit_test_loop};

// ══════════════════════════════════════════════════════════
// 移动端：空实现，保持接口一致
// ══════════════════════════════════════════════════════════

#[cfg(mobile)]
mod mobile_impl {
    use tauri::WebviewWindow;

    /// 移动端没有桌面浮窗，无需初始化。
    /// 函数保留是为了与桌面端接口一致（commands.rs 的无条件引用）。
    #[allow(dead_code)]
    pub fn init_pet_window(_window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
        Ok(())
    }

    /// 移动端没有点击穿透概念
    pub fn apply_clickthrough(
        _window: &WebviewWindow,
        _on: bool,
    ) -> Result<(), Box<dyn std::error::Error>> {
        Ok(())
    }

    /// 移动端不启动命中检测循环
    pub fn spawn_hit_test_loop(_window: WebviewWindow) {}
}

// init_pet_window 只在桌面端 setup 中调用，移动端未被使用，
// 因此单独用 allow 抑制，不能影响其他两个函数。
#[cfg(mobile)]
#[allow(unused_imports)]
pub use mobile_impl::init_pet_window;
#[cfg(mobile)]
pub use mobile_impl::{apply_clickthrough, spawn_hit_test_loop};