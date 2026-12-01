# DeskEnglish 桌面英语

桌面常驻背单词工具。核心体验是**透明置顶浮窗**：单词卡常驻桌面，办公、浏览网页的间隙即可完成每日复习，不必切换窗口。

Tauri 2 + Vue 3 客户端，本地 SQLite 内置词库离线可用；服务端 Hono + PostgreSQL 提供账号、多设备同步与 AI 释义代理。

- 产品分析：[docs/桌面英语-产品分析与设计.md](docs/桌面英语-产品分析与设计.md)
- 技术设计：[docs/技术设计文档.md](docs/技术设计文档.md)
- 词库说明：[docs/词库体系.md](docs/词库体系.md)

---

## 功能现状

### 已实现

**学习闭环**
- 透明浮窗单词卡：发音、音标、释义、例句
- 四档评分（重来 / 困难 / 良好 / 简单），FSRS v6 计算下次复习时间
- 键盘操作：`空格` 显示释义、`1`~`4` 评分、`S` 发音、`Ctrl+Shift+D` 显示/隐藏
- 点击穿透 + 矩形命中检测：只有卡片区域可点，其余区域鼠标事件透传到下层窗口

**词库体系**
- 内置 18 个词库，覆盖基础教育 → 大学考试 → 研究生 → 出国考试 → 专业领域
- 设置窗口内可切换词库，学习进度按词库独立计算
- 每日学习量可选 5 / 10 / 20 / 30 / 50 词

**数据与同步**
- 本地 SQLite 全量存储，断网可用
- 追加式复习事件日志 + 服务端 FSRS 聚合，多设备不互相覆盖
- 自动同步（60 秒）+ 手动触发

**服务端**
- 邮箱/手机号 × 密码/验证码 四种登录组合
- JWT 双 token（access 2h / refresh 30d）+ 设备登记
- DeepSeek SSE 流式 AI 释义 + 每用户每日配额限流

### 进行中 / 未完成

- [ ] **真实词库数据**：当前 18 个词库均为**演示规模**（共 842 词），需替换为完整考纲词表
- [ ] AI 释义入口的用户级配置引导（目前依赖服务端 Key）
- [ ] 自定义词库导入（CSV / TXT）
- [ ] 词库统计：已学数、掌握度
- [ ] Android 悬浮窗原生插件（Android 端目前仅能打包基础界面）
- [ ] 代码签名与 Tauri 自动更新
- [ ] 验证码服务商接入（现为日志占位）
- [ ] token 存入系统凭据管理器（现为占位实现）

---

## 词库

内置词库分为四类：

| 类别 | 词库 |
|---|---|
| 基础教育 | 小学英语大纲、初中核心800词、中考英语词汇、高中英语词汇 |
| 大学考试 | 四级高频700词、四级高频1000词、四级完整词汇、六级词汇 |
| 研究生 / 出国 | 考研词汇、托福词汇、雅思词汇、GRE精简词汇、GRE完整词汇 |
| 专业词库 | 商务英语、医学英语、法律英语、计算机英语、金融英语 |

清单以 [scripts/wordbank_manifest.json](scripts/wordbank_manifest.json) 为准。词库是 SQLite 文件，随安装包分发并在首次启动时合并进本地库。

> **当前状态**：所有词库为演示规模（共 842 词），仅用于验证全链路。替换为真实词表的方式见 [docs/词库体系.md](docs/词库体系.md)。

---

## 技术栈

| 层 | 选型 |
|---|---|
| 桌面 UI | Vue 3 + TypeScript + Vite |
| 原生层 | Tauri 2 + Rust（透明窗/穿透/托盘/快捷键/TTS） |
| 本地数据 | tauri-plugin-sql + SQLite |
| 复习算法 | ts-fsrs v6（FSRS） |
| 服务端 | Hono + TypeScript + Drizzle |
| 服务端数据 | PostgreSQL 16+ |
| 包管理 | pnpm 10 workspace |

---

## 目录结构

```
DeskEnglish/
├─ apps/
│  ├─ desktop/          # Tauri 2 + Vue 3 客户端
│  │  └─ src-tauri/
│  │     ├─ src/        # Rust 原生层
│  │     └─ resources/  # 内置词库 *.db（由脚本生成）
│  └─ server/           # Hono 服务端
├─ packages/shared/     # 同步协议类型 + 契约
├─ scripts/             # 词库生成 / 校验 / 合并测试
├─ docs/                # 设计文档
└─ .github/workflows/   # CI/CD
```

---

## 环境要求

