/**
 * 系统 TTS 桥接
 * Windows: 通过 PowerShell 调用 System.Speech（SAPI），无需额外依赖
 * macOS: 通过 `say` 命令
 * Linux: 通过 espeak（如已安装）
 * 说明：这是占位实现，生产建议接入云端合成 + 本地缓存（见技术文档 7.4）
 */
use std::process::Command;

/// 跨平台朗读文本（同步执行，不阻塞 UI 因为运行在 Tauri 命令线程池）
pub fn speak(text: &str) -> Result<(), String> {
    // 防止注入：拒绝包含特殊字符的文本（单词场景一般只有字母/音标）
    let sanitized: String = text
        .chars()
        .filter(|c| c.is_alphanumeric() || " .'-ˈˌː()[]".contains(*c))
        .collect();
    if sanitized.trim().is_empty() {
        return Err("空文本".into());
    }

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

    Ok(())
}
