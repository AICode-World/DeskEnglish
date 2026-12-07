@file:Suppress("PropertyName")

package com.zhuomiancidian.overlay.model

/**
 * 单条复习事件，对应 review_events.jsonl 的一行。
 *
 * 悬浮窗绝不生成/读取 local_seq：event_id 固定为 ov-${UUID.randomUUID()}（见 OverlayBridge），
 * 避免与桌面端/服务端的序号体系冲突。reviewed_at 为毫秒时间戳。
 */
data class OverlayReviewEvent(
    val event_id: String,
    val word_id: String,
    val grade: Int,
    val reviewed_at: Long,
    val device_id: String
)
