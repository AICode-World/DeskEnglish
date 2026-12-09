/**
 * 内置词库初始化
 *
 * 背景：tauri-plugin-sql 的 Database.load('sqlite:words.db') 只在 app_config_dir
 * 新建/打开空库，不会自动导入 bundle 里的词库文件。结果就是首次启动
 * 查 english_study_words 报 no such table，UI 显示 0/0「本轮完成」。
 *
 * 策略：启动时检查运行时库有没有词库表，没有就把所有内置词库「合并」进去。
 * 绝不覆盖目标库——用户在 review_events 里的复习记录必须保留。
 *
 * 多词库：scripts/build_from_ecdict.py 会产出 cet4_full.db / cet6.db / ielts.db 等
 * 每个文件都是一份独立的 SQLite 词库，这里全部 ATTACH 后合并进同一个表，
 * 用 book_tag 区分来源，前端据此切换词库。
 */
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::collections::BTreeSet;
use tauri::{AppHandle, Manager};

/// 内置词库编译进二进制，避免 dev/prod 下 resource_dir 路径不一致。
/// 新增词库需同步：scripts/build_from_ecdict.py 的声明 → 此处引用 → wordbank_manifest.json。
///
/// 更新策略（重要）：
///   词库存放在 appdata/words.db，与用户复习记录同库，**绝不能删重装**。
///   这里通过 SEED_VERSION 判断是否需要刷新：
///     - 版本号变化 → 重新导入所有词库（先删该词库的旧词，再插入新词），
///       用户复习记录通过 word_id 关联，id 基于单词本身，因此不会错位；
///     - 同时清理已不在清单中的旧词库（如历史版本遗留的 CET4/IELTS 标签）。
static SEED_DBS: &[(&str, &[u8])] = &[
    ("primary.db", include_bytes!("../resources/primary.db")),
    (
        "middle_core.db",
        include_bytes!("../resources/middle_core.db"),
    ),
    (
        "middle_full.db",
        include_bytes!("../resources/middle_full.db"),
    ),
    ("high.db", include_bytes!("../resources/high.db")),
    ("cet4_high.db", include_bytes!("../resources/cet4_high.db")),
    ("cet4_mid.db", include_bytes!("../resources/cet4_mid.db")),
    ("cet4_full.db", include_bytes!("../resources/cet4_full.db")),
    ("cet6.db", include_bytes!("../resources/cet6.db")),
    (
        "postgraduate.db",
        include_bytes!("../resources/postgraduate.db"),
    ),
    ("toefl.db", include_bytes!("../resources/toefl.db")),
    ("ielts.db", include_bytes!("../resources/ielts.db")),
    (
        "gre_abridged.db",
        include_bytes!("../resources/gre_abridged.db"),
    ),
    ("gre_full.db", include_bytes!("../resources/gre_full.db")),
];

/// 词库内容版本。
/// 只要词库数据有改动（增删词、修释义、换数据源）就必须 +1，
/// 否则老用户不会收到更新（因为按 book_tag 判断会跳过）。
/// 与 scripts/wordbank_manifest.json 的 content_version 保持一致。
const SEED_VERSION: i64 = 3;

/// 专业词典数据（搜词功能用，键为表名）
/// 这类文件不是「背单词词库」，而是「中文名/英文名/释义」对照表，
/// 合并进主库的 dictionary 表供全局搜索使用，不参与复习调度。
static SEED_DICTIONARIES: &[(&str, &[u8])] =
    &[("dictionary", include_bytes!("../resources/dictionary.db"))];

/// 读取某个 ATTACH 库 english_study_words 实际存在的列，用于跨版本列差异对齐
async fn table_columns(pool: &sqlx::SqlitePool, schema: &str) -> Result<BTreeSet<String>, String> {
    let rows: Vec<(i64, String, String, i64, Option<String>, i64)> =
        sqlx::query_as(&format!("PRAGMA {schema}.table_info(english_study_words)"))
            .fetch_all(pool)
            .await
            .map_err(|e| format!("读取词库列信息失败: {e}"))?;
    Ok(rows.into_iter().map(|r| r.1).collect())
}

