/**
 * 自定义词表导入：解析 / 预览 / 事务落库
 *
 * 设计取舍：
 * 1. 解析逻辑（decode_text / parse_delimited / parse_excel / build_rows）与 Tauri 命令分离，
 *    是纯函数，不碰 AppHandle，便于单元测试；命令只负责读库标记与落库。
 * 2. 去重键是 (book_tag, lower(word))，不是 UNIQUE(word)：
 *    运行时主表 english_study_words 没有 UNIQUE(word)，同一个词跨词库是多行、各自独立
 *    （id = book_tag || '-' || lower(word)，见 db_seed.rs）。因此导入只查本词库下的 id，
 *    既不会误判「别的词库已有此词」为冲突，也不会覆盖别词库的进度。
 * 3. 落库必须显式 BEGIN/COMMIT/ROLLBACK：全仓没有 PRAGMA foreign_keys = ON，
 *    sqlx 也不会替我们开启事务；靠单条语句的隐式事务会出现「导了一半」的脏数据。
 * 4. 绝不碰 local_seq / nextEventId / review_events / user_word_state：
 *    这些属于主 App 的事件序列与复习进度，导入只是词表内容维护。update 策略只改
 *    definition/phonetic/example，不写 id、book_tag，更不会重置用户进度。
 * 5. 前端用 <input type="file"> + FileReader 传 Vec<u8>，不依赖 Tauri dialog 插件。
 *
 * 【待真机验证】Excel 工作表数据不从 A1 开始时行号以 range.rows() 的序号为准（见 push_excel_rows）。
 */
use calamine::{open_workbook_from_rs, Data, Range, Reader, Xls, Xlsx};
use csv::StringRecord;
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use tauri::{AppHandle, Manager};

// ── 前端契约（字段一字不改，TS 侧按此反序列化） ──────────────────────────
#[derive(Serialize, Deserialize, Clone)]
pub struct ImportRow {
    pub line_no: usize,
    pub word: String,
    pub definition: String,
    pub phonetic: Option<String>,
    pub example: Option<String>,
    /// 「已在 XX 词库」标记，列出全部已存在词库名（纯读，不写库）
    #[serde(default)]
    pub existing_books: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct ImportPreview {
    pub encoding: String,
    pub delimiter: String,
    pub total: usize,
    pub valid: usize,
    pub errors: Vec<ImportError>,
    pub rows: Vec<ImportRow>,
}

#[derive(Serialize, Clone)]
pub struct ImportError {
    pub line_no: usize,
    pub reason: String,
}

#[derive(Serialize)]
pub struct ImportResult {
    pub imported: usize,
    pub updated: usize,
    pub skipped: usize,
    pub failed: Vec<ImportError>,
    pub book_tag: String,
}

/// 解析阶段的中间行：existing_books 在预览时由数据库查询结果回填。
struct RawRow {
    line_no: usize,
    word: String,
    definition: String,
    phonetic: Option<String>,
    example: Option<String>,
    error: Option<String>,
}

// ── 纯解析函数 ────────────────────────────────────────────────────────────

/// 编码检测：UTF-8 / UTF-16 BOM 去头；否则先试 UTF-8，失败再按 GBK 解码。
/// encoding_rs 对无法解码的字节会用 U+FFFD 替换，had_errors 仅用于回显提示。
fn decode_text(content: &[u8]) -> (String, String) {
    if content.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let text = String::from_utf8_lossy(&content[3..]).into_owned();
        return (text, "UTF-8 BOM".to_string());
    }
    // Windows 记事本「Unicode」与 Excel 导出的文本常是 UTF-16 + BOM；
    // 不单独处理会掉进 GBK 分支，整篇变成 U+FFFD 乱码。
    if content.starts_with(&[0xFF, 0xFE]) || content.starts_with(&[0xFE, 0xFF]) {
        let little_endian = content[0] == 0xFF;
        let units: Vec<u16> = content[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| {
                if little_endian {
                    u16::from_le_bytes(*pair)
                } else {
                    u16::from_be_bytes(*pair)
                }
            })
            .collect();
        let name = if little_endian {
            "UTF-16 LE BOM"
        } else {
            "UTF-16 BE BOM"
        };
        return (String::from_utf16_lossy(&units), name.to_string());
    }
    match std::str::from_utf8(content) {
        Ok(text) => (text.to_string(), "UTF-8".to_string()),
        Err(_) => {
            let (cow, _, had_errors) = encoding_rs::GBK.decode(content);
            let name = if had_errors {
                "GBK (部分字节无法解码)"
            } else {
                "GBK"
            };
            (cow.into_owned(), name.to_string())
        }
    }
}

