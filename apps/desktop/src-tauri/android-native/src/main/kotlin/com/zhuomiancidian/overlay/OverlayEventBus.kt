package com.zhuomiancidian.overlay

/** 跨插件与 Service 共享的运行状态；卡片与事件仍以私有目录文件为准。 */
object OverlayEventBus {
    @Volatile
    private var running = false

    fun setServiceRunning(value: Boolean) {
        running = value
    }

    fun serviceRunning(): Boolean = running
}
