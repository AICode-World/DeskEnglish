package com.zhuomiancidian.overlay

import android.app.Activity
import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.app.ActivityCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android 侧安全存储与悬浮窗控制。
 *
 * 密钥只存在 Android Keystore，文件即使被 root/adb 取出也无法在设备外解密。
 * 所有写操作都同步完成后再 resolve，避免前端误以为已持久化。
 */
@TauriPlugin
class MobileServicesPlugin(private val activity: Activity) : Plugin(activity) {
    private val prefs = activity.getSharedPreferences("desk_english_secure", Activity.MODE_PRIVATE)
    private val keyStore = KeyStore.getInstance("AndroidKeyStore").apply {
        load(null, null)
    }

    private fun secretKey(): SecretKey {
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            "AndroidKeyStore"
        )
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    private fun validName(name: String): Boolean =
        name == "session" || name == "ai-provider"

    private fun encrypt(value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val iv = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
        val body = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
        return "$iv:$body"
    }

    private fun decrypt(payload: String): String {
        val separator = payload.indexOf(':')
        require(separator > 0) { "安全存储内容损坏" }
        val iv = Base64.decode(payload.substring(0, separator), Base64.NO_WRAP)
        val body = Base64.decode(payload.substring(separator + 1), Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(body), Charsets.UTF_8)
    }

    @Command
    fun saveSecret(invoke: Invoke) {
        runCatching {
            val args = invoke.getArgs()
            val name = args.getString("name")
            val value = args.getString("value")
            require(validName(name)) { "不支持的敏感信息命名空间" }
            require(value.length <= MAX_SECRET_LENGTH) { "敏感信息过大" }
            check(prefs.edit().putString(name, encrypt(value)).commit()) {
                "写入安全存储失败"
            }
            JSObject().put("ok", true)
        }.onSuccess { invoke.resolve(it) }.onFailure { invoke.reject(it.message, it) }
    }

    @Command
    fun loadSecret(invoke: Invoke) {
        runCatching {
            val name = invoke.getArgs().getString("name")
            require(validName(name)) { "不支持的敏感信息命名空间" }
            val value = prefs.getString(name, null)?.let(::decrypt)
            JSObject().put("value", value)
        }.onSuccess { invoke.resolve(it) }.onFailure { invoke.reject(it.message, it) }
    }

    @Command
    fun clearSecret(invoke: Invoke) {
        runCatching {
            val name = invoke.getArgs().getString("name")
            require(validName(name)) { "不支持的敏感信息命名空间" }
            check(prefs.edit().remove(name).commit()) { "清除安全存储失败" }
            JSObject().put("ok", true)
        }.onSuccess { invoke.resolve(it) }.onFailure { invoke.reject(it.message, it) }
    }

    @Command
    fun overlayStatus(invoke: Invoke) {
        runCatching {
            JSObject()
                .put("granted", OverlayPermission.canDrawOverlays(activity))
                .put("running", OverlayEventBus.serviceRunning())
        }.onSuccess { invoke.resolve(it) }.onFailure { invoke.reject(it.message, it) }
    }

    @Command
    fun requestOverlayPermission(invoke: Invoke) {
        val opened = OverlayPermission.requestOverlayPermission(activity)
        if (opened) invoke.resolve() else invoke.reject("无法打开悬浮窗授权页")
    }

    @Command
    fun startOverlay(invoke: Invoke) {
        OverlayBridge.initialize(activity.applicationContext)
        val granted = OverlayPermission.canDrawOverlays(activity)
        if (!granted) {
            invoke.reject("请先授予悬浮窗权限", "OVERLAY_PERMISSION_REQUIRED")
            return
        }
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ActivityCompat.checkSelfPermission(
                activity,
                Manifest.permission.POST_NOTIFICATIONS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(
                activity,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                NOTIFICATION_PERMISSION_REQUEST
            )
        }
        val started = OverlayServiceLauncher.start(activity)
        if (!started) {
            invoke.reject("启动悬浮词卡服务失败", "OVERLAY_START_FAILED")
            return
        }
        invoke.resolve(JSObject().put("started", true))
    }

    @Command
    fun stopOverlay(invoke: Invoke) {
        OverlayServiceLauncher.stop(activity)
        invoke.resolve()
    }

    companion object {
        private const val KEY_ALIAS = "desk_english_secure_v1"
        private const val MAX_SECRET_LENGTH = 64 * 1024
        private const val NOTIFICATION_PERMISSION_REQUEST = 4102
    }
}
