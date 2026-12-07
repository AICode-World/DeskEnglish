package com.zhuomiancidian.overlay

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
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
 *
 * 启动路径（Android 12 起强制）：
 *   应用在后台时不能直接 startForeground，本服务由文件指令触发正属于这种情况。
 *   因此服务只能被前台上下文 [OverlayHostActivity] 用 startForegroundService 拉起
 *   （见 [OverlayServiceLauncher]），服务自己不做启动判断。
 *
 * 数据通道：
 *   - 卡片批次与 pause/resume/refresh 指令经 [OverlayEventBus] 从宿主 Activity 转进来；
 *   - cards.json 仍是持久化来源，服务重建（START_STICKY）时先读一次文件补发。
 */
class FloatingOverlayService : Service(), OverlayEventBus.Listener {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val queue = ArrayDeque<OverlayCard>()
    private var windowManager: WindowManager? = null
    private var cardView: FloatingCardView? = null
    private var batch: OverlayBatch? = null
    private var current: OverlayCard? = null

    /** 暂停时保留 current 与队列，resume 继续当前卡片而不是从头开始 */
    private var paused = false

    @Volatile
    private var isRunning = false

    override fun onCreate() {
        super.onCreate()
        windowManager = getSystemService(WINDOW_SERVICE) as WindowManager
        // 必须最先补通知：系统只给 startForegroundService 留 5 秒窗口，
        // 中间插入任何可能阻塞的操作都会触发 ANR 或被直接终止。
        startAsForeground()

        OverlayEventBus.register(this)
        OverlayEventBus.setServiceRunning(true)

        // 冷启动补读：宿主可能已把批次写进文件但还没来得及转进内存
        OverlayBridge.readBatchForRefresh()?.let { handleBatch(it) }
        refreshStatus()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        refreshStatus()
        // START_STICKY：被系统回收后重建只带空 Intent，靠重读 cards.json 恢复
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        detachCardView(clearCurrent = true)
        OverlayEventBus.unregister(this)
        OverlayEventBus.setServiceRunning(false)
        refreshStatus()
        super.onDestroy()
    }

    // ── OverlayEventBus.Listener（回调可能在任意线程，统一回主线程） ──────

    override fun onBatch(batch: OverlayBatch) {
        mainHandler.post { handleBatch(batch) }
    }

    override fun onCommand(command: String) {
        mainHandler.post { handleCommand(command) }
    }

    // ── 批次与指令 ───────────────────────────────────────────────

    private fun handleBatch(newBatch: OverlayBatch) {
        batch = newBatch
        queue.clear()
        queue.addAll(newBatch.cards)
        current = null
        paused = false
        // 新批次到达：仅在运行状态下渲染首张；每次评分后原地渲染下一张，
        // 全程零网络、零 WebView。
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
                stopSelf()
            }
            "pause" -> {
                // 暂停只摘掉 View，保留 current 与队列，resume 时继续当前卡片。
                isRunning = false
                paused = true
                detachCardView(clearCurrent = false)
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
        paused = false
        val card = current
        if (card != null) {
            ensureCardView().bind(card, OverlayBridge.pendingSyncCount())
        } else {
            showNextCard()
        }
    }

    private fun showNextCard() {
        val next = queue.removeFirstOrNull()
        if (next == null) {
            // 本批次完成：移除悬浮窗；不写任何 local_seq。
            removeCardView()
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
        cardView?.setPendingCount(OverlayBridge.pendingSyncCount())
        showNextCard()
    }

    private fun ensureCardView(): FloatingCardView {
        cardView?.let { return it }
        val view = FloatingCardView(this).apply {
            onGrade = { grade -> handleGrade(grade) }
            onClose = { stopSelf() }
        }
        if (!OverlayPermission.canDrawOverlays(this)) {
            Log.w(TAG, "无悬浮窗权限，不 addView")
            return view // 仅作占位返回，调用方 bind 不产生可见窗口
        }
        val wm = windowManager
        if (wm == null) {
            Log.e(TAG, "WindowManager 未初始化，无法 addView")
            return view
        }
        // 【待真机验证】部分定制 ROM（MIUI/EMUI 等）会对 TYPE_APPLICATION_OVERLAY
        // 追加自己的「悬浮窗」开关并让 addView 抛异常；这里失败就不记 cardView，
        // 避免后续 removeView 作用在一个从未挂上的 View 上。
        val added = runCatching { wm.addView(view, overlayLayoutParams()) }
            .onFailure { Log.e(TAG, "addView 失败（可能是 ROM 的悬浮窗限制）", it) }
        if (added.isSuccess) {
            cardView = view
        }
        return view
    }

    /**
     * 摘掉悬浮 View。
     * @param clearCurrent true 表示本批结束（连当前卡片一起清），false 表示暂停（保留 current 以便 resume）
     */
    private fun detachCardView(clearCurrent: Boolean) {
        cardView?.let { view ->
            runCatching { windowManager?.removeViewImmediate(view) }
                .onFailure { Log.w(TAG, "removeView 失败", it) }
        }
        cardView = null
        if (clearCurrent) current = null
        refreshStatus()
    }

    private fun removeCardView() = detachCardView(clearCurrent = true)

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
            // Android 14 起 specialUse 前台服务必须显式指定类型，否则抛 SecurityException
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
            context = this,
            granted = OverlayPermission.canDrawOverlays(this),
            running = isRunning && cardView != null && !paused
        )
    }

    companion object {
        private const val TAG = "FloatingOverlayService"
        private const val NOTIFICATION_ID = 20261207
    }
}