/// 首行统计逗号 / 制表符 / 分号出现次数，取最多者；都没有则按「每行一词」。
/// 平局时按逗号 > 制表符 > 分号的顺序优先（CSV 最常见）。
fn detect_delimiter(first_line: &str) -> Option<char> {
    let mut best: Option<(char, usize)> = None;
    for candidate in [',', '\t', ';'] {
        let count = first_line.chars().filter(|c| *c == candidate).count();
        if count > 0 && best.is_none_or(|(_, n)| count > n) {
            best = Some((candidate, count));
        }
    }
    best.map(|(c, _)| c)
}

fn validate_word(word: &str) -> Option<String> {
    let trimmed = word.trim();
    if trimmed.is_empty() {
        return Some("单词为空".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Some("单词包含控制字符".to_string());
    }
    None
}

fn clean_cell(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 文本解析：字段映射 第一列=word，第二列=definition，第三列=phonetic，第四列=example。
/// 空行跳过（不计入 total）；没有分隔符时整行=word，definition 留空。
fn parse_delimited(text: &str, delimiter: Option<char>) -> Vec<RawRow> {
    let mut rows = Vec::new();
    match delimiter {
        Some(delim) => {
            let mut reader = csv::ReaderBuilder::new()
                .has_headers(false)
                .delimiter(delim as u8)
                .flexible(true)
                .from_reader(text.as_bytes());
            for (index, record) in reader.records().enumerate() {
                let record: StringRecord = match record {
                    Ok(r) => r,
                    Err(err) => {
                        rows.push(RawRow {
                            line_no: index + 1,
                            word: String::new(),
                            definition: String::new(),
                            phonetic: None,
                            example: None,
                            error: Some(format!("CSV 解析失败: {err}")),
                        });
                        continue;
                    }
                };
                let values: Vec<&str> = record.iter().collect();
                if values.iter().all(|v| v.trim().is_empty()) {
                    continue;
                }
                let word = values
                    .first()
                    .map(|v| v.trim().to_string())
                    .unwrap_or_default();
                let error = validate_word(&word);
                rows.push(RawRow {
                    line_no: index + 1,
                    word,
                    definition: clean_cell(values.get(1).copied().unwrap_or(""))
                        .unwrap_or_default(),
                    phonetic: clean_cell(values.get(2).copied().unwrap_or("")),
                    example: clean_cell(values.get(3).copied().unwrap_or("")),
                    error,
                });
            }
        }
        None => {
            for (index, line) in text.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                let word = line.trim().to_string();
                let error = validate_word(&word);
                rows.push(RawRow {
                    line_no: index + 1,
                    word,
                    definition: String::new(),
                    phonetic: None,
                    example: None,
                    error,
                });
            }
        }
    }
    rows
}

fn cell_to_string(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Float(f) if f.fract() == 0.0 => format!("{}", *f as i64),
        Data::Int(i) => i.to_string(),
        _ => cell.to_string(),
    }
}

fn push_excel_rows(range: &Range<Data>, out: &mut Vec<RawRow>) {
    for (row_index, row) in range.rows().enumerate() {
        // 【待真机验证】range.start() 非 (0,0) 时，这里用相对序号而非绝对 Excel 行号。
        let line_no = row_index + 1;
        let cells: Vec<String> = row.iter().map(cell_to_string).collect();
        if cells.iter().all(|s| s.trim().is_empty()) {
            continue;
        }
        let word = cells
            .first()
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let error = validate_word(&word);
        out.push(RawRow {
            line_no,
            word,
            definition: clean_cell(cells.get(1).map(String::as_str).unwrap_or(""))
                .unwrap_or_default(),
            phonetic: clean_cell(cells.get(2).map(String::as_str).unwrap_or("")),
            example: clean_cell(cells.get(3).map(String::as_str).unwrap_or("")),
            error,
        });
    }
}

