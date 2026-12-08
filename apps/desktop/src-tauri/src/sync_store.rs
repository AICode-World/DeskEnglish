/**
 * 本地同步写入的事务边界。
 *
 * 评分序号分配、事件写入、下行状态覆盖、同步标记和游标更新必须在同一个
 * SQLite 连接与事务中完成。tauri-plugin-sql 的多次 execute 无法保证落在同一
 * 事务上，因此这些强一致操作放在 Rust 命令里。
 */
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use tauri::{AppHandle, Manager};

#[derive(Debug, Serialize)]
pub struct AppendReviewResult {
    pub event_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingUpdate {
    pub key: String,
    pub value: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateUpdate {
    pub word_id: String,
    pub stability: f64,
    pub difficulty: f64,
    pub reps: i64,
    pub lapses: i64,
    pub next_review: i64,
    pub updated_at: i64,
}

async fn open_pool(app: &AppHandle) -> Result<sqlx::SqlitePool, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取应用配置目录失败: {e}"))?;
    std::fs::create_dir_all(&config_dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let opts = SqliteConnectOptions::new()
        .filename(config_dir.join("words.db"))
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(std::time::Duration::from_secs(5));
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
        .map_err(|e| format!("打开本地数据库失败: {e}"))
}

/// 在单个写事务里分配设备序号并插入评分事件，避免快速连点产生重复 ID。
#[tauri::command]
pub async fn append_review_event(
    app: AppHandle,
    user_id: Option<String>,
    word_id: String,
    grade: u8,
    reviewed_at: i64,
) -> Result<AppendReviewResult, String> {
    if !(1..=4).contains(&grade) {
        return Err("评分必须是 1-4".into());
    }
    if word_id.trim().is_empty() {
        return Err("单词标识不能为空".into());
    }

    let pool = open_pool(&app).await?;
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| format!("获取数据库连接失败: {e}"))?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .map_err(|e| format!("开启评分事务失败: {e}"))?;

    let outcome: Result<AppendReviewResult, String> = async {
        let row: Option<(String, i64)> =
            sqlx::query_as("SELECT device_id, local_seq FROM english_study_sync_meta WHERE id = 1")
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| format!("读取同步元数据失败: {e}"))?;
        let (device_id, local_seq) = row.ok_or("同步元数据尚未初始化")?;
        let event_id = format!("{device_id}-{}", local_seq + 1);

        sqlx::query(
            "INSERT INTO english_study_review_events
               (event_id, user_id, word_id, grade, reviewed_at, device_id, synced)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
        )
        .bind(&event_id)
        .bind(user_id.as_deref())
        .bind(&word_id)
        .bind(i64::from(grade))
        .bind(reviewed_at)
        .bind(&device_id)
        .execute(&mut *conn)
        .await
        .map_err(|e| format!("保存评分事件失败: {e}"))?;

        sqlx::query(
            "UPDATE english_study_sync_meta
             SET local_seq = local_seq + 1
             WHERE id = 1",
        )
        .execute(&mut *conn)
        .await
        .map_err(|e| format!("推进本地事件序号失败: {e}"))?;

        Ok(AppendReviewResult { event_id })
    }
    .await;

    match outcome {
        Ok(result) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .map_err(|e| format!("提交评分事务失败: {e}"))?;
            Ok(result)
        }
        Err(err) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(err)
        }
    }
}

/// 原子应用一次同步响应。游标必须最后推进，否则中途失败会永久漏掉下行状态。
#[tauri::command]
pub async fn apply_sync_result(
    app: AppHandle,
    user_id: String,
    event_ids: Vec<String>,
    server_time: i64,
    settings: Vec<SettingUpdate>,
    states: Vec<StateUpdate>,
) -> Result<(), String> {
    if user_id.trim().is_empty() {
        return Err("同步用户标识不能为空".into());
    }

    let pool = open_pool(&app).await?;
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| format!("获取数据库连接失败: {e}"))?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .map_err(|e| format!("开启同步事务失败: {e}"))?;

    let outcome: Result<(), String> = async {
        for change in &settings {
            sqlx::query(
                "INSERT INTO english_study_settings (key, value, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET
                   value = excluded.value,
                   updated_at = excluded.updated_at
                 WHERE english_study_settings.updated_at < excluded.updated_at",
            )
            .bind(&change.key)
            .bind(&change.value)
            .bind(change.updated_at)
            .execute(&mut *conn)
            .await
            .map_err(|e| format!("合并同步设置失败: {e}"))?;

            // 兼容旧版本前端使用过的伴随时间戳键，后续版本不再依赖它。
            let legacy_key = format!("{}.updated_at", change.key);
            sqlx::query(
                "INSERT INTO english_study_settings (key, value, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET
                   value = excluded.value,
                   updated_at = excluded.updated_at
                 WHERE english_study_settings.updated_at < excluded.updated_at",
            )
            .bind(legacy_key)
            .bind(change.updated_at.to_string())
            .bind(change.updated_at)
            .execute(&mut *conn)
            .await
            .map_err(|e| format!("合并同步设置时间戳失败: {e}"))?;
        }

        // SQLite 单语句最多 999 个参数；每批 100 行 * 8 列低于上限。
        for chunk in states.chunks(100) {
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
                "INSERT INTO english_study_user_word_state
                   (user_id, word_id, stability, difficulty, reps, lapses, next_review, updated_at) ",
            );
            query.push_values(chunk, |mut row, state| {
                row.push_bind(&user_id)
                    .push_bind(&state.word_id)
                    .push_bind(state.stability)
                    .push_bind(state.difficulty)
                    .push_bind(state.reps)
                    .push_bind(state.lapses)
                    .push_bind(state.next_review)
                    .push_bind(state.updated_at);
            });
            query.push(
                " ON CONFLICT(user_id, word_id) DO UPDATE SET
                    stability = excluded.stability,
                    difficulty = excluded.difficulty,
                    reps = excluded.reps,
                    lapses = excluded.lapses,
                    next_review = excluded.next_review,
                    updated_at = excluded.updated_at
                  WHERE english_study_user_word_state.updated_at <= excluded.updated_at",
            );
            query
                .build()
                .execute(&mut *conn)
                .await
                .map_err(|e| format!("批量写入同步词状态失败: {e}"))?;
        }

        for event_id in &event_ids {
            sqlx::query(
                "UPDATE english_study_review_events
                 SET synced = 1
                 WHERE event_id = ?1 AND user_id = ?2",
            )
            .bind(event_id)
            .bind(&user_id)
            .execute(&mut *conn)
            .await
            .map_err(|e| format!("标记同步事件失败: {e}"))?;
        }

        sqlx::query("UPDATE english_study_sync_meta SET last_sync_at = ?1 WHERE id = 1")
            .bind(server_time)
            .execute(&mut *conn)
            .await
            .map_err(|e| format!("推进同步游标失败: {e}"))?;
        Ok(())
    }
    .await;

    match outcome {
        Ok(()) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .map_err(|e| format!("提交同步事务失败: {e}"))?;
            Ok(())
        }
        Err(err) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(err)
        }
    }
}
