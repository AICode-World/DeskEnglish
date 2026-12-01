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
    /** 手机号（E.164 格式），唯一，可作为登录标识 */
    phone: text('phone').unique(),
    /** 密码哈希值（argon2/bcrypt），验证码登录用户可为空 */
    passwordHash: text('password_hash'),
    /** 邮箱是否已验证 */
    emailVerified: boolean('email_verified').default(false).notNull(),
    /** 手机号是否已验证 */
    phoneVerified: boolean('phone_verified').default(false).notNull(),
    /** 账号状态：active 正常 / disabled 禁用 */
    status: text('status').default('active').notNull(),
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

/** 类型推导：供前后端共享 */
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type ReviewEvent = typeof reviewEvents.$inferSelect;
export type NewReviewEvent = typeof reviewEvents.$inferInsert;
export type UserWordState = typeof userWordState.$inferSelect;
export type Setting = typeof settings.$inferSelect;
