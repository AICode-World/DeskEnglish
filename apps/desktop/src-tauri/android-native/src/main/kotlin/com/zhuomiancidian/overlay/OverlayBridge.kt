package com.zhuomiancidian.overlay

import android.content.Context
import android.util.Log
import com.zhuomiancidian.overlay.model.OverlayBatch
import com.zhuomiancidian.overlay.model.OverlayCard
import com.zhuomiancidian.overlay.model.OverlayReviewEvent
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

/**
 * 数据面桥接：控制命令走 Tauri mobile plugin，卡片与评分事件走私有目录文件。
 *
 * 这样设计的原因：
 *   1. 文件协议让 Service 被系统回收后仍能恢复卡片和评分；
 *   2. 私有目录天然隔离，无需额外存储权限；
 *   3. Kotlin 只读 cards.json，写 progress.json / review_events.jsonl，
 *      职责单向，避免双写冲突。
 *
 * 本类绝不生成或读取主应用的 local_seq。
 */
object OverlayBridge {
    private const val TAG = "OverlayBridge"
    private const val DIR_NAME = "overlay"
    private const val CARDS_FILE = "cards.json"
    private const val EVENTS_FILE = "review_events.jsonl"
    private const val PROGRESS_FILE = "progress.json"

    /** 实际通信目录：由先出现控制文件的那一侧决定，两个候选目录同时监听。 */
    @Volatile
    private var activeDir: File? = null

    private var appContext: Context? = null

    /** 主 Activity 或 Service 都可提前初始化，避免静态上下文为空时读不到文件。 */
    fun initialize(context: Context) {
        if (appContext == null) {
            appContext = context.applicationContext
        }
    }

    /**
     * 两个候选目录都要监听，原因：
     *   1. 团队约定 Kotlin 用 context.filesDir/overlay；
     *   2. Tauri 2.13 的 app_data_dir() 在 Android 上经 PathPlugin.getDataDir
     *      映射到 Context.getDataDir()（比 filesDir 少一层 /files），
     *      Rust 侧 app_data_dir()/overlay 会落到 dataDir/overlay。
     * 两边可能先写任意一边，因此以「先出现控制文件的目录」为准，同时挂两个 observer。
     */
    private fun candidateDirs(context: Context): List<File> {
        val ctx = context.applicationContext
        return listOf(ctx.filesDir.resolve(DIR_NAME), ctx.dataDir.resolve(DIR_NAME))
    }

    /**
     * 取读文件的目录：一旦确定就固定下来，读取侧按同一目录走，避免两个候选目录各读到一半。
     */
    fun overlayDir(context: Context): File {
        activeDir?.let { return it }
        val dirs = candidateDirs(context)
        val chosen = dirs.firstOrNull { d ->
            d.resolve(CARDS_FILE).exists()
        } ?: dirs.first()
        chosen.mkdirs()
        activeDir = chosen
        return chosen
    }

    /** 直接以磁盘文件为准，避免前端 drain 后内存计数失真。 */
    fun pendingSyncCount(context: Context): Int =
        runCatching {
            val file = writableDir(context).resolve(EVENTS_FILE)
            if (!file.exists()) 0 else file.useLines { lines -> lines.count { it.isNotBlank() } }
        }.getOrDefault(0)

    fun readProgress(context: Context, batchId: String): Int =
        runCatching {
            val file = writableDir(context).resolve(PROGRESS_FILE)
            if (!file.exists()) {
                0
            } else {
                val obj = JSONObject(file.readText(Charsets.UTF_8))
                if (obj.optString("batch_id") != batchId) 0 else obj.optInt("consumed", 0)
            }
        }.getOrDefault(0)

    fun saveProgress(context: Context, batchId: String, consumed: Int) {
        val dir = writableDir(context)
        val target = dir.resolve(PROGRESS_FILE)
        val tmp = dir.resolve("$PROGRESS_FILE.tmp")
        runCatching {
            tmp.writeText(
                JSONObject()
                    .put("batch_id", batchId)
                    .put("consumed", consumed)
                    .toString(),
                Charsets.UTF_8
            )
            if (!tmp.renameTo(target)) {
                target.writeText(tmp.readText(Charsets.UTF_8), Charsets.UTF_8)
                tmp.delete()
            }
        }.onFailure { Log.w(TAG, "保存悬浮卡进度失败", it) }
    }

