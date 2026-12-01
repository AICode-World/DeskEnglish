/**
 * 内置词库初始化
 *
 * 背景：tauri-plugin-sql 的 Database.load('sqlite:words.db') 只在 app_config_dir
 * 新建/打开空库，不会自动导入 bundle 里的 resources/*.db。结果就是首次启动
 * 查 english_study_words 报 no such table，UI 显示 0/0「本轮完成」。
 *
 * 策略：启动时检查运行时库有没有词库表，没有就把所有内置词库「合并」进去。
 * 绝不覆盖目标库——用户在 review_events 里的复习记录必须保留。
 *
 * 多词库：scripts/build_wordbanks.py 会产出 cet4_full.db / cet6.db / ielts.db ...
 * 每个文件都是一份独立的 SQLite 词库，这里全部 ATTACH 后 UNION 进同一个表，
 * 用 book_tag 区分来源，前端据此切换词库。
 */
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::collections::BTreeSet;
use tauri::{AppHandle, Manager};

/// 内置词库编译进二进制，避免 dev/prod 下 resource_dir 路径不一致。
/// 新增词库需同步：scripts/build_wordbanks.py 的 WORD_BANKS 声明 → 此处引用。
static SEED_DBS: &[(&str, &[u8])] = &[
    ("primary.db", include_bytes!("../resources/primary.db")),
    ("middle_core.db", include_bytes!("../resources/middle_core.db")),
    ("middle_full.db", include_bytes!("../resources/middle_full.db")),
    ("high.db", include_bytes!("../resources/high.db")),
    ("cet4_high.db", include_bytes!("../resources/cet4_high.db")),
    ("cet4_mid.db", include_bytes!("../resources/cet4_mid.db")),
    ("cet4_full.db", include_bytes!("../resources/cet4_full.db")),
    ("cet6.db", include_bytes!("../resources/cet6.db")),
    ("postgraduate.db", include_bytes!("../resources/postgraduate.db")),
    ("toefl.db", include_bytes!("../resources/toefl.db")),
    ("ielts.db", include_bytes!("../resources/ielts.db")),
    ("gre_abridged.db", include_bytes!("../resources/gre_abridged.db")),
    ("gre_full.db", include_bytes!("../resources/gre_full.db")),
    ("business.db", include_bytes!("../resources/business.db")),
    ("medical.db", include_bytes!("../resources/medical.db")),
    ("legal.db", include_bytes!("../resources/legal.db")),
    ("computer.db", include_bytes!("../resources/computer.db")),
    ("finance.db", include_bytes!("../resources/finance.db")),
];

/// 读取某个 ATTACH 库 english_study_words 实际存在的列，用于跨版本列差异对齐
async fn table_columns(
    pool: &sqlx::SqlitePool,
    schema: &str,
) -> Result<BTreeSet<String>, String> {
    let rows: Vec<(i64, String, String, i64, Option<String>, i64)> = sqlx::query_as(&format!(
        "PRAGMA {schema}.table_info(english_study_words)"
    ))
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
    // 前端 WordRow.phonetic 读的是 phonetic 列，所以这里必须保证 phonetic 有值：
    // 新词库只有 phonetic_uk/phonetic_us，需要回填到 phonetic。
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
        format!(
            "({book_expr}) || '-' || lower(CAST(word AS TEXT))"
        )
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
    std::fs::create_dir_all(&config_dir)
        .map_err(|e| format!("创建应用配置目录失败: {e}"))?;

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

    // 已导入过的词库标签集合：用于增量补齐（发版新增词库时无需用户清库）
    let existing_books: BTreeSet<String> = {
        let rows: Vec<(String,)> = sqlx::query_as(
            "SELECT DISTINCT book_tag FROM english_study_words WHERE book_tag IS NOT NULL",
        )
        .fetch_all(&pool)
        .await
        .map_err(|e| format!("读取已有词库标签失败: {e}"))?;
        rows.into_iter().map(|r| r.0).collect()
    };

    let mut imported_any = false;

    for (file_name, bytes) in SEED_DBS {
        let default_book = file_name.trim_end_matches(".db");
        // 该词库标签已存在则跳过（发版新增词库时只补缺失的，不重复导入）
        if existing_books.contains(default_book) {
            continue;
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

    pool.close().await;
    Ok(())
}