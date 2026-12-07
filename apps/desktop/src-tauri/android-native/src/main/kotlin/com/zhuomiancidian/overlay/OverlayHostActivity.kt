package com.zhuomiancidian.overlay

import android.app.Activity
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.zhuomiancidian.overlay.model.OverlayBatch
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 宿主 Activity：悬浮词卡服务的「前台上下文」。
 *
 * 存在的唯一原因：Android 12 起后台不能启动前台服务，`FloatingOverlayService`
 * 由文件指令触发属于后台启动，必须有一处处于前台的 Activity 代劳。
 * 因此本 Activity 只做三件事，不承载任何界面：
 *   1. 接收 Rust/Intent 传来的启动意图（拉起服务）；
 *   2. 常驻监听控制面文件，把 start / stop / pause / resume 转成服务操作；
 *   3. 用户从系统设置授权回来时（onResume）补一次启动。
 *
 * 为什么不用 Tauri 生成的 MainActivity：那个类的生命周期与 WebView 绑定，
 * 悬浮窗要在用户切到别的 App 后继续存在，服务不能随 WebView 的创建/销毁反复重启。
 * 本 Activity 独立、无界面、随时可被系统回收；服务本身是 START_STICKY，进程活着就活着。
 *
 * 界面呈现：Activity 使用半透明小尺寸主题，启动后立即可见但不遮挡任何操作，
 * 用户按住返回即可关闭（悬浮窗服务不受影响）。
 */
class OverlayHostActivity : Activity() {

    private val uiThread = Handler(Looper.getMainLooper())

    /** 控制面监听：start/stop 等指令由这里落到服务上 */
    private val bridgeListener = AtomicBoolean(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Log.i(TAG, "悬浮词卡宿主启动")
        handleIntent(intent)
    }

    override fun onNewIntent(intent: android.content.Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        // 从系统「显示在其他应用上层」页面返回：授权可能刚被打开，补一次启动
        if (OverlayPermission.canDrawOverlays(this) && pendingStart) {
            pendingStart = false
            OverlayServiceLauncher.start(this)
        }
        attachBridge()
    }

    override fun onPause() {
        detachBridge()
        super.onPause()
    }

    /** 请求悬浮窗权限：用户授权后回到本页即自动启动（不再要求用户手动退出重进） */
    fun requestPermission() {
        if (OverlayPermission.canDrawOverlays(this)) {
            OverlayServiceLauncher.start(this)
            return
        }
        pendingStart = true
        OverlayPermission.requestOverlayPermission(this)
    }

    private var pendingStart = false

    private fun handleIntent(intent: android.content.Intent?) {
        when (intent?.action) {
            ACTION_START -> {
                if (OverlayPermission.canDrawOverlays(this)) {
                    OverlayServiceLauncher.start(this)
                } else {
                    requestPermission()
                }
            }
            ACTION_STOP -> OverlayServiceLauncher.stop(this)
        }
    }

    /**
     * 挂控制面监听：Rust 写 control.json 后，这里收到 start/stop 指令。
     * 只有本 Activity 处于前台时监听才有意义——后台没有启动前台服务的资格，
     * 提前摘掉监听可以避免「看起来响应了但服务起不来」。
     */
    private fun attachBridge() {
        if (!bridgeListener.compareAndSet(false, true)) return
        OverlayBridge.attach(
            context = this,
            onBatch = { batch: OverlayBatch -> forwardBatch(batch) },
            onCommand = { command, _ -> forwardCommand(command) }
        )
    }

    private fun detachBridge() {
        if (!bridgeListener.compareAndSet(true, false)) return
        OverlayBridge.detach()
    }

    /** 新批次到达：转给正在运行的服务；服务没起来时先拉起 */
    private fun forwardBatch(batch: OverlayBatch) {
        OverlayEventBus.publishBatch(batch)
        if (batch.cards.isNotEmpty() && !OverlayEventBus.serviceRunning()) {
            uiThread.post { OverlayServiceLauncher.start(this) }
        }
    }

    /** 指令转发：start / permission 由 Activity 执行，其余交给服务（若在运行） */
    private fun forwardCommand(command: String) {
        when (command) {
            "start" -> {
                if (OverlayPermission.canDrawOverlays(this)) {
                    OverlayServiceLauncher.start(this)
                } else {
                    requestPermission()
                }
            }
            "permission" -> requestPermission()
            "stop" -> OverlayServiceLauncher.stop(this)
            else -> OverlayEventBus.publishCommand(command)
        }
    }

    override fun onDestroy() {
        detachBridge()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "OverlayHostActivity"

        /** 拉起服务（前台上下文调用） */
        const val ACTION_START = "com.zhuomiancidian.overlay.action.START"

        /** 停止服务 */
        const val ACTION_STOP = "com.zhuomiancidian.overlay.action.STOP"
    }
}
