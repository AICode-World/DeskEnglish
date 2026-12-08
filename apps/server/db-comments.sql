-- 数据库级字段注释脚本
-- 背景：drizzle-orm 0.44 不支持列级 .comment()，Drizzle 迁移不会生成 COMMENT ON COLUMN
-- 用途：drizzle-kit migrate 之后手动执行本脚本，让 PostgreSQL 元数据也带中文注释
-- 用法：psql "$DATABASE_URL" -f db-comments.sql
-- 说明：脚本可重复执行（COMMENT ON 是幂等的），新增字段时在此追加

-- ============ 用户表 ============
COMMENT ON TABLE english_study_users IS '用户表：支持邮箱/手机号 + 密码/验证码登录';
COMMENT ON COLUMN english_study_users.id IS '用户唯一标识，UUID v4';
COMMENT ON COLUMN english_study_users.email IS '邮箱地址，唯一，可作为登录标识';
COMMENT ON COLUMN english_study_users.phone IS '手机号（中国大陆 11 位），唯一，可作为登录标识';
COMMENT ON COLUMN english_study_users.password_hash IS '密码哈希值（argon2/bcrypt），验证码登录用户可为空';
COMMENT ON COLUMN english_study_users.email_verified IS '邮箱是否已验证';
COMMENT ON COLUMN english_study_users.phone_verified IS '手机号是否已验证';
COMMENT ON COLUMN english_study_users.status IS '账号状态：active 正常 / disabled 禁用';
COMMENT ON COLUMN english_study_users.token_version IS '会话版本，密码重置或全端注销时递增';
COMMENT ON COLUMN english_study_users.created_at IS '账号创建时间';
COMMENT ON COLUMN english_study_users.updated_at IS '账号信息最后更新时间';

-- ============ 验证码表 ============
COMMENT ON TABLE english_study_verify_codes IS '验证码表：邮箱/手机号验证码，含过期与尝试次数控制';
COMMENT ON COLUMN english_study_verify_codes.id IS '验证码记录唯一标识，UUID v4';
COMMENT ON COLUMN english_study_verify_codes.target IS '接收方标识：邮箱地址或手机号';
COMMENT ON COLUMN english_study_verify_codes.channel IS '发送渠道：email 邮箱 / sms 短信';
COMMENT ON COLUMN english_study_verify_codes.scene IS '验证场景：register/login/reset/bind';
COMMENT ON COLUMN english_study_verify_codes.code_hash IS '验证码哈希值，明文不落库';
COMMENT ON COLUMN english_study_verify_codes.expires_at IS '验证码过期时间';
COMMENT ON COLUMN english_study_verify_codes.attempt_count IS '已尝试校验次数，超过上限失效';
COMMENT ON COLUMN english_study_verify_codes.consumed_at IS '验证码被使用的时间，为空表示未使用';
COMMENT ON COLUMN english_study_verify_codes.created_at IS '记录创建时间';

-- ============ 设备表 ============
COMMENT ON TABLE english_study_devices IS '设备表：记录用户已登录设备，用于同步与会话管理';
COMMENT ON COLUMN english_study_devices.id IS '设备唯一标识，客户端首次启动生成的 UUID';
COMMENT ON COLUMN english_study_devices.user_id IS '所属用户标识';
COMMENT ON COLUMN english_study_devices.platform IS '平台类型：windows/android/macos/ios';
COMMENT ON COLUMN english_study_devices.last_seen_at IS '设备最后活跃时间';
COMMENT ON COLUMN english_study_devices.created_at IS '设备首次登记时间';