    /** 只读 cards.json；解析失败返回 null，不让坏 JSON 打断 Service 生命周期。 */
    private fun readBatch(dir: File): OverlayBatch? {
        val file = dir.resolve(CARDS_FILE)
        if (!file.exists()) return null
        val text = runCatching { file.readText(Charsets.UTF_8) }
            .onFailure { Log.w(TAG, "读取 cards.json 失败", it) }
            .getOrNull() ?: return null
        val batch = runCatching { OverlayJson.parseBatch(text) }
            .onFailure { Log.w(TAG, "解析 cards.json 失败", it) }
            .getOrNull() ?: return null
        activeDir = dir
        return batch
    }

    /** Service 冷启动时主动重载最近一批卡片。 */
    fun readBatchForRefresh(): OverlayBatch? {
        val ctx = appContext ?: return null
        activeDir?.let { readBatch(it)?.let { b -> return b } }
        for (dir in candidateDirs(ctx)) {
            readBatch(dir)?.let { return it }
        }
        return null
    }

    /** 追加一条复习事件到 review_events.jsonl，event_id 用 ov-UUID，不触碰 local_seq。 */
    fun appendReviewEvent(wordId: String, grade: Int, deviceId: String): Boolean {
        val event = OverlayReviewEvent(
            event_id = "ov-${UUID.randomUUID()}",
            word_id = wordId,
            grade = grade,
            reviewed_at = System.currentTimeMillis(),
            device_id = deviceId
        )
        return appContext?.let { ctx ->
            runCatching {
                val file = writableDir(ctx).resolve(EVENTS_FILE)
                FileOutputStream(file, true).use { output ->
                    output.write((OverlayJson.eventToJson(event) + "\n").toByteArray(Charsets.UTF_8))
                    output.flush()
                    output.fd.sync()
                }
            }.onFailure { Log.e(TAG, "追加 review_events.jsonl 失败", it) }.isSuccess
        } ?: false
    }

    /**
     * 写文件用的目录（progress.json / review_events.jsonl）。
     * 与读目录分开：写侧必须跟着「Rust 实际在用哪个目录」走，
     * 优先选已有 cards.json 的候选目录，都没有才退回 filesDir。
     */
    private fun writableDir(context: Context): File {
        val dirs = candidateDirs(context)
        dirs.firstOrNull { d ->
            d.resolve(CARDS_FILE).exists()
        }?.let { fresh ->
            activeDir = fresh
            fresh.mkdirs()
            return fresh
        }
        return overlayDir(context)
    }

    /** 使用 Android 平台自带 org.json，避免为几个字段引入 Gson/Moshi 依赖。 */
    internal object OverlayJson {
        fun parseBatch(text: String): OverlayBatch {
            val obj = JSONObject(text)
            val array = obj.getJSONArray("cards")
            val cards = (0 until array.length()).map { i ->
                val c = array.getJSONObject(i)
                OverlayCard(
                    word_id = c.getString("word_id"),
                    word = c.getString("word"),
                    phonetic = c.nullableString("phonetic"),
                    definition = c.getString("definition"),
                    example = c.nullableString("example")
                )
            }
            return OverlayBatch(
                batch_id = obj.getString("batch_id"),
                device_id = obj.getString("device_id"),
                cards = cards
            )
        }

        fun eventToJson(event: OverlayReviewEvent): String = JSONObject().apply {
            put("event_id", event.event_id)
            put("word_id", event.word_id)
            put("grade", event.grade)
            put("reviewed_at", event.reviewed_at)
            put("device_id", event.device_id)
        }.toString()

        private fun JSONObject.nullableString(key: String): String? =
            if (has(key) && !isNull(key)) optString(key) else null
    }
}
