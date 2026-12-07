package com.zhuomiancidian.overlay

/**
 * Rust 侧调用的入口（JNI）。
 *
 * 为什么不走 Tauri Plugin：悬浮窗模块与 Rust 之间只需要「拉起宿主 Activity」这一个动作，
 * 为此引入一整套 plugin 注册、权限文件和 Kotlin 插件类性价比太低。这里用一个
 * `#[no_mangle] extern "system"` 函数直接暴露给 Rust，由 android_overlay_bridge.rs 在
 * Android 主线程上调用。
 *
 * 线程约定：所有方法都必须在主线程调用（Rust 侧通过 runtime_handle.run_on_android_context
 * 投递过来），这里不再自己切线程。
 */
object OverlayNative {

    /**
     * 拉起悬浮词卡宿主 Activity。
     * @param context 当前 Activity（由 Rust 侧从 tauri 的 android 上下文取出）
     * @param action 指令：START / STOP，对应 Manifest 里声明的两个 action
     * @return true 表示已发出启动/停止请求
     */
    @JvmStatic
    fun dispatch(context: android.content.Context, action: String): Boolean {
        return when (action.uppercase()) {
            "STOP" -> {
                OverlayServiceLauncher.stop(context)
                true
            }
            else -> OverlayServiceLauncher.start(context)
        }
    }
}