- **Node.js 20+**（推荐 22），pnpm 10
- **Rust 工具链**：编译 Tauri 必需
  ```bash
  winget install Rustlang.Rustup
  ```
  还需 Visual Studio C++ 生成工具。
- **Python 3.10+**：仅用于生成/校验词库
- **PostgreSQL 16+**：本地可用 Docker

---

## 快速开始

### 1. 安装依赖

```bash
pnpm install
```

### 2. 生成词库

```bash
python scripts/build_wordbanks.py --demo-only
```

产物写入 `apps/desktop/src-tauri/resources/*.db`。**必须在编译 Rust 之前执行**——`db_seed.rs` 用 `include_bytes!` 在编译期读取这些文件。

验证：

```bash
python scripts/check_wordbanks.py   # 校验词库与 Rust 引用、打包声明一致
python scripts/test_seed_merge.py   # 校验多词库合并与幂等性
```

### 3. 启动服务端

```bash
cd apps/server
cp .env.example .env      # 填写 DATABASE_URL、JWT_SECRET
```

启动 PostgreSQL：

```bash
docker run -d --name desk-english-pg \
  -e POSTGRES_PASSWORD=yourpassword \
  -e POSTGRES_DB=desk_english \
  -p 5432:5432 postgres:16
```

迁移：

```bash
pnpm db:generate
pnpm db:migrate
```

### 4. 启动开发

```bash
# 终端 1：服务端
pnpm dev:server

# 终端 2：桌面端
pnpm dev
```

---

## 构建与发布

### 本地构建

```bash
python scripts/build_wordbanks.py --demo-only
pnpm --filter @desk-english/desktop tauri build
```

产物在 `apps/desktop/src-tauri/target/release/bundle/`。

### 自动发布（GitHub Actions）

工作流：[.github/workflows/release.yml](.github/workflows/release.yml)

| 触发方式 | 行为 |
|---|---|
| **推送 `v*` 标签** | 权威发布路径：校验 → 构建 Windows / Android → 创建 Release 并上传安装包 |
| **手动运行（可选 bump）** | 先构建验证，再自动递增版本、同步配置文件、打 tag 并推送；推送的 tag 会触发一次正式发布 |
| **Pull Request** | 只跑词库校验与类型检查，不构建不发布 |

发布产物：

- `DeskEnglish_x.y.z_x64-setup.exe` — NSIS 安装包
- `DeskEnglish_x.y.z_x64_en-US.msi` — MSI 安装包
- `desk-english.exe` — 便携版
- `*.apk` — Android 安装包

#### 发布一个版本

```bash
# 方式一：直接打 tag（推荐，最直观）
git tag v0.2.0
git push origin v0.2.0

# 方式二：在 GitHub Actions 里手动运行 Release，
#         选择 bump=patch/minor/major，由流水线自动递增版本并打 tag
```

#### 可配置的仓库 Secrets

| Secret | 用途 | 必填 |
|---|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri 更新包签名 | 否（未配置则不签名） |

`GITHUB_TOKEN` 由 Actions 自动提供，无需手动配置。

#### CI 关键设计

- **词库先于编译生成**：`include_bytes!` 在编译期求值，词库缺失会直接编译失败，因此构建步骤之前必跑 `build_wordbanks.py`
- **多词库一致性校验**：`check_wordbanks.py` 会把「脚本声明的词库」「Rust 引用的词库」「实际生成的文件」「打包声明」四者对齐，任一处不一致即失败
- **Android 端**：`tauri android init` 现场生成工程（不入库），NDK 由 `sdkmanager` 安装

---

## 验证

```bash
pnpm typecheck                              # 全 workspace
pnpm --filter @desk-english/desktop typecheck
pnpm --filter @desk-english/server typecheck

python scripts/check_wordbanks.py           # 词库一致性
python scripts/test_seed_merge.py           # 词库合并逻辑
```

---

## 注意事项

1. **数据隔离**：服务端查询必须通过 `withUser(userId)` 注入过滤，禁止信任客户端传入的 `user_id`
2. **同步不能改 LWW**：复习记录是累加型数据，必须用追加式事件日志
3. **浮窗穿透**：透明 ≠ 穿透，命中矩形由前端上报，Rust 侧轮询切换
4. **AI Key**：只放服务端环境变量，绝不下发客户端
5. **词库改动**：新增词库需同步三处 —— `build_wordbanks.py` 的 `WORD_BANKS`、`db_seed.rs` 的 `SEED_DBS`、`wordbank_manifest.json`，然后用 `check_wordbanks.py` 确认
6. **手机号验证码**：国内需短信签名/模板报备，建议提前申请