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
 *
 * 启动路径（Android 12 起强制）：
 *   应用在后台时不能直接 startForeground。因此服务由用户点击设置页时
 *   发起的 Tauri mobile plugin 调用，
 *   在当前前台上下文用 startForegroundService 拉起。
 *
 * 数据通道：cards.json 是唯一卡片来源，评分追加到 review_events.jsonl。
 * 服务重建（START_STICKY）时直接重读文件恢复。
 */
class FloatingOverlayService : Service() {

    private val queue = ArrayDeque<OverlayCard>()
    private var windowManager: WindowManager? = null
    private var cardView: FloatingCardView? = null
    private var batch: OverlayBatch? = null
    private var current: OverlayCard? = null
    private var consumed = 0

    @Volatile
    private var isRunning = false

    override fun onCreate() {
        super.onCreate()
        OverlayBridge.initialize(applicationContext)
        windowManager = getSystemService(WINDOW_SERVICE) as WindowManager
        // 必须最先补通知：系统只给 startForegroundService 留 5 秒窗口，
        // 中间插入任何可能阻塞的操作都会触发 ANR 或被直接终止。
        startAsForeground()

        OverlayEventBus.setServiceRunning(true)
        isRunning = OverlayPermission.canDrawOverlays(this)
        // 冷启动补读：宿主可能已把批次写进文件但还没来得及转进内存
        OverlayBridge.readBatchForRefresh()?.let { handleBatch(it) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // START_STICKY：被系统回收后重建只带空 Intent，靠重读 cards.json 恢复
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        detachCardView(clearCurrent = true)
        OverlayEventBus.setServiceRunning(false)
        super.onDestroy()
    }

    // ── 批次与指令 ───────────────────────────────────────────────

    private fun handleBatch(newBatch: OverlayBatch) {
        batch = newBatch
        queue.clear()
        queue.addAll(newBatch.cards)
        consumed = OverlayBridge
            .readProgress(this, newBatch.batch_id)
            .coerceIn(0, queue.size)
        repeat(consumed) { queue.removeFirstOrNull() }
        current = null
        // 新批次到达：仅在运行状态下渲染首张；每次评分后原地渲染下一张，
        // 全程零网络、零 WebView。
        if (isRunning) showNextCard()
    }

    private fun showNextCard() {
        val next = queue.removeFirstOrNull()
        if (next == null) {
            // 本批次完成：移除悬浮窗；不写任何 local_seq。
            removeCardView()
            isRunning = false
            stopSelf()
            return
        }
        current = next
        val view = ensureCardView()
        view.bind(next, OverlayBridge.pendingSyncCount(this))
    }

    private fun handleGrade(grade: Int) {
        val card = current ?: return
        val deviceId = batch?.device_id.orEmpty()
        // 立即追加 ov-<UUID> 事件，再原地渲染下一张。
        if (!OverlayBridge.appendReviewEvent(card.word_id, grade, deviceId)) {
            Log.e(TAG, "评分未落盘，停留在当前卡片")
            return
        }
        consumed += 1
        batch?.let { OverlayBridge.saveProgress(this, it.batch_id, consumed) }
        cardView?.setPendingCount(OverlayBridge.pendingSyncCount(this))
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
     * @param clearCurrent true 表示本批结束并清掉当前卡片
     */
    private fun detachCardView(clearCurrent: Boolean) {
        cardView?.let { view ->
            runCatching { windowManager?.removeViewImmediate(view) }
                .onFailure { Log.w(TAG, "removeView 失败", it) }
        }
        cardView = null
        if (clearCurrent) current = null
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
        val density = resources.displayMetrics.density
        val available = resources.displayMetrics.widthPixels - (32 * density).toInt()
        val width = minOf((320 * density).toInt(), available)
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

    companion object {
        private const val TAG = "FloatingOverlayService"
        private const val NOTIFICATION_ID = 20261207
    }
}