/// Excel：只取第一张表；.xls / .xlsx 都走 calamine 的内存 Reader（前端传的是字节）。
fn parse_excel(content: &[u8], filename: &str) -> Result<Vec<RawRow>, String> {
    let mut rows = Vec::new();
    if filename.to_ascii_lowercase().ends_with(".xls") {
        let mut workbook: Xls<Cursor<&[u8]>> = open_workbook_from_rs(Cursor::new(content))
            .map_err(|e| format!("打开 XLS 失败: {e}"))?;
        let range = workbook
            .worksheet_range_at(0)
            .ok_or_else(|| "Excel 文件没有工作表".to_string())?
            .map_err(|e| format!("读取第一张工作表失败: {e}"))?;
        push_excel_rows(&range, &mut rows);
    } else {
        let mut workbook: Xlsx<Cursor<&[u8]>> = open_workbook_from_rs(Cursor::new(content))
            .map_err(|e| format!("打开 XLSX 失败: {e}"))?;
        let range = workbook
            .worksheet_range_at(0)
            .ok_or_else(|| "Excel 文件没有工作表".to_string())?
            .map_err(|e| format!("读取第一张工作表失败: {e}"))?;
        push_excel_rows(&range, &mut rows);
    }
    Ok(rows)
}

fn build_rows(raw: Vec<RawRow>) -> (Vec<ImportRow>, Vec<ImportError>, usize) {
    let total = raw.len();
    let mut rows = Vec::with_capacity(total);
    let mut errors = Vec::new();
    let mut valid = 0usize;
    for item in raw {
        if let Some(reason) = &item.error {
            errors.push(ImportError {
                line_no: item.line_no,
                reason: reason.clone(),
            });
        } else {
            valid += 1;
        }
        rows.push(ImportRow {
            line_no: item.line_no,
            word: item.word,
            definition: item.definition,
            phonetic: item.phonetic,
            example: item.example,
            existing_books: Vec::new(),
            error: item.error,
        });
    }
    (rows, errors, valid)
}

// ── 数据库辅助 ────────────────────────────────────────────────────────────

/// 与 db_seed.rs / android_overlay_bridge.rs 完全一致：配置目录下的 words.db。
/// max_connections(1) 复用同一个池；事务期间只 acquire 一条连接。
async fn open_import_db_pool(app: &AppHandle) -> Result<sqlx::SqlitePool, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取应用配置目录失败: {e}"))?;
    std::fs::create_dir_all(&config_dir).map_err(|e| format!("创建应用配置目录失败: {e}"))?;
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

/// 词库名安全清洗：只保留字母/数字/中文（Unicode alphanumeric）、下划线和连字符，
/// 去掉路径分隔符、引号、空白、控制字符等。SQL 全部参数化，这里主要是防止 tag 形态混乱。
fn sanitize_book_tag(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let cleaned = if cleaned.is_empty() {
        "imported"
    } else {
        cleaned.as_str()
    };
    format!("custom_{cleaned}")
}

/// new_book 策略：整批换一个新 tag，避免同一个词在批次内被分配到不同新词库。
/// 候选 tag 从 custom_<name>_2 开始，选第一个「批次内所有词的目标 id 都不存在」的。
async fn find_free_book_tag(
    conn: &mut sqlx::SqliteConnection,
    base: &str,
    rows: &[ImportRow],
) -> Result<String, String> {
    let words: Vec<&str> = rows
        .iter()
        .filter(|r| r.error.is_none())
        .map(|r| r.word.trim())
        .collect();
    for suffix in 2..10_000 {
        let candidate = format!("{base}_{suffix}");
        let mut taken = false;
        for word in &words {
            let count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM english_study_words WHERE id = ?1 || '-' || lower(?2)",
            )
            .bind(&candidate)
            .bind(*word)
            .fetch_one(&mut *conn)
            .await
            .map_err(|e| format!("检查新词库标签失败: {e}"))?;
            if count > 0 {
                taken = true;
                break;
            }
        }
        if !taken {
            return Ok(candidate);
        }
    }
    Err("找不到可用的新词库标签".to_string())
}

// ── Tauri 命令 ────────────────────────────────────────────────────────────