/// 把单个 ATTACH 库的 english_study_words 合并进主库
/// - 有 phonetic_uk/phonetic_us 但无 phonetic 时，取英式音标回填
/// - 缺 example / book_tag 时补 NULL / 默认标签
async fn merge_seed_schema(
    pool: &sqlx::SqlitePool,
    schema: &str,
    default_book: &str,
) -> Result<u64, String> {
    let cols = table_columns(pool, schema).await?;
    if cols.is_empty() {
        // 该文件没有标准词库表，跳过（例如空占位库）
        return Ok(0);
    }

    let has = |c: &str| cols.contains(c);

    // 逐列构造 SELECT 表达式，缺列用常量兜底。
    // 前端 WordRow.phonetic 读的是 phonetic 列，缺列会让卡片读音整列空白：
    // 新词库只有 phonetic_uk/phonetic_us，这里尽量回填到 phonetic；
    // 三列都没有时写入空串（前端按「无音标」隐藏该行，不动类型）。
    let phonetic_expr = match (has("phonetic"), has("phonetic_uk")) {
        (true, true) => "COALESCE(NULLIF(phonetic, ''), phonetic_uk, '')".to_string(),
        (true, false) => "COALESCE(phonetic, '')".to_string(),
        (false, true) => "COALESCE(phonetic_uk, '')".to_string(),
        (false, false) => "''".to_string(),
    };
    // 音标分列：只有在源表确实有该列时才能引用它，否则退回 phonetic 表达式。
    // 注意不能无条件写 COALESCE(phonetic_uk,'', phonetic) —— 新词库没有 phonetic 列，
    // SQLite 会在 prepare 阶段就报 "no such column: phonetic"。
    let phonetic_uk_expr = if has("phonetic_uk") {
        if has("phonetic") {
            "COALESCE(NULLIF(phonetic_uk, ''), phonetic, '')".to_string()
        } else {
            "COALESCE(phonetic_uk, '')".to_string()
        }
    } else {
        phonetic_expr.clone()
    };
    let phonetic_us_expr = if has("phonetic_us") {
        if has("phonetic") {
            "COALESCE(NULLIF(phonetic_us, ''), phonetic, '')".to_string()
        } else {
            "COALESCE(phonetic_us, '')".to_string()
        }
    } else {
        phonetic_expr.clone()
    };
    let definition_expr = if has("definition") {
        "COALESCE(definition, '')".to_string()
    } else {
        "''".to_string()
    };
    let example_expr = if has("example") {
        "COALESCE(example, '')".to_string()
    } else {
        "''".to_string()
    };
    let book_expr = if has("book_tag") {
        format!("COALESCE(NULLIF(book_tag, ''), '{default_book}')")
    } else {
        format!("'{default_book}'")
    };

    // id 兜底：没有 id 列时用 book_tag + 单词生成稳定 id
    let id_expr = if has("id") {
        "CAST(id AS TEXT)".to_string()
    } else {
        format!("({book_expr}) || '-' || lower(CAST(word AS TEXT))")
    };

    let word_expr = if has("word") {
        "CAST(word AS TEXT)".to_string()
    } else {
        "''".to_string()
    };

    let sql = format!(
        "INSERT OR IGNORE INTO english_study_words
           (id, word, phonetic, phonetic_uk, phonetic_us, definition, example, book_tag)
         SELECT {id_expr}, {word_expr}, {phonetic_expr}, {phonetic_uk_expr}, {phonetic_us_expr}, {definition_expr}, {example_expr}, {book_expr}
         FROM {schema}.english_study_words
         WHERE word IS NOT NULL AND TRIM(CAST(word AS TEXT)) <> ''"
    );

    let res = sqlx::query(&sql)
        .execute(pool)
        .await
        .map_err(|e| format!("导入词库 {schema} 失败: {e}"))?;
    Ok(res.rows_affected())
}

