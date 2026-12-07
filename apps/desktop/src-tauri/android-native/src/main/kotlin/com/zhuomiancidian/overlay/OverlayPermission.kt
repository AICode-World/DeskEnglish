package com.zhuomiancidian.overlay

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings

/**
 * 悬浮窗权限判定与申请入口。
 *
 * 独立成 object 的原因：Service（回写 status.json、决定要不要 addView）、
 * 宿主 Activity（申请授权）和启动器（拉起前检查）都要查同一件事，
 * 集中一处避免三处口径不一致。这里不复用桌面端 pet 的权限逻辑——
 * 桌面端没有 SYSTEM_ALERT_WINDOW 概念。
 */
object OverlayPermission {

    /** 悬浮窗权限：没有它 addView 与拉起前台服务都没有意义 */
    fun canDrawOverlays(context: Context): Boolean = Settings.canDrawOverlays(context)

    /**
     * 跳转到系统「显示在其他应用上层」设置页，返回是否已发出跳转。
     *
     * 必须由 Activity（或带 FLAG_ACTIVITY_NEW_TASK 的前台上下文）发起：
     * 这个页面属于特殊权限授权，后台启动 Activity 会被系统拦截。
     * 用户授权后系统不会自动回到本应用，调用方要在 onResume 里复查权限。
     */
    fun requestOverlayPermission(context: Context): Boolean {
        if (canDrawOverlays(context)) return true
        return runCatching {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        }.getOrElse { err ->
            android.util.Log.w("OverlayPermission", "打开悬浮窗授权页失败", err)
            false
        }
    }
}