/// 预览：只解析 + 只读查库，绝不写任何表。
#[tauri::command]
pub async fn preview_wordbook_import(
    app: AppHandle,
    filename: String,
    content: Vec<u8>,
) -> Result<ImportPreview, String> {
    let lower_name = filename.to_ascii_lowercase();
    let (raw, encoding, delimiter) =
        if lower_name.ends_with(".xlsx") || lower_name.ends_with(".xls") {
            let rows = parse_excel(&content, &filename)?;
            (rows, "Excel (binary)".to_string(), "n/a".to_string())
        } else {
            let (text, encoding) = decode_text(&content);
            let delimiter = detect_delimiter(text.lines().next().unwrap_or(""));
            let label = delimiter
                .map(|c| match c {
                    '\t' => "TAB".to_string(),
                    _ => c.to_string(),
                })
                .unwrap_or_else(|| "line".to_string());
            let rows = parse_delimited(&text, delimiter);
            (rows, encoding, label)
        };

    let (mut rows, errors, valid) = build_rows(raw);

    // 跨库标记：一次 GROUP BY 查询等效于对每个 valid 行执行 GROUP_CONCAT 子查询，
    // 只是把 N 次往返压成 1 次。词库未初始化（表不存在）时静默跳过，预览不受影响。
    let targets: HashSet<String> = rows
        .iter()
        .filter(|r| r.error.is_none())
        .map(|r| r.word.to_ascii_lowercase())
        .collect();
    if !targets.is_empty() {
        if let Ok(pool) = open_import_db_pool(&app).await {
            let found: Vec<(String, Option<String>)> = sqlx::query_as(
                "SELECT lower(word) AS w, GROUP_CONCAT(book_tag) AS books
                 FROM english_study_words
                 GROUP BY lower(word)",
            )
            .fetch_all(&pool)
            .await
            .unwrap_or_default();
            let books_by_word: HashMap<String, Vec<String>> = found
                .into_iter()
                .filter(|(w, _)| targets.contains(w))
                .map(|(w, books)| {
                    let list = books
                        .unwrap_or_default()
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    (w, list)
                })
                .collect();
            for row in rows.iter_mut() {
                if let Some(books) = books_by_word.get(&row.word.to_ascii_lowercase()) {
                    row.existing_books = books.clone();
                }
            }
        }
    }

    Ok(ImportPreview {
        encoding,
        delimiter,
        total: rows.len(),
        valid,
        errors,
        rows,
    })
}

