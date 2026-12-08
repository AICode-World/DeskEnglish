/**
 * 服务端 PostgreSQL schema —— 前后端唯一类型源
 * 所有表名以 english_study_ 开头，每个字段含中文注释（迁移后生成 COMMENT ON COLUMN）
 * 命名规范：db_xxx 是 Drizzle 变量，english_study_xxx 是物理表名
 */
import {
  pgTable,
  text,
  integer,
  bigint,
  real,
  boolean,
  timestamp,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';

/** 用户表：支持邮箱/手机号登录，密码/验证码两种凭证 */
export const users = pgTable(
  'english_study_users',
  {
    /** 用户唯一标识，UUID v4 */
    id: text('id').primaryKey(),
    /** 邮箱地址，唯一，可作为登录标识 */
    email: text('email').unique(),
    /** 手机号（中国大陆 11 位），唯一，可作为登录标识 */
    phone: text('phone').unique(),
    /** 密码哈希值（argon2/bcrypt），验证码登录用户可为空 */
    passwordHash: text('password_hash'),
    /** 邮箱是否已验证 */
    emailVerified: boolean('email_verified').default(false).notNull(),
    /** 手机号是否已验证 */
    phoneVerified: boolean('phone_verified').default(false).notNull(),
    /** 账号状态：active 正常 / disabled 禁用 */
    status: text('status').default('active').notNull(),
    /** 会话版本：注销全部设备或重置密码时递增，使旧 token 立即失效 */
    tokenVersion: integer('token_version').default(0).notNull(),
    /** 账号创建时间 */
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    /** 账号信息最后更新时间 */
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_study_user_email').on(t.email),
    uniqueIndex('uq_study_user_phone').on(t.phone),
  ],
);

/** 验证码表：邮箱/手机号验证码，含过期与尝试次数控制 */
export const verifyCodes = pgTable(
  'english_study_verify_codes',
  {
    /** 验证码记录唯一标识，UUID v4 */
    id: text('id').primaryKey(),
    /** 接收方标识：邮箱地址或手机号 */
    target: text('target').notNull(),
    /** 发送渠道：email 邮箱 / sms 短信 */
    channel: text('channel').notNull(),
    /** 验证场景：register 注册 / login 登录 / reset 重置密码 / bind 绑定 */
    scene: text('scene').notNull(),
    /** 验证码哈希值，明文不落库 */
    codeHash: text('code_hash').notNull(),
    /** 验证码过期时间 */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** 已尝试校验次数，超过上限失效 */
    attemptCount: integer('attempt_count').default(0).notNull(),
    /** 验证码被使用的时间，为空表示未使用 */
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    /** 记录创建时间 */
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_study_code_target').on(t.target, t.scene)],
);

/** 设备表：记录用户已登录设备，用于同步与会话管理 */
export const devices = pgTable(
  'english_study_devices',
  {
    /** 设备唯一标识，客户端首次启动生成的 UUID */
    id: text('id').primaryKey(),
    /** 所属用户标识 */
    userId: text('user_id').notNull().references(() => users.id),
    /** 平台类型：windows / android / macos / ios */
    platform: text('platform').notNull(),
    /** 设备最后活跃时间 */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    /** 设备首次登记时间 */
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_study_devices_user').on(t.userId)],
);

/** 登录会话：每台设备一条，Refresh Token 只以哈希保存并支持轮换/注销 */
export const authSessions = pgTable(
  'english_study_auth_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    deviceId: text('device_id').notNull(),
    refreshHash: text('refresh_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_study_session_id').on(t.id),
    index('idx_study_sessions_user').on(t.userId),
    index('idx_study_sessions_expiry').on(t.expiresAt),
  ],
);

/** 认证限流桶：数据库持久化，多实例部署时同样生效 */
export const authRateLimits = pgTable(
  'english_study_auth_rate_limits',
  {
    key: text('key').primaryKey(),
    windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull(),
    attempts: integer('attempts').default(0).notNull(),
  },
  (t) => [index('idx_study_auth_rate_window').on(t.windowStartedAt)],
);

/** 复习事件表：追加式，全局唯一 event_id 保证幂等 */
export const reviewEvents = pgTable(
  'english_study_review_events',
  {
    /** 事件全局唯一标识，格式 <device_id>-<local_seq> */
    eventId: text('event_id').primaryKey(),
    /** 所属用户标识，强制从 token 解析 */
    userId: text('user_id').notNull().references(() => users.id),
    /** 关联的词库内部标识 */
    wordId: text('word_id').notNull(),
    /** FSRS 评分等级：1=重来 2=困难 3=良好 4=简单 */
    grade: integer('grade').notNull(),
    /** 复习发生时间，Unix 毫秒时间戳 */
    reviewedAt: bigint('reviewed_at', { mode: 'number' }).notNull(),
    /** 产生该事件的设备标识 */
    deviceId: text('device_id').notNull(),
    /** 服务端接收时间 */
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_study_events_user_time').on(t.userId, t.reviewedAt),
    uniqueIndex('uq_study_event_id').on(t.eventId),
  ],
);

/** FSRS 聚合状态表：服务端重算，单一权威源 */
export const userWordState = pgTable(
  'english_study_user_word_state',
  {
    /** 所属用户标识 */
    userId: text('user_id').notNull().references(() => users.id),
    /** 关联的词库内部标识 */
    wordId: text('word_id').notNull(),
    /** FSRS 记忆稳定性，单位天 */
    stability: real('stability').notNull(),
    /** FSRS 单词难度系数，范围 1-10 */
    difficulty: real('difficulty').notNull(),
    /** 该词累计复习次数 */
    reps: integer('reps').default(0).notNull(),
    /** 该词累计遗忘次数 */
    lapses: integer('lapses').default(0).notNull(),
    /** 下次复习时间，Unix 毫秒时间戳 */
    nextReview: bigint('next_review', { mode: 'number' }).notNull(),
    /** 状态最后更新时间，Unix 毫秒时间戳 */
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('uq_study_user_word').on(t.userId, t.wordId)],
);

/** 设置表：LWW 冲突合并 */
export const settings = pgTable(
  'english_study_settings',
  {
    /** 所属用户标识 */
    userId: text('user_id').notNull().references(() => users.id),
    /** 配置项名称，如 daily_goal / theme */
    key: text('key').notNull(),
    /** 配置项值，统一以字符串存储 */
    value: text('value').notNull(),
    /** 最后更新时间，用于 LWW 比较 */
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('uq_study_user_setting').on(t.userId, t.key)],
);

/** AI 调用限流计数表 */
export const aiUsage = pgTable(
  'english_study_ai_usage',
  {
    /** 所属用户标识 */
    userId: text('user_id').notNull().references(() => users.id),
    /** 统计日期，格式 YYYY-MM-DD */
    usageDate: text('usage_date').notNull(),
    /** 当日调用次数 */
    callCount: integer('call_count').default(0).notNull(),
    /** 当日累计消耗 token 数 */
    tokenCount: integer('token_count').default(0).notNull(),
  },
  (t) => [uniqueIndex('uq_study_usage_day').on(t.userId, t.usageDate)],
);

/** 用户反馈表：登录用户关联 userId，匿名反馈 userId 为空 */
export const feedbacks = pgTable(
  'english_study_feedbacks',
  {
    /** 反馈唯一标识，UUID v4 */
    id: text('id').primaryKey(),
    /** 提交用户标识；匿名反馈为空，注销用户后置空 */
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** 反馈类型：bug 问题 / suggestion 建议 / other 其他 */
    category: text('category').notNull(),
    /** 反馈正文 */
    content: text('content').notNull(),
    /** 用户留下的联系方式（邮箱/微信等），可为空 */
    contact: text('contact'),
    /** 提交时客户端版本 */
    appVersion: text('app_version'),
    /** 提交时操作系统摘要 */
    os: text('os'),
    /** 提交时当前词库 */
    currentBook: text('current_book'),
    /** 可选基础诊断信息，JSON 字符串 */
    diagnostics: text('diagnostics'),
    /** 处理状态：new 新反馈 / processing 处理中 / closed 已关闭 */
    status: text('status').default('new').notNull(),
    /** 提交时间 */
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_study_feedback_created').on(t.createdAt),
    index('idx_study_feedback_user').on(t.userId),
  ],
);

/** 类型推导：供前后端共享 */
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type ReviewEvent = typeof reviewEvents.$inferSelect;
export type NewReviewEvent = typeof reviewEvents.$inferInsert;
export type UserWordState = typeof userWordState.$inferSelect;
export type Setting = typeof settings.$inferSelect;
export type Feedback = typeof feedbacks.$inferSelect;
export type NewFeedback = typeof feedbacks.$inferInsert;
export type AuthSession = typeof authSessions.$inferSelect;
