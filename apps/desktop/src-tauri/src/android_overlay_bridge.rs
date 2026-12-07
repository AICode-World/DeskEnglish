/**
 * Android 悬浮窗桥接层（控制面 + 数据面）
 *
 * 设计取舍：
 * 1. 控制面走应用私有目录下的文件轮询（Rust 写 control.json，Kotlin 读；
 *    Kotlin 写 status.json，Rust/前端读），不接 Tauri Plugin / JNI，
 *    避免把 Android 原生代码与桌面 Tauri 命令绑死。
 * 2. 悬浮窗完全绕开 overlay.rs 的 mobile_impl 空壳：那个模块是桌面 pet 窗口
 *    在移动端的编译垫片，不是系统悬浮窗实现；这里只做跨进程数据交换。
 * 3. 悬浮窗事件用 `ov-<UUID>` 自发号，按 event_id 字符串主键幂等去重。
 *    绝不调用 sync-engine.ts 的 nextEventId()，也不读写 local_seq：
 *    local_seq 属于主 App 的 SQLite 事件序列，碰了会与前端事件撞号并丢事件。
 *
 * 桌面端：所有命令返回 BRIDGE_UNAVAILABLE，保证桌面 cargo check 不受影响。
 * 【待真机验证】app_data_dir()/overlay 在 Android 上的实际可写路径与文件权限。
 */
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const BRIDGE_UNAVAILABLE: &str = "BRIDGE_UNAVAILABLE: Android 悬浮窗桥接仅移动端可用";
const OVERLAY_DIR: &str = "overlay";
const DEFAULT_BOOK: &str = "cet4_full";
const DEFAULT_LIMIT: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayCard {
    pub word_id: String,
    pub word: String,
    pub phonetic: Option<String>,
    pub definition: String,
    pub example: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayBatch {
    pub batch_id: String,
    pub device_id: String,
    pub cards: Vec<OverlayCard>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayReviewEvent {
    pub event_id: String,
    pub word_id: String,
    pub grade: u8,
    pub reviewed_at: i64,
    pub device_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OverlayStatus {
    #[serde(default)]
    pub granted: bool,
    #[serde(default)]
    pub running: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct OverlayAck {
    pub started: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PrefetchResult {
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct DrainResult {
    pub drained: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct OverlayControl {
    #[serde(rename = "type")]
    kind: String,
    seq: u64,
    command: String,
    payload: serde_json::Value,
    timestamp_ms: i64,
}

fn ensure_android() -> Result<(), String> {
    if cfg!(target_os = "android") {
        Ok(())
    } else {
        Err(BRIDGE_UNAVAILABLE.to_string())
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn overlay_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取应用数据目录失败: {e}"))?;
    let dir = base.join(OVERLAY_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("创建悬浮窗数据目录失败: {e}"))?;
    Ok(dir)
}

/// 先写同目录临时文件再 rename，避免 Kotlin 读到半截 JSON。
/// std::fs::rename 在 Windows 上也能覆盖已存在文件（已实测），无需先删旧文件。
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let tmp = path.with_file_name(format!(".{file_name}.{}.tmp", Uuid::new_v4()));
    {
        let mut file = File::create(&tmp).map_err(|e| format!("创建临时文件失败: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("写入临时文件失败: {e}"))?;
        file.sync_all().map_err(|e| format!("刷盘失败: {e}"))?;
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("原子替换失败: {err}"));
    }
    Ok(())
}

fn next_control_seq(dir: &Path) -> u64 {
    let text = fs::read_to_string(dir.join("control.json")).unwrap_or_default();
    let value: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    value.get("seq").and_then(|v| v.as_u64()).unwrap_or(0) + 1
}

/// 控制面：Rust 写 control.json，Kotlin 轮询读取。
/// seq 单调递增，避免 Kotlin 漏掉同一命令的重复下发。
pub fn write_control(app: &AppHandle, command: &str, seq: u64) -> Result<(), String> {
    let dir = overlay_dir(app)?;
    let control = OverlayControl {
        kind: "control".to_string(),
        seq,
        command: command.to_string(),
        payload: serde_json::json!({}),
        timestamp_ms: now_ms(),
    };
    let bytes = serde_json::to_vec(&control).map_err(|e| format!("序列化控制指令失败: {e}"))?;
    atomic_write(&dir.join("control.json"), &bytes)
}

/// 状态面：Kotlin 写 status.json，前端读；文件缺失或字段缺失按 false 处理。
pub fn read_status(app: &AppHandle) -> Result<OverlayStatus, String> {
    let path = overlay_dir(app)?.join("status.json");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(OverlayStatus::default()),
        Err(err) => return Err(format!("读取悬浮窗状态失败: {err}")),
    };
    serde_json::from_str(&text).map_err(|e| format!("解析悬浮窗状态失败: {e}"))
}

async fn open_db_pool(app: &AppHandle) -> Result<sqlx::SqlitePool, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取应用配置目录失败: {e}"))?;
    fs::create_dir_all(&config_dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let db_path = config_dir.join("words.db");
    let opts = SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(true);
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
        .map_err(|e| format!("打开本地词库失败: {e}"))
}

/// Android 上凭据只落 auth.json（见 commands.rs 的 auth_file），
/// 这里只读 user_id 用于 LEFT JOIN；不触碰 token 内容。
/// 【待真机验证】登录后 auth.json 的实际落盘路径。
fn current_user_id(app: &AppHandle) -> Option<String> {
    let dir = app.path().app_config_dir().ok()?;
    let text = fs::read_to_string(dir.join("auth.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("user_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

async fn current_device_id(pool: &sqlx::SqlitePool) -> Result<String, String> {
    let device_id: Option<String> = sqlx::query_scalar(
        "SELECT device_id FROM english_study_sync_meta WHERE id = 1",
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("读取设备标识失败: {e}"))?;
    device_id.ok_or_else(|| "缺少 device_id，请先初始化本地数据库".to_string())
}

async fn current_book(pool: &sqlx::SqlitePool) -> Result<String, String> {
    let book: Option<String> = sqlx::query_scalar(
        "SELECT value FROM english_study_settings WHERE key = 'current_book'",
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("读取当前词库失败: {e}"))?;
    Ok(book.filter(|s| !s.is_empty()).unwrap_or_else(|| DEFAULT_BOOK.to_string()))
}

#[tauri::command]
pub fn overlay_permission_status(app: AppHandle) -> Result<OverlayStatus, String> {
    ensure_android()?;
    read_status(&app)
}

/// 写入一条控制指令，并（仅 Android）把宿主 Activity 拉起来执行。
///
/// 为什么必须拉起 Activity：Android 12 起后台不能启动前台服务，
/// 悬浮窗服务（FloatingOverlayService）只允许由处于前台的 Activity 通过
/// startForegroundService 启动。只写 control.json 的话没有任何前台上下文，
/// 服务永远不会被创建——这正是之前「点了启动但悬浮窗不出现」的原因。
///
/// 拉起方式：借 tauri 的 runtime handle 把调用投递到 Android 主线程，
/// 在主线程上拿到当前 Activity 再 startActivity（后台线程启动 Activity 会被系统拒绝）。
#[cfg(target_os = "android")]
fn dispatch_control(app: &AppHandle, command: &str) -> Result<(), String> {
    let dir = overlay_dir(app)?;
    write_control(app, command, next_control_seq(&dir))?;

    let action = match command {
        "stop" => "STOP",
        _ => "START",
    };
    launch_host_activity(app, action)
}

/// 在主线程上拉起宿主 Activity。
/// 只认 START / STOP 两个动作：permission 由 Activity 自己在 onResume 里复查授权，
/// 不需要额外拉起；refresh/pause/resume 由服务侧的 OverlayEventBus 处理。
#[cfg(target_os = "android")]
fn launch_host_activity(app: &AppHandle, action: &'static str) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let runtime_handle = app.runtime_handle.clone();
    runtime_handle.run_on_android_context(move |env, activity, _webview| {
        let result = call_kotlin_dispatch(env, activity, action);
        let _ = tx.send(result);
    });

    match rx.recv_timeout(std::time::Duration::from_secs(3)) {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err("悬浮窗宿主拒绝了启动请求（是否已授予悬浮窗权限？）".to_string()),
        Ok(Err(err)) => Err(err),
        Err(_) => Err("等待悬浮窗宿主启动超时".to_string()),
    }
}

/// 调用 com.zhuomiancidian.overlay.OverlayNative.dispatch(Context, String): boolean
#[cfg(target_os = "android")]
fn call_kotlin_dispatch(
    env: &mut jni::JNIEnv<'_>,
    activity: &jni::objects::JObject<'_>,
    action: &str,
) -> Result<bool, String> {
    use jni::objects::{JValue, JString};

    const CLASS: &str = "com/zhuomiancidian/overlay/OverlayNative";

    let class = env
        .find_class(CLASS)
        .map_err(|e| format!("找不到悬浮窗宿主类（android-native 模块是否已链接？）: {e}"))?;
    let action_str = env
        .new_string(action)
        .map_err(|e| format!("构造指令字符串失败: {e}"))?;

    let called = env.call_static_method(
        class,
        "dispatch",
        "(Landroid/content/Context;Ljava/lang/String;)Z",
        &[
            JValue::Object(activity),
            JValue::Object(&JString::from(action_str)),
        ],
    );

    match called {
        Ok(value) => value
            .z()
            .map_err(|e| format!("读取宿主返回值失败: {e}")),
        Err(err) => {
            // JNI 异常必须清掉，否则后续所有 JNI 调用都会失败
            let _ = env.exception_describe();
            let _ = env.exception_clear();
            Err(format!("调用悬浮窗宿主失败: {err}"))
        }
    }
}

/// 桌面端没有 Android 宿主：只保留控制文件写入（命令本身会先被 ensure_android 拒绝）
#[cfg(not(target_os = "android"))]
fn dispatch_control(app: &AppHandle, command: &str) -> Result<(), String> {
    let dir = overlay_dir(app)?;
    write_control(app, command, next_control_seq(&dir))
}

#[tauri::command]
pub fn request_overlay_permission(app: AppHandle) -> Result<(), String> {
    ensure_android()?;
    dispatch_control(&app, "permission")
}

#[tauri::command]
pub fn start_floating_overlay(app: AppHandle) -> Result<OverlayAck, String> {
    ensure_android()?;
    dispatch_control(&app, "start")?;
    Ok(OverlayAck { started: true })
}

#[tauri::command]
pub fn stop_floating_overlay(app: AppHandle) -> Result<(), String> {
    ensure_android()?;
    dispatch_control(&app, "stop")
}

/// 预取待复习卡：与 db/words.ts 的 listDueWords 等价。
/// 未登录取词库前 N 条；已登录 LEFT JOIN user_word_state 取到期词。
#[tauri::command]
pub async fn prefetch_overlay_batch(
    app: AppHandle,
    limit: Option<usize>,
) -> Result<PrefetchResult, String> {
    ensure_android()?;
    let pool = open_db_pool(&app).await?;
    let device_id = current_device_id(&pool).await?;
    let book = current_book(&pool).await?;
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, 500) as i64;

    let rows: Vec<OverlayCard> = if let Some(user_id) = current_user_id(&app) {
        sqlx::query_as::<_, (String, String, Option<String>, Option<String>, Option<String>)>(
            "SELECT w.id, w.word, w.phonetic, w.definition, w.example
             FROM english_study_words w
             LEFT JOIN english_study_user_word_state s
               ON s.word_id = w.id AND s.user_id = ?
             WHERE w.book_tag = ?
               AND (s.next_review IS NULL OR s.next_review <= ?)
             ORDER BY COALESCE(s.next_review, 0)
             LIMIT ?",
        )
        .bind(user_id)
        .bind(&book)
        .bind(now_ms())
        .bind(limit)
        .fetch_all(&pool)
        .await
        .map_err(|e| format!("查询待复习词失败: {e}"))?
    } else {
        sqlx::query_as::<_, (String, String, Option<String>, Option<String>, Option<String>)>(
            "SELECT id, word, phonetic, definition, example
             FROM english_study_words
             WHERE book_tag = ?
             ORDER BY id
             LIMIT ?",
        )
        .bind(&book)
        .bind(limit)
        .fetch_all(&pool)
        .await
        .map_err(|e| format!("查询本地词库失败: {e}"))?
    }
    .into_iter()
    .map(|(word_id, word, phonetic, definition, example)| OverlayCard {
        word_id,
        word,
        phonetic,
        definition: definition.unwrap_or_default(),
        example,
    })
    .collect();

    let count = rows.len();
    let batch = OverlayBatch {
        batch_id: format!("ov-{}", Uuid::new_v4()),
        device_id,
        cards: rows,
    };
    let bytes = serde_json::to_vec(&batch).map_err(|e| format!("序列化卡片失败: {e}"))?;
    atomic_write(&overlay_dir(&app)?.join("cards.json"), &bytes)?;
    Ok(PrefetchResult { count })
}

/// 把若干行追加到事件文件。必须用 append 而非覆盖：
/// drain 期间 Kotlin 可能已在新文件里追加了评分，覆盖会丢这些行。
fn append_event_lines(path: &Path, lines: &[String]) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("打开悬浮窗事件文件失败: {e}"))?;
    for line in lines {
        file.write_all(line.as_bytes())
            .map_err(|e| format!("写入悬浮窗事件失败: {e}"))?;
        file.write_all(b"\n")
            .map_err(|e| format!("写入悬浮窗事件失败: {e}"))?;
    }
    Ok(())
}

/// 把悬浮窗产生的事件 drain 进本地 SQLite。
/// 只用 event_id 字符串主键去重；不调用 nextEventId，不写 local_seq。
/// 显式 BEGIN/COMMIT：全仓没有 PRAGMA foreign_keys = ON，不能依赖隐式事务。
///
/// 并发安全：先把 review_events.jsonl 原子 rename 成唯一快照再处理。
/// Kotlin 侧用 appendText（每次打开追加），处理期间的新评分会写到新建的
/// review_events.jsonl，与快照物理隔离，避免「读全文→覆盖」窗口期丢事件。
#[tauri::command]
pub async fn drain_overlay_events(app: AppHandle) -> Result<DrainResult, String> {
    ensure_android()?;
    // 先把上一轮没并回去的快照捞回来，再隔离新文件：顺序反了会把旧事件排到新事件之后
    if let Ok(count) = recover_processing_snapshots(&app) {
        if count > 0 {
            eprintln!("[悬浮窗] 已恢复 {count} 条上次未落库的评分事件");
        }
    }
    let dir = overlay_dir(&app)?;
    let path = dir.join("review_events.jsonl");

    // 原子隔离：rename 成功后原路径不存在，Kotlin 后续 append 会新建文件。
    let snapshot = dir.join(format!("review_events.processing-{}", Uuid::new_v4()));
    match fs::rename(&path, &snapshot) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DrainResult {
                drained: 0,
                failed: 0,
            })
        }
        Err(err) => return Err(format!("隔离悬浮窗事件文件失败: {err}")),
    }

    let content = fs::read_to_string(&snapshot).unwrap_or_default();
    let lines: Vec<&str> = content.lines().filter(|line| !line.trim().is_empty()).collect();

    // 把 DB 处理包成内部结果，保证任何错误路径都把快照行回写，绝不丢事件。
    let outcome: Result<(usize, usize, Vec<String>), String> = async {
        if lines.is_empty() {
            return Ok((0, 0, Vec::new()));
        }
        let pool = open_db_pool(&app).await?;
        let mut conn = pool
            .acquire()
            .await
            .map_err(|e| format!("获取数据库连接失败: {e}"))?;
        sqlx::query("BEGIN")
            .execute(&mut *conn)
            .await
            .map_err(|e| format!("开启事务失败: {e}"))?;

        let mut drained = 0usize;
        let mut failed_lines: Vec<String> = Vec::new();
        for line in &lines {
            let event = match serde_json::from_str::<OverlayReviewEvent>(line) {
                Ok(event) if !event.event_id.is_empty() && !event.word_id.is_empty() => event,
                _ => {
                    failed_lines.push((*line).to_string());
                    continue;
                }
            };
            let result = sqlx::query(
                "INSERT INTO english_study_review_events
                   (event_id, user_id, word_id, grade, reviewed_at, device_id, synced)
                 VALUES (?, NULL, ?, ?, ?, ?, 0)
                 ON CONFLICT(event_id) DO NOTHING",
            )
            .bind(event.event_id)
            .bind(event.word_id)
            .bind(i64::from(event.grade))
            .bind(event.reviewed_at)
            .bind(event.device_id)
            .execute(&mut *conn)
            .await;
            match result {
                Ok(_) => drained += 1,
                Err(_) => failed_lines.push((*line).to_string()),
            }
        }

        if let Err(err) = sqlx::query("COMMIT").execute(&mut *conn).await {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            return Err(format!("提交悬浮窗事件事务失败: {err}"));
        }
        Ok((drained, failed_lines.len(), failed_lines))
    }
    .await;

    // 回写失败（磁盘满、文件被占用）时快照要留着：删掉就等于丢评分，
    // 下一次启动由 recover_processing_snapshots 重新并回主文件。
    let (result, lines_to_restore) = match outcome {
        Ok((drained, failed, failed_lines)) => (Ok(DrainResult { drained, failed }), failed_lines),
        Err(err) => {
            let all: Vec<String> = lines.iter().map(|l| (*l).to_string()).collect();
            (Err(err), all)
        }
    };

    // 失败行 append 回主文件（不覆盖：期间可能有 Kotlin 新写的行）
    match append_event_lines(&path, &lines_to_restore) {
        Ok(()) => {
            let _ = fs::remove_file(&snapshot);
        }
        Err(err) => {
            // 快照留在原处，下次 drain 前会被恢复再处理
            let hint = format!("事件已保留在 {} 待重试", snapshot.display());
            return Err(match result {
                Err(db_err) => format!("{db_err}；{hint}"),
                Ok(_) => format!("{err}；{hint}"),
            });
        }
    }
    result
}

/// 把上次没能并回主文件的快照（review_events.processing-*）重新并入主文件。
/// drain 在「DB 处理出错」或「回写失败」时刻意留下快照，这里负责补做；
/// 顺序保持快照内原有行序，避免同一词的评分顺序被调换。
pub fn recover_processing_snapshots(app: &AppHandle) -> Result<usize, String> {
    let dir = overlay_dir(app)?;
    let main_path = dir.join("review_events.jsonl");
    let mut recovered = 0usize;

    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(format!("扫描悬浮窗事件目录失败: {err}")),
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("review_events.processing-") {
            continue;
        }
        let snapshot = entry.path();
        let content = fs::read_to_string(&snapshot).unwrap_or_default();
        let lines: Vec<String> = content
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(str::to_string)
            .collect();
        if append_event_lines(&main_path, &lines).is_ok() {
            let _ = fs::remove_file(&snapshot);
            recovered += lines.len();
        }
    }
    Ok(recovered)
}
