package com.zhuomiancidian.overlay

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings

/**
 * 悬浮窗权限判定与跳转。
 *
 * 独立成 object 的原因：权限判定既被 Service（回写 status.json）使用，
 * 又被入口 Activity 使用；放在 Service 里会迫使 Activity 依赖 Service 实例。
 * 这里不复用桌面端 pet 的权限逻辑——桌面端没有 SYSTEM_ALERT_WINDOW 概念。
 */
object OverlayPermission {

    fun canDrawOverlays(context: Context): Boolean = Settings.canDrawOverlays(context)

    fun canPostNotifications(context: Context): Boolean =
        context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    /**
     * 跳转到系统「显示在其他应用上层」设置页。
     * 必须由 Activity 发起；Service 在后台直接拉起设置页会触发后台启动限制。
     */
    fun requestOverlayPermission(activity: Activity, requestCode: Int) {
        if (canDrawOverlays(activity)) return
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${activity.packageName}")
        )
        activity.startActivityForResult(intent, requestCode)
    }
}
