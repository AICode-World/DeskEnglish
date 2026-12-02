/**
 * 系统 TTS 桥接
 * Windows: 通过隐藏窗口的 PowerShell 调用 SAPI（COM），无需额外依赖
 * macOS: 通过 `say` 命令
 * Linux: 通过 espeak（如已安装）
 * Android/iOS: 无系统命令可用，返回提示由前端改用 Web Speech API
 *
 * 关键点（Windows）：
 *  1. 子进程必须带 CREATE_NO_WINDOW，否则每次朗读都会闪一个黑色控制台窗口；
 *  2. 缺英文语音包时 SelectVoice 会抛异常，这里 catch 后回落到默认语音，
 *     不能把「没找到 en-US 音色」当成整体失败——用户明明听到了声音却看到报错；
 *  3. 只有 spawn 失败或脚本真正异常时才返回 Err，避免「有声却报不可用」。
 */

/// 文本白名单：只保留字母/数字/常见音标符号，防止命令注入
fn sanitize(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric() || " .'-ˈˌː()[]".contains(*c))
        .collect()
}

/// 桌面端朗读文本（同步执行，不阻塞 UI，因为运行在 Tauri 命令线程池）
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub fn speak(text: &str) -> Result<(), String> {
    let sanitized = sanitize(text);
    if sanitized.trim().is_empty() {
        return Err("空文本".into());
    }

    #[cfg(target_os = "windows")]
    {
        return speak_windows(&sanitized);
    }

    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let status = Command::new("say")
            .args(["-v", "Samantha", "-r", "160", &sanitized])
            .status()
            .map_err(|e| format!("无法调用 say：{e}"))?;
        if !status.success() {
            return Err("say 命令失败".into());
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let status = Command::new("espeak")
            .args(["-v", "en", &sanitized])
            .status()
            .map_err(|e| format!("无法调用 espeak：{e}"))?;
        if !status.success() {
            return Err("espeak 调用失败".into());
        }
        Ok(())
    }
}

/// Windows：隐藏窗口的 PowerShell + SAPI COM 合成
#[cfg(target_os = "windows")]
fn speak_windows(sanitized: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    /// CREATE_NO_WINDOW：子进程不分配控制台（否则会出现小黑框）
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // PowerShell 单引号字符串内只需把 ' 变成 ''
    let text = sanitized.replace('\'', "''");

    // 优先选英文音色；没有英文音色就保持系统默认，不视为错误
    let script = format!(
        "$ErrorActionPreference = 'Stop'; \
         try {{ \
           $v = New-Object -ComObject SAPI.SpVoice; \
           try {{ \
             $en = @($v.GetVoices()) | Where-Object {{ $_.GetDescription() -match '(?i)english|zira|david|mark|hazel|george' }} | Select-Object -First 1; \
             if ($en) {{ $v.Voice = $en }} \
           }} catch {{ }}; \
           $v.Rate = 0; \
           $v.Speak('{text}') | Out-Null; \
         }} catch {{ [Console]::Error.WriteLine($_.Exception.Message); exit 1 }}"
    );

    let output = Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &script,
        ])
        // 双保险：即使 -WindowStyle Hidden 因系统策略失效，也不会弹控制台
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("无法调用系统语音：{e}"))?;

    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if detail.is_empty() {
            "系统语音合成失败".into()
        } else {
            detail
        });
    }
    Ok(())
}

/// 移动端：没有可用的系统命令，交给前端用 Web Speech API 发音
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn speak(text: &str) -> Result<(), String> {
    let sanitized = sanitize(text);
    if sanitized.trim().is_empty() {
        return Err("空文本".into());
    }
    // 移动端由前端 Web Speech API 处理，这里不视为错误但也不执行
    Err("当前平台请使用内置语音合成".into())
}