-- ============ 登录会话表 ============
COMMENT ON TABLE english_study_auth_sessions IS '登录会话表：Refresh Token 哈希、轮换与吊销';
COMMENT ON COLUMN english_study_auth_sessions.id IS '会话标识，写入 JWT sid';
COMMENT ON COLUMN english_study_auth_sessions.user_id IS '所属用户标识';
COMMENT ON COLUMN english_study_auth_sessions.device_id IS '所属设备标识';
COMMENT ON COLUMN english_study_auth_sessions.refresh_hash IS '当前 Refresh Token 的 SHA-256';
COMMENT ON COLUMN english_study_auth_sessions.expires_at IS '会话过期时间';
COMMENT ON COLUMN english_study_auth_sessions.revoked_at IS '会话吊销时间，空表示有效';
COMMENT ON COLUMN english_study_auth_sessions.created_at IS '会话创建时间';
COMMENT ON COLUMN english_study_auth_sessions.last_used_at IS '最近刷新时间';

-- ============ 认证限流表 ============
COMMENT ON TABLE english_study_auth_rate_limits IS '认证与反馈接口的数据库固定窗口限流桶';
COMMENT ON COLUMN english_study_auth_rate_limits.key IS '限流键，如 login:目标账号';
COMMENT ON COLUMN english_study_auth_rate_limits.window_started_at IS '当前窗口开始时间';
COMMENT ON COLUMN english_study_auth_rate_limits.attempts IS '当前窗口尝试次数';

-- ============ 复习事件表 ============
COMMENT ON TABLE english_study_review_events IS '复习事件表：追加式，全局唯一 event_id 保证幂等';
COMMENT ON COLUMN english_study_review_events.event_id IS '事件全局唯一标识，格式 <device_id>-<local_seq>';
COMMENT ON COLUMN english_study_review_events.user_id IS '所属用户标识，强制从 token 解析';
COMMENT ON COLUMN english_study_review_events.word_id IS '关联的词库内部标识';
COMMENT ON COLUMN english_study_review_events.grade IS 'FSRS 评分等级：1=重来 2=困难 3=良好 4=简单';
COMMENT ON COLUMN english_study_review_events.reviewed_at IS '复习发生时间，Unix 毫秒时间戳';
COMMENT ON COLUMN english_study_review_events.device_id IS '产生该事件的设备标识';
COMMENT ON COLUMN english_study_review_events.created_at IS '服务端接收时间';

-- ============ FSRS 聚合状态表 ============
COMMENT ON TABLE english_study_user_word_state IS 'FSRS 聚合状态表：服务端重算，单一权威源';
COMMENT ON COLUMN english_study_user_word_state.user_id IS '所属用户标识';
COMMENT ON COLUMN english_study_user_word_state.word_id IS '关联的词库内部标识';
COMMENT ON COLUMN english_study_user_word_state.stability IS 'FSRS 记忆稳定性，单位天';
COMMENT ON COLUMN english_study_user_word_state.difficulty IS 'FSRS 单词难度系数，范围 1-10';
COMMENT ON COLUMN english_study_user_word_state.reps IS '该词累计复习次数';
COMMENT ON COLUMN english_study_user_word_state.lapses IS '该词累计遗忘次数';
COMMENT ON COLUMN english_study_user_word_state.next_review IS '下次复习时间，Unix 毫秒时间戳';
COMMENT ON COLUMN english_study_user_word_state.updated_at IS '状态最后更新时间，Unix 毫秒时间戳';

-- ============ 设置表 ============
COMMENT ON TABLE english_study_settings IS '设置表：LWW 冲突合并';
COMMENT ON COLUMN english_study_settings.user_id IS '所属用户标识';
COMMENT ON COLUMN english_study_settings.key IS '配置项名称，如 daily_goal/theme';
COMMENT ON COLUMN english_study_settings.value IS '配置项值，统一以字符串存储';
COMMENT ON COLUMN english_study_settings.updated_at IS '最后更新时间，用于 LWW 比较';

-- ============ AI 限流表 ============
COMMENT ON TABLE english_study_ai_usage IS 'AI 调用限流计数表';
COMMENT ON COLUMN english_study_ai_usage.user_id IS '所属用户标识';
COMMENT ON COLUMN english_study_ai_usage.usage_date IS '统计日期，格式 YYYY-MM-DD';
COMMENT ON COLUMN english_study_ai_usage.call_count IS '当日调用次数';
COMMENT ON COLUMN english_study_ai_usage.token_count IS '当日累计消耗 token 数';
