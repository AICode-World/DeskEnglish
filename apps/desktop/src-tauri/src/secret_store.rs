/**
 * 敏感信息存储。
 *
 * 桌面端使用系统凭据管理器；Android 使用 Android Keystore 生成不可导出的
 * AES-GCM 密钥，再加密写入应用私有 SharedPreferences。任何写入失败都向上
 * 返回错误，不再静默退回明文文件。
 */
use tauri::AppHandle;

pub const SESSION_SECRET: &str = "session";
pub const AI_PROVIDER_SECRET: &str = "ai-provider";

fn validate_name(name: &str) -> Result<(), String> {
    if matches!(name, SESSION_SECRET | AI_PROVIDER_SECRET) {
        Ok(())
    } else {
        Err(format!("不支持的敏感信息命名空间: {name}"))
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn desktop_entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.deskenglish.secrets", name)
        .map_err(|e| format!("打开系统凭据管理器失败: {e}"))
}

pub async fn write(app: &AppHandle, name: &str, value: &str) -> Result<(), String> {
    validate_name(name)?;

    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    {
        let _ = app;
        desktop_entry(name)?
            .set_password(value)
            .map_err(|e| format!("写入系统凭据失败: {e}"))
    }

    #[cfg(target_os = "android")]
    {
        #[derive(serde::Deserialize)]
        struct SecretResponse {
            #[allow(dead_code)]
            ok: bool,
        }
        let _: SecretResponse = crate::mobile_services::call(
            app,
            "saveSecret",
            serde_json::json!({ "name": name, "value": value }),
        )
        .await?;
        Ok(())
    }

    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "linux",
        target_os = "android"
    )))]
    {
        let _ = (app, value);
        Err("当前平台没有可用的安全凭据存储".into())
    }
}

pub async fn read(app: &AppHandle, name: &str) -> Result<Option<String>, String> {
    validate_name(name)?;

    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    {
        let _ = app;
        match desktop_entry(name)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("读取系统凭据失败: {e}")),
        }
    }

    #[cfg(target_os = "android")]
    {
        #[derive(serde::Deserialize)]
        struct SecretResponse {
            value: Option<String>,
        }
        let response: SecretResponse =
            crate::mobile_services::call(app, "loadSecret", serde_json::json!({ "name": name }))
                .await?;
        Ok(response.value)
    }

    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "linux",
        target_os = "android"
    )))]
    {
        let _ = app;
        Err("当前平台没有可用的安全凭据存储".into())
    }
}

pub async fn clear(app: &AppHandle, name: &str) -> Result<(), String> {
    validate_name(name)?;

    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    {
        let _ = app;
        match desktop_entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("删除系统凭据失败: {e}")),
        }
    }

    #[cfg(target_os = "android")]
    {
        #[derive(serde::Deserialize)]
        struct SecretResponse {
            #[allow(dead_code)]
            ok: bool,
        }
        let _: SecretResponse =
            crate::mobile_services::call(app, "clearSecret", serde_json::json!({ "name": name }))
                .await?;
        Ok(())
    }

    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "linux",
        target_os = "android"
    )))]
    {
        let _ = app;
        Err("当前平台没有可用的安全凭据存储".into())
    }
}

#[tauri::command]
pub async fn save_ai_secret(app: AppHandle, api_key: String) -> Result<(), String> {
    write(&app, AI_PROVIDER_SECRET, &api_key).await
}

#[tauri::command]
pub async fn load_ai_secret(app: AppHandle) -> Result<Option<String>, String> {
    read(&app, AI_PROVIDER_SECRET).await
}

#[tauri::command]
pub async fn clear_ai_secret(app: AppHandle) -> Result<(), String> {
    clear(&app, AI_PROVIDER_SECRET).await
}
