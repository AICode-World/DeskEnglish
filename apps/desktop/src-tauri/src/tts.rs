/**
 * 系统 TTS 桥接
 * Windows: 通过 PowerShell 调用 System.Speech（SAPI），无需额外依赖
 * macOS: 通过 `say` 命令
 * Linux: 通过 espeak（如已安装）
 * Android/iOS: 无系统命令可用，返回提示由前端改用 Web Speech API
 * 说明：这是占位实现，生产建议接入云端合成 + 本地缓存（见技术文档 7.4）
 */

/// 桌面端朗读文本（同步执行，不阻塞 UI 因为运行在 Tauri 命令线程池）
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub fn speak(text: &str) -> Result<(), String> {
    // 防止注入：拒绝包含特殊字符的文本（单词场景一般只有字母/音标）
    let sanitized: String = text
        .chars()
        .filter(|c| c.is_alphanumeric() || " .'-ˈˌː()[]".contains(*c))
        .collect();
    if sanitized.trim().is_empty() {
        return Err("空文本".into());
    }

    {
        use std::process::Command;

        #[cfg(target_os = "windows")]
        {
            // PowerShell 调用 SAPI，设置英语语音与语速
            let script = format!(
                "Add-Type -AssemblyName System.Speech; \
                 $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
                 $s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Female, \
                   [System.Speech.Synthesis.VoiceAge]::Adult, 0, \
                   [System.Globalization.CultureInfo]::GetCultureInfo('en-US')); \
                 $s.Rate = 0; $s.Speak('{}')",
                sanitized.replace('\'', "''")
            );
            let status = Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .status()
                .map_err(|e| e.to_string())?;
            if !status.success() {
                return Err("系统 TTS 调用失败".into());
            }
        }

        #[cfg(target_os = "macos")]
        {
            let status = Command::new("say")
                .args(["-v", "Samantha", "-r", "160", &sanitized])
                .status()
                .map_err(|e| e.to_string())?;
            if !status.success() {
                return Err("say 命令失败".into());
            }
        }

        #[cfg(target_os = "linux")]
        {
            let status = Command::new("espeak")
                .args(["-v", "en", &sanitized])
                .status()
                .map_err(|e| e.to_string())?;
            if !status.success() {
                return Err("espeak 调用失败".into());
            }
        }

        let _ = &sanitized;
    }

    Ok(())
}

/// 移动端：没有可用的系统命令，交给前端用 Web Speech API 发音
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn speak(text: &str) -> Result<(), String> {
    let sanitized: String = text
        .chars()
        .filter(|c| c.is_alphanumeric() || " .'-ˈˌː()[]".contains(*c))
        .collect();
    if sanitized.trim().is_empty() {
        return Err("空文本".into());
    }
    // 移动端由前端 Web Speech API 处理，这里不视为错误但也不执行
    Err("当前平台请使用内置语音合成".into())
}
