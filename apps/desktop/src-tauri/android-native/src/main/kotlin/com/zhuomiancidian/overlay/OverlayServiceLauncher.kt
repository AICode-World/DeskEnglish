package com.zhuomiancidian.overlay

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.util.Log

/**
 * 拉起 / 停止悬浮词卡服务。
 *
 * 为什么启动这一步必须在 Kotlin 里做：Android 12 起，应用从后台直接调用
 * `Service.startForeground()` 会抛 `ForegroundServiceStartNotAllowedException`
 * （TimeLimitExceeded）。悬浮窗服务由文件指令触发，属于典型的后台启动，
 * 自己再调 startForeground 必崩。可行路径只有一条：由宿主 Activity（此时应用
 * 处于前台、有用户操作上下文）用 `startForegroundService()` 把服务拉起来，
 * 服务在 onCreate 里补通知后调用 startForeground 才是合法时机。
 *
 * 所以文件协议里的 start / stop 只是「请求」，真正拉起与停止服务由本类执行：
 * 宿主侧 Activity 读到 start 指令就调 [start]；停止同理。
 */
object OverlayServiceLauncher {
    private const val TAG = "OverlayServiceLauncher"

    /**
     * 启动前台服务。
     * @return 是否成功发出启动请求（false 表示当前上下文不能启动前台服务，
     *         例如没有悬浮窗权限、或本就在后台）
     */
    fun start(context: Context): Boolean {
        if (!OverlayPermission.canDrawOverlays(context)) {
            Log.w(TAG, "未授予悬浮窗权限，跳过启动")
            return false
        }
        val intent = Intent(context, FloatingOverlayService::class.java)
        return runCatching {
            Services.startForeground(context, intent)
            true
        }.getOrElse { err ->
            Log.e(TAG, "启动悬浮词卡服务失败", err)
            false
        }
    }

    /** 停止服务并移除悬浮窗 */
    fun stop(context: Context) {
        val intent = Intent(context, FloatingOverlayService::class.java)
        runCatching { context.stopService(intent) }
            .onFailure { Log.w(TAG, "停止悬浮词卡服务失败", it) }
    }

    /** 服务是否可用（manifest 里声明了且系统认得出），供宿主在启动前做一次自检 */
    fun isInstalled(context: Context): Boolean = runCatching {
        val info = context.packageManager.getServiceInfo(
            android.content.ComponentName(context, FloatingOverlayService::class.java),
            PackageManager.GET_META_DATA
        )
        info.name.isNotEmpty()
    }.getOrDefault(false)

    /**
     * 版本差异集中在这里：API 26 起必须用 startForegroundService，
     * 24/25 上该 API 不存在会抛 NoSuchMethodError，只能退回 startService。
     */
    private object Services {
        fun startForeground(context: Context, intent: Intent) {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }
}
