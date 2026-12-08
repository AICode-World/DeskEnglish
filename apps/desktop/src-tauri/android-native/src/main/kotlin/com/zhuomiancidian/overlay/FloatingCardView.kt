package com.zhuomiancidian.overlay

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.zhuomiancidian.overlay.model.OverlayCard

/**
 * 原生词卡 View：纯 Android View 构建，不复用桌面端 pet 的 DOM 组件。
 *
 * 原因：悬浮窗要求零网络、零 WebView、评分后原地立即渲染下一张，
 * 桌面 pet 依赖浏览器布局与前端状态管理，移植既重又无法满足即时性。
 */
class FloatingCardView(context: Context) : FrameLayout(context) {

    /** grade 为 1..4，严格对应「1 重来 / 2 困难 / 3 良好 / 4 简单」。 */
    var onGrade: ((Int) -> Unit)? = null
    var onClose: (() -> Unit)? = null

    private val wordText = TextView(context)
    private val phoneticText = TextView(context)
    private val definitionText = TextView(context)
    private val exampleText = TextView(context)
    private val pendingText = TextView(context)

    private var exampleExpanded = false

    init {
        val dp = { value: Int -> (value * resources.displayMetrics.density).toInt() }
        background = GradientDrawable().apply {
            setColor(Color.parseColor("#FAFAFA"))
            cornerRadius = dp(12).toFloat()
            setStroke(dp(1), Color.parseColor("#DDDDDD"))
        }

        val content = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(8), dp(14), dp(10))
        }

        // 顶栏：左上角「待同步 N 条」角标，右上角关闭按钮。
        val header = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }
        pendingText.apply {
            text = "待同步 0 条"
            textSize = 11f
            setTextColor(Color.parseColor("#777777"))
            setPadding(dp(6), dp(2), dp(6), dp(2))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#EEEEEE"))
                cornerRadius = dp(8).toFloat()
            }
        }
        header.addView(
            pendingText,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        )
        val closeButton = Button(context).apply {
            text = "×"
            textSize = 18f
            setTextColor(Color.parseColor("#666666"))
            background = null
            setPadding(dp(8), 0, dp(2), 0)
            setOnClickListener { onClose?.invoke() }
        }
        header.addView(
            closeButton,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
                1f
            ).apply { gravity = Gravity.END }
        )
        content.addView(header)

        wordText.apply {
            textSize = 22f
            setTextColor(Color.parseColor("#202020"))
            setTypeface(typeface, Typeface.BOLD)
        }
        content.addView(
            wordText,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(4) }
        )

        phoneticText.apply {
            textSize = 13f
            setTextColor(Color.parseColor("#888888"))
        }
        content.addView(
            phoneticText,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        )

        definitionText.apply {
            textSize = 15f
            setTextColor(Color.parseColor("#333333"))
        }
        content.addView(
            definitionText,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(6) }
        )

        exampleText.apply {
            textSize = 13f
            setTextColor(Color.parseColor("#555555"))
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            // 例句 2 行截断，点击展开/收起。
            setOnClickListener {
                exampleExpanded = !exampleExpanded
                maxLines = if (exampleExpanded) Int.MAX_VALUE else 2
                ellipsize = if (exampleExpanded) null else TextUtils.TruncateAt.END
            }
        }
        content.addView(
            exampleText,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(6) }
        )

        // 四档评分按钮：文案严格按契约，不做本地化改写。
        val gradeRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
        }
        listOf("1 重来", "2 困难", "3 良好", "4 简单")
            .forEachIndexed { index, label ->
                val button = Button(context).apply {
                    text = label
                    textSize = 12f
                    isAllCaps = false
                    setTextColor(Color.parseColor("#FFFFFF"))
                    background = GradientDrawable().apply {
                        setColor(Color.parseColor("#4D7C0F"))
                        cornerRadius = dp(6).toFloat()
                    }
                    setOnClickListener { onGrade?.invoke(index + 1) }
                }
                gradeRow.addView(
                    button,
                    LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                        .apply { if (index > 0) leftMargin = dp(4) }
                )
            }
        content.addView(
            gradeRow,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) }
        )

        addView(
            content,
            LayoutParams(
                LayoutParams.MATCH_PARENT,
                LayoutParams.WRAP_CONTENT
            )
        )
    }

    /** 绑定新卡片并重置例句展开态；调用方负责在评分后立刻调用下一张。 */
    fun bind(card: OverlayCard, pendingCount: Int) {
        wordText.text = card.word
        phoneticText.text = card.phonetic.orEmpty()
        phoneticText.showIf(!card.phonetic.isNullOrBlank())
        definitionText.text = card.definition
        exampleText.text = card.example.orEmpty()
        exampleText.showIf(!card.example.isNullOrBlank())
        exampleExpanded = false
        exampleText.maxLines = 2
        exampleText.ellipsize = TextUtils.TruncateAt.END
        setPendingCount(pendingCount)
    }

    private fun View.showIf(visible: Boolean) {
        visibility = if (visible) View.VISIBLE else View.GONE
    }

    fun setPendingCount(count: Int) {
        pendingText.text = "待同步 $count 条"
    }
}