pub async fn ensure_wordbook(app: &AppHandle) -> Result<(), String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取应用配置目录失败: {e}"))?;
    std::fs::create_dir_all(&config_dir).map_err(|e| format!("创建应用配置目录失败: {e}"))?;

    let db_path = config_dir.join("words.db");

    let opts = SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
        .map_err(|e| format!("打开本地数据库失败: {e}"))?;

    // 主库建表（与 words.db 的 DDL 保持一致，含扩展列）
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS english_study_words (
           id          TEXT PRIMARY KEY,
           word        TEXT NOT NULL,
           phonetic    TEXT,
           phonetic_uk TEXT,
           phonetic_us TEXT,
           definition  TEXT,
           example     TEXT,
           book_tag    TEXT,
           freq_rank   INTEGER,
           created_at  TEXT DEFAULT CURRENT_TIMESTAMP
         )",
    )
    .execute(&pool)
    .await
    .map_err(|e| format!("创建词库表失败: {e}"))?;

    // 旧版库缺列时补齐，避免后续 INSERT 报错
    for (col, ty) in [
        ("phonetic_uk", "TEXT"),
        ("phonetic_us", "TEXT"),
        ("freq_rank", "INTEGER"),
    ] {
        let exists: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pragma_table_info('english_study_words') WHERE name = ?",
        )
        .bind(col)
        .fetch_one(&pool)
        .await
        .map_err(|e| format!("检查列 {col} 失败: {e}"))?;
        if exists == 0 {
            sqlx::query(&format!(
                "ALTER TABLE english_study_words ADD COLUMN {col} {ty}"
            ))
            .execute(&pool)
            .await
            .map_err(|e| format!("补列 {col} 失败: {e}"))?;
        }
    }

    // ── 决定是否需要刷新词库 ──────────────────────────
    // meta 表记录上次导入的词库内容版本。
    //   - 首次安装：表为空 → 全量导入
    //   - 版本变化：数据有更新 → 全量刷新（保留复习记录）
    //   - 版本相同：只补缺失的词库（应对极少数导入失败的情况）
    let _ = sqlx::query("CREATE TABLE IF NOT EXISTS seed_meta (key TEXT PRIMARY KEY, value TEXT)")
        .execute(&pool)
        .await;

    let stored_version: i64 =
        sqlx::query_scalar::<_, String>("SELECT value FROM seed_meta WHERE key = 'seed_version'")
            .fetch_optional(&pool)
            .await
            .ok()
            .flatten()
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);

    let need_full_refresh = stored_version != SEED_VERSION;

    // 已导入过的词库标签集合
    let existing_books: BTreeSet<String> = {
        let rows: Vec<(String,)> = sqlx::query_as(
            "SELECT DISTINCT book_tag FROM english_study_words WHERE book_tag IS NOT NULL",
        )
        .fetch_all(&pool)
        .await
        .map_err(|e| format!("读取已有词库标签失败: {e}"))?;
        rows.into_iter().map(|r| r.0).collect()
    };

    // 清理旧版本遗留的词库：
    // 历史版本用过 CET4/CET6/IELTS（大写、来自早期 words.db）以及
    // business/medical/legal/computer/finance（已改为专业词典，不再作为词库）。
    // 这些标签若不清掉，会一直显示在词库列表里且无法学习。
    let expected_books: BTreeSet<String> = SEED_DBS
        .iter()
        .map(|(f, _)| f.trim_end_matches(".db").to_string())
        .collect();

    let stale_books: Vec<String> = existing_books
        .iter()
        .filter(|b| !expected_books.contains(*b))
        .cloned()
        .collect();

    if !stale_books.is_empty() {
        for book in &stale_books {
            // 先删该词库的复习状态，避免留下孤立记录
            let _ = sqlx::query(
                "DELETE FROM english_study_user_word_state
                 WHERE word_id IN (SELECT id FROM english_study_words WHERE book_tag = ?)",
            )
            .bind(book)
            .execute(&pool)
            .await;
            let _ = sqlx::query(
                "DELETE FROM english_study_review_events WHERE word_id IN
                 (SELECT id FROM english_study_words WHERE book_tag = ?)",
            )
            .bind(book)
            .execute(&pool)
            .await;
            let _ = sqlx::query("DELETE FROM english_study_words WHERE book_tag = ?")
                .bind(book)
                .execute(&pool)
                .await;
        }
    }

    let mut imported_any = false;

    for (file_name, bytes) in SEED_DBS {
        let default_book = file_name.trim_end_matches(".db");

        // 版本一致且该词库已存在 → 跳过（无需重复导入）
        if !need_full_refresh && existing_books.contains(default_book) {
            continue;
        }

        // 全量刷新时，先删除该词库旧词再重新导入。
        // 用户的复习记录通过 word_id 关联，只有 id 形如「词库标签-小写单词」时
        // 才能保证「单词仍在库里 → 复习进度仍在」。内置词库与自定义导入词表都按这个
        // 规则生成 id，所以删旧词再导入不会让单词的 id 发生变化。
        if need_full_refresh && existing_books.contains(default_book) {
            let _ = sqlx::query("DELETE FROM english_study_words WHERE book_tag = ?")
                .bind(default_book)
                .execute(&pool)
                .await;
        }

        let seed_path = config_dir.join(format!(".seed_{file_name}"));
        if std::fs::write(&seed_path, bytes).is_err() {
            continue;
        }
        let seed = seed_path.to_string_lossy().replace('\'', "''");
        let schema = format!("seed_{}", default_book.replace(['-', '.'], "_"));

        if sqlx::query(&format!("ATTACH DATABASE '{seed}' AS {schema}"))
            .execute(&pool)
            .await
            .is_err()
        {
            let _ = std::fs::remove_file(&seed_path);
            continue;
        }

        let merged = merge_seed_schema(&pool, &schema, default_book).await;
        if matches!(merged, Ok(n) if n > 0) {
            imported_any = true;
        }

        // 每个词库合并后立即 DETACH。
        // 注意：写事务未结束时 DETACH 会报 "database is locked"
        // （已用 scripts/test_detach_semantics.py 验证 A/B 两种情形），
        // 因此这里显式结束事务再卸载；连接使用自动提交模式，
        // 若没有活动事务则 COMMIT 会失败，忽略即可。
        if sqlx::query("COMMIT").execute(&pool).await.is_err() {
            // 自动提交模式下无事务，属正常情况
        }
        if sqlx::query(&format!("DETACH DATABASE {schema}"))
            .execute(&pool)
            .await
            .is_err()
        {
            // DETACH 失败不影响已合并的数据；连接关闭时会自动释放
        }

        let _ = std::fs::remove_file(&seed_path);
    }

    if imported_any {
        let _ = sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_study_words_book ON english_study_words(book_tag)",
        )
        .execute(&pool)
        .await;
    }
    let _ = sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_study_words_lower ON english_study_words(lower(word))",
    )
    .execute(&pool)
    .await;

    // 记录本次导入的词库内容版本，下次启动据此判断是否需要刷新
    let _ = sqlx::query("INSERT OR REPLACE INTO seed_meta (key, value) VALUES ('seed_version', ?)")
        .bind(SEED_VERSION.to_string())
        .execute(&pool)
        .await;

    // ── 专业词典：搜词功能 ─────────────────────────────
    // 与背单词词库分开：dictionary 表只用于搜索，不进复习调度。
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS dictionary (
           id          INTEGER PRIMARY KEY,
           term        TEXT NOT NULL,
           term_lower  TEXT NOT NULL,
           zh          TEXT,
           en          TEXT,
           field       TEXT,
           source      TEXT,
           definition  TEXT
         )",
    )
    .execute(&pool)
    .await
    .map_err(|e| format!("创建词典表失败: {e}"))?;
    let _ = sqlx::query("CREATE INDEX IF NOT EXISTS idx_dict_term ON dictionary(term_lower)")
        .execute(&pool)
        .await;
    let _ = sqlx::query("CREATE INDEX IF NOT EXISTS idx_dict_field ON dictionary(field)")
        .execute(&pool)
        .await;

    // 词典与词库同步刷新：
    //   - 首次安装（count=0）或词库版本变化时重新导入
    //   - 词典不参与复习调度，直接清空重建最省事
    let dict_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM dictionary")
        .fetch_one(&pool)
        .await
        .unwrap_or(0);

    if dict_count == 0 || need_full_refresh {
        // 版本变化但数据没变时重建也只是多花一次写入，代价可接受
        if dict_count > 0 {
            let _ = sqlx::query("DELETE FROM dictionary").execute(&pool).await;
        }
        for (table, bytes) in SEED_DICTIONARIES {
            let seed_path = config_dir.join(format!(".seed_{table}.db"));
            if std::fs::write(&seed_path, bytes).is_err() {
                continue;
            }
            let seed = seed_path.to_string_lossy().replace('\'', "''");
            let schema = format!("seed_{table}");

            if sqlx::query(&format!("ATTACH DATABASE '{seed}' AS {schema}"))
                .execute(&pool)
                .await
                .is_err()
            {
                let _ = std::fs::remove_file(&seed_path);
                continue;
            }

            // 源文件表结构固定，直接整表拷贝；列名以源库为准做兜底
            let sql = format!(
                "INSERT OR IGNORE INTO dictionary (term, term_lower, zh, en, field, source, definition)
                 SELECT
                   CAST(term AS TEXT),
                   lower(CAST(COALESCE(NULLIF(term_lower, ''), term) AS TEXT)),
                   COALESCE(zh, ''),
                   COALESCE(en, ''),
                   COALESCE(NULLIF(field, ''), '{table}'),
                   COALESCE(source, ''),
                   COALESCE(definition, '')
                 FROM {schema}.dictionary
                 WHERE term IS NOT NULL AND TRIM(CAST(term AS TEXT)) <> ''"
            );
            let _ = sqlx::query(&sql).execute(&pool).await;

            if sqlx::query("COMMIT").execute(&pool).await.is_err() {
                // 自动提交模式，无活动事务
            }
            let _ = sqlx::query(&format!("DETACH DATABASE {schema}"))
                .execute(&pool)
                .await;
            let _ = std::fs::remove_file(&seed_path);
        }
    }

    pool.close().await;
    Ok(())
}
