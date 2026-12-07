@file:Suppress("PropertyName")

package com.zhuomiancidian.overlay.model

/**
 * 单张词卡。
 *
 * 字段名与 Rust 侧 OverlayCard 逐字对齐（含下划线命名与可空性）：
 * cards.json 由 Rust 原子写、Kotlin 只读解析，任何拼写偏差都会静默变成 null。
 * 使用平台自带 org.json 解析（见 OverlayBridge.OverlayJson），不引入第三方序列化库。
 */
data class OverlayCard(
    val word_id: String,
    val word: String,
    val phonetic: String?,
    val definition: String,
    val example: String?
)
