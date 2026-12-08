/**
 * Android 原生能力桥：安全存储与悬浮窗控制。
 *
 * 以 Tauri mobile plugin 注册，而不是继续用 control.json 轮询。插件调用由当前
 * WebView Activity 发起，满足 Android 12+ 前台服务启动限制，也避免 JNI 在
 * attach 线程查找应用类失败的问题。
 */
use tauri::plugin::{Builder, TauriPlugin};
use tauri::Wry;

#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, Manager};

#[cfg(target_os = "android")]
#[derive(Clone)]
pub struct MobileServicesHandle {
    inner: PluginHandle<Wry>,
}

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("mobile-services")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let inner = api.register_android_plugin(
                    "com.zhuomiancidian.overlay",
                    "MobileServicesPlugin",
                )?;
                app.manage(MobileServicesHandle { inner });
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (app, api);
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
pub async fn call<T>(
    app: &tauri::AppHandle,
    command: &str,
    payload: serde_json::Value,
) -> Result<T, String>
where
    T: serde::de::DeserializeOwned,
{
    let handle = app.state::<MobileServicesHandle>().inner.clone();
    handle
        .run_mobile_plugin_async(command, payload)
        .await
        .map_err(|e| format!("Android 原生服务调用失败: {e}"))
}

#[cfg(not(target_os = "android"))]
pub async fn call<T>(
    _app: &tauri::AppHandle,
    _command: &str,
    _payload: serde_json::Value,
) -> Result<T, String>
where
    T: serde::de::DeserializeOwned,
{
    Err("Android 原生服务仅在 Android 平台可用".into())
}
