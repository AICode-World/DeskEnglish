package com.zhuomiancidian.overlay

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.PixelFormat
import android.os.Build
import android.os.IBinder
import android.util.Log
import android.view.Gravity
import android.view.WindowManager
import com.zhuomiancidian.overlay.model.OverlayBatch
import com.zhuomiancidian.overlay.model.OverlayCard

/**
 * 前台 Service + 悬浮词卡宿主。
 *
 * 为什么独立成模块而不是塞进 Tauri app 模块：
 *   Service 只依赖 Android Framework 与文件协议，不引用任何 Rust/JNI/Plugin 符号；
 *   这样桌面端（Tauri 窗口）与 Android 悬浮窗可以独立发布、独立排障。
 */
class FloatingOverlayService : Service() {

    private val queue = ArrayDeque<OverlayCard>()
    private var windowManager: WindowManager? = null
    private var cardView: FloatingCardView? = null
    private var batch: OverlayBatch? = null
    private var current: OverlayCard? = null
    @Volatile
    private var isRunning = false

    override fun onCreate() {
        super.onCreate()
        windowManager = getSystemService(WINDOW_SERVICE) as WindowManager
        startAsForeground()

        OverlayBridge.attach(
            context = this,
            onBatch = { handleBatch(it) },
            onCommand = { command, _ -> handleCommand(command) }
        )
        refreshStatus()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        refreshStatus()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        removeCardView()
        OverlayBridge.detach()
        super.onDestroy()
    }

    private fun handleBatch(newBatch: OverlayBatch) {
        batch = newBatch
        queue.clear()
        queue.addAll(newBatch.cards)
        // 新批次到达：仅在 start 状态下渲染首张；每次评分后原地渲染下一张，
        // 全程零网络、零 WebView。stop 状态下只更新内存队列，等 start 再展示。
        if (isRunning) showNextCard()
    }

    private fun handleCommand(command: String) {
        when (command) {
            "start" -> {
                if (OverlayPermission.canDrawOverlays(this)) {
                    // 已在运行则不重复弹卡（start 指令可能被重放）。
                    if (!(isRunning && cardView != null)) resumeShowing()
                } else {
                    isRunning = false
                    Log.w(TAG, "收到 start 但未授予 SYSTEM_ALERT_WINDOW，忽略")
                }
            }
            "stop" -> {
                isRunning = false
                removeCardView()
            }
            "pause" -> {
                // 暂停只摘掉 View，保留 current 与队列，resume 时继续当前卡片。
                isRunning = false
                hideCardView()
            }
            "resume" -> {
                if (OverlayPermission.canDrawOverlays(this)) resumeShowing()
            }
            "refresh" -> {
                // 重新读一次 cards.json；Rust 侧刷新批次后可用该指令强制同步。
                OverlayBridge.readBatchForRefresh()?.let { handleBatch(it) }
            }
            "permission" -> {
                // 权限申请必须由 Activity 发起；这里只回写当前授权态。
                if (!OverlayPermission.canDrawOverlays(this)) isRunning = false
            }
            else -> Log.w(TAG, "未知 control command: $command")
        }
        refreshStatus()
    }

    private fun resumeShowing() {
        isRunning = true
        val card = current
        if (card != null) {
            ensureCardView().bind(card, OverlayBridge.pendingSyncCount())
        } else {
            showNextCard()
        }
    }

    private fun hideCardView() {
        cardView?.let { view ->
            runCatching { windowManager?.removeViewImmediate(view) }
                .onFailure { Log.w(TAG, "removeView 失败", it) }
        }
        cardView = null
    }

    private fun showNextCard() {
        val next = queue.removeFirstOrNull()
        if (next == null) {
            // 本批次完成：移除悬浮窗；不写任何 local_seq。
            removeCardView()
            refreshStatus()
            return
        }
        current = next
        val view = ensureCardView()
        view.bind(next, OverlayBridge.pendingSyncCount())
    }

    private fun handleGrade(grade: Int) {
        val card = current ?: return
        val deviceId = batch?.device_id.orEmpty()
        // 立即追加 ov-<UUID> 事件，再原地渲染下一张。
        OverlayBridge.appendReviewEvent(card.word_id, grade, deviceId)
        showNextCard()
    }

    private fun ensureCardView(): FloatingCardView {
        cardView?.let { return it }
        if (!OverlayPermission.canDrawOverlays(this)) {
            Log.w(TAG, "无悬浮窗权限，不 addView")
            return FloatingCardView(this) // 仅作占位返回，调用方 bind 不产生可见窗口
        }
        val view = FloatingCardView(this).apply {
            onGrade = { grade -> handleGrade(grade) }
            onClose = { stopSelf() }
        }
        val wm = windowManager
        if (wm == null) {
            Log.e(TAG, "WindowManager 未初始化，无法 addView")
            return view
        }
        wm.addView(view, overlayLayoutParams())
        // 【待真机验证】部分定制 ROM（MIUI/EMUI 等）会对 TYPE_APPLICATION_OVERLAY
        // 追加自己的「悬浮窗」开关；addView 抛异常时需按 ROM 白名单处理。
        cardView = view
        return view
    }

    private fun removeCardView() {
        cardView?.let { view ->
            runCatching { windowManager?.removeViewImmediate(view) }
                .onFailure { Log.w(TAG, "removeView 失败", it) }
        }
        cardView = null
        current = null
        refreshStatus()
    }

    /**
     * 【待真机验证】WindowManager 布局参数：
     *   - TYPE_APPLICATION_OVERLAY 仅 API 26+ 可用；minSdk 24 的兼容分支用旧 TYPE_PHONE。
     *   - FLAG_NOT_FOCUSABLE / FLAG_NOT_TOUCH_MODAL 组合保证不抢前台焦点、
     *     触摸卡片外区域仍透传给下层应用；不同 ROM 表现需真机确认。
     */
    private fun overlayLayoutParams(): WindowManager.LayoutParams {
        @Suppress("DEPRECATION")
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            WindowManager.LayoutParams.TYPE_PHONE
        }
        val width = (320 * resources.displayMetrics.density).toInt()
        return WindowManager.LayoutParams(
            width,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.END
            x = 16
            y = 160
        }
    }

    private fun startAsForeground() {
        val channelId = "overlay_foreground"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                "悬浮词卡",
                NotificationManager.IMPORTANCE_LOW
            ).apply { description = "桌面词点后台词卡服务" }
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
        // 用旧构造器 + setChannelId：minSdk 24 上 Notification.Builder(Context, String)
        // 尚不存在（API 26 才加入），直接用双参构造器会在低版本崩溃。
        @Suppress("DEPRECATION")
        val builder = Notification.Builder(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder.setChannelId(channelId)
        }
        val notification: Notification = builder
            // smallIcon 用桌面 logo 的「词」字做成白色镂空图（drawable-nodpi/ic_stat_word.png），
            // Android 通知栏只保留 alpha 轮廓并涂白，整张绿底 logo 会变成白块，故只取字形。
            .setSmallIcon(com.zhuomiancidian.overlay.R.drawable.ic_stat_word)
            .setContentTitle("桌面词点 · 悬浮词卡")
            .setContentText("正在后台显示单词卡片")
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            // 【待真机验证】Android 14 前台服务类型 specialUse 需清单声明 subtype 与权限。
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun refreshStatus() {
        OverlayBridge.setRuntimeState(
            granted = OverlayPermission.canDrawOverlays(this),
            running = isRunning && cardView != null
        )
    }

    companion object {
        private const val TAG = "FloatingOverlayService"
        private const val NOTIFICATION_ID = 20261207
    }
}
