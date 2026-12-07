package com.zhuomiancidian.overlay

import com.zhuomiancidian.overlay.model.OverlayBatch

/**
 * 进程内的事件总线：宿主 Activity 收到的卡片批次与指令，转给正在运行的 Service。
 *
 * 为什么需要它：控制面的文件监听由 Activity 持有（Activity 处于前台才应该响应
 * 启动类指令），而词的展示与评分必须在 Service 里（用户切走 App 后仍然存在）。
 * 两者之间只靠 Tauri 私有目录文件协议同步过于迟缓，因此在进程内再加一条内存通道；
 * 文件协议仍是唯一持久化来源，进程被杀重启后由 Activity 重新读文件补发。
 *
 * 订阅只允许一个（就是 Service）：多实例监听会让同一张卡被渲染两次。
 */
object OverlayEventBus {

    /** 批次订阅者：Service 在 onCreate 时注册、onDestroy 时注销 */
    interface Listener {
        fun onBatch(batch: OverlayBatch)
        fun onCommand(command: String)
    }

    private var listener: Listener? = null
    private var running = false

    fun register(newListener: Listener) {
        listener = newListener
    }

    fun unregister(current: Listener) {
        if (listener === current) listener = null
    }

    fun setServiceRunning(value: Boolean) {
        running = value
    }

    fun serviceRunning(): Boolean = running

    /** 发布一批词卡；没有服务在跑时数据会丢掉，调用方应在此之前确保服务已启动 */
    fun publishBatch(batch: OverlayBatch) {
        listener?.onBatch(batch)
    }

    /** 发布一条非启动类指令（pause / resume / refresh） */
    fun publishCommand(command: String) {
        listener?.onCommand(command)
    }
}
