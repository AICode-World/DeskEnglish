@file:Suppress("PropertyName")

package com.zhuomiancidian.overlay.model

/**
 * 一批词卡，对应 cards.json 的单个 JSON 对象。
 *
 * device_id 由 Rust 侧下发，Kotlin 必须原样回填到 review_events.jsonl，
 * 保证两端对「哪台设备产生的复习事件」口径一致——Kotlin 不自行生成设备标识。
 */
data class OverlayBatch(
    val batch_id: String,
    val device_id: String,
    val cards: List<OverlayCard>
)