/// 提交：显式事务落库。error 行按 skip_errors 决定跳过还是整批回滚（前置检查）。
#[tauri::command]
pub async fn commit_wordbook_import(
    app: AppHandle,
    book_name: String,
    rows: Vec<ImportRow>,
    conflict_strategy: String,
    skip_errors: bool,
) -> Result<ImportResult, String> {
    let base_tag = sanitize_book_tag(&book_name);
    let strategy = conflict_strategy.trim().to_ascii_lowercase();
    if !matches!(strategy.as_str(), "ignore" | "update" | "new_book") {
        return Err(format!(
            "未知冲突策略: {conflict_strategy}（应为 ignore/update/new_book）"
        ));
    }

    // 不跳过错误行时，任何一条解析失败都整批拒绝。必须在开事务前返回 Err：
    // 否则会「回滚后仍返回 Ok」，前端误显示「导入完成 0 条」，用户以为写进去了。
    if !skip_errors {
        if let Some(bad) = rows.iter().find(|r| r.error.is_some()) {
            return Err(format!(
                "第 {} 行存在错误（{}），未写入任何数据；可勾选「跳过错误行」后重试",
                bad.line_no,
                bad.error.clone().unwrap_or_default()
            ));
        }
    }

    let pool = open_import_db_pool(&app).await?;
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| format!("获取数据库连接失败: {e}"))?;

    // 所有 SQL 错误都走这里的 ROLLBACK 分支；绝不留半批数据。
    let outcome: Result<ImportResult, String> = async {
        sqlx::query("BEGIN")
            .execute(&mut *conn)
            .await
            .map_err(|e| format!("开启事务失败: {e}"))?;

        let mut result = ImportResult {
            imported: 0,
            updated: 0,
            skipped: 0,
            failed: Vec::new(),
            book_tag: base_tag.clone(),
        };

        let effective_tag = if strategy == "new_book" {
            find_free_book_tag(&mut conn, &base_tag, &rows).await?
        } else {
            base_tag.clone()
        };
        result.book_tag = effective_tag.clone();

        for row in &rows {
            if let Some(reason) = &row.error {
                // skip_errors=true 的 error 行只记入 failed，不参与任何写操作。
                result.failed.push(ImportError {
                    line_no: row.line_no,
                    reason: reason.clone(),
                });
                continue;
            }

            let word = row.word.trim();
            // 去重键严格按 (book_tag, lower(word)) 生成 id，与 db_seed.rs 的内置词库一致。
            let existing: Option<String> = sqlx::query_scalar(
                "SELECT id FROM english_study_words WHERE id = ?1 || '-' || lower(?2)",
            )
            .bind(&effective_tag)
            .bind(word)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| format!("查询词表项失败: {e}"))?;

            match (existing, strategy.as_str()) {
                (None, _) => {
                    sqlx::query(
                        "INSERT INTO english_study_words
                           (id, word, phonetic, definition, example, book_tag)
                         VALUES (?1 || '-' || lower(?2), ?2, ?3, ?4, ?5, ?1)",
                    )
                    .bind(&effective_tag)
                    .bind(word)
                    .bind(row.phonetic.as_deref())
                    .bind(&row.definition)
                    .bind(row.example.as_deref())
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| format!("写入词表项失败（第 {} 行）: {e}", row.line_no))?;
                    result.imported += 1;
                }
                (Some(_), "ignore") => {
                    result.skipped += 1;
                }
                (Some(_), "update") => {
                    // 只更新释义/音标/例句；id、book_tag 与所有复习进度表原样保留。
                    sqlx::query(
                        "UPDATE english_study_words
                            SET definition = ?, phonetic = ?, example = ?
                          WHERE id = ? || '-' || lower(?)",
                    )
                    .bind(&row.definition)
                    .bind(row.phonetic.as_deref())
                    .bind(row.example.as_deref())
                    .bind(&effective_tag)
                    .bind(word)
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| format!("更新词表项失败（第 {} 行）: {e}", row.line_no))?;
                    result.updated += 1;
                }
                (Some(_), "new_book") => {
                    // find_free_book_tag 已保证新 tag 在库里没有本批任何词；
                    // 能查到 existing 只可能是同一批次内出现了重复单词（含大小写差异）。
                    // 再 INSERT 同一 id 会触发主键冲突并让整批回滚，这里只保留首条。
                    result.skipped += 1;
                }
                (Some(_), _) => unreachable!("strategy 已在入口校验"),
            }
        }

        sqlx::query("COMMIT")
            .execute(&mut *conn)
            .await
            .map_err(|e| format!("提交事务失败: {e}"))?;
        Ok(result)
    }
    .await;

    match outcome {
        Ok(result) => Ok(result),
        Err(err) => {
            // BEGIN 之后任何失败都显式回滚；COMMIT 失败时也尝试兜底回滚。
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_bom_variants() {
        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice("apple,苹果".as_bytes());
        let (text, enc) = decode_text(&utf8_bom);
        assert_eq!(text, "apple,苹果");
        assert_eq!(enc, "UTF-8 BOM");

        let mut le = vec![0xFF, 0xFE];
        for unit in "apple,苹果".encode_utf16() {
            le.extend_from_slice(&unit.to_le_bytes());
        }
        let (text, enc) = decode_text(&le);
        assert_eq!(text, "apple,苹果");
        assert_eq!(enc, "UTF-16 LE BOM");

        let mut be = vec![0xFE, 0xFF];
        for unit in "apple,苹果".encode_utf16() {
            be.extend_from_slice(&unit.to_be_bytes());
        }
        let (text, enc) = decode_text(&be);
        assert_eq!(text, "apple,苹果");
        assert_eq!(enc, "UTF-16 BE BOM");
    }

    #[test]
    fn decode_gbk_fallback() {
        // "苹果" 的 GBK 字节；非法 UTF-8 时应回落 GBK 而不是变成 U+FFFD。
        let (text, enc) = decode_text(&[0xC6, 0xBB, 0xB9, 0xFB]);
        assert_eq!(text, "苹果");
        assert_eq!(enc, "GBK");
    }

    #[test]
    fn delimiter_and_text_parsing() {
        assert_eq!(detect_delimiter("a,b,c"), Some(','));
        assert_eq!(detect_delimiter("a\tb\tc"), Some('\t'));
        assert_eq!(detect_delimiter("apple"), None);

        let rows = parse_delimited("apple,苹果\n\nbeautiful,美丽的", Some(','));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].word, "apple");
        assert_eq!(rows[0].definition, "苹果");
        assert_eq!(rows[1].word, "beautiful");

        let single = parse_delimited("apple\nbeautiful\n", None);
        assert_eq!(single.len(), 2);
        assert!(single[0].definition.is_empty());
        assert!(single.iter().all(|r| r.error.is_none()));
    }

    #[test]
    fn invalid_words_are_flagged() {
        let rows = parse_delimited("\n  \napple,苹果\n,缺少单词\n", Some(','));
        assert!(rows.iter().any(|r| r.error.is_some()));
    }

    #[test]
    fn book_tag_is_sanitized() {
        assert_eq!(sanitize_book_tag("我的 词表/"), "custom_我的词表");
        assert_eq!(sanitize_book_tag("  "), "custom_imported");
        assert_eq!(sanitize_book_tag("a\"b;c"), "custom_abc");
    }
}
