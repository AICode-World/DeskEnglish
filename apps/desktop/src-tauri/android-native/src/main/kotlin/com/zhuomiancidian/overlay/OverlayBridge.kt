package com.zhuomiancidian.overlay

import android.content.Context
import android.os.FileObserver
import android.util.Log
import com.zhuomiancidian.overlay.model.OverlayBatch
import com.zhuomiancidian.overlay.model.OverlayCard
import com.zhuomiancidian.overlay.model.OverlayReviewEvent
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * 控制面桥接：不接 Tauri Plugin、不做 JNI，只监听应用私有目录下的控制文件。
 *
 * 这样设计的原因：
 *   1. Tauri 的 Rust 侧与 Kotlin 模块没有直接的 FFI 通道，文件协议是最小公共面；
 *   2. 私有目录天然隔离，无需额外存储权限；
 *   3. Kotlin 只读 cards.json / control.json，只写 status.json / review_events.jsonl，
 *      职责单向，避免双写冲突。
 *
 * 本类绝不生成或读取 local_seq；status 里的 seq 只是「最近一次消费到的 control.seq」回显。
 */
object OverlayBridge {
    private const val TAG = "OverlayBridge"
    private const val DIR_NAME = "overlay"
    private const val CARDS_FILE = "cards.json"
    private const val CONTROL_FILE = "control.json"
    private const val STATUS_FILE = "status.json"
    private const val EVENTS_FILE = "review_events.jsonl"

    /** 最近一次消费到的 control.seq（Rust 侧为 u64，故用 Long），仅内存态。 */
    @Volatile
    private var lastSeq: Long = -1L

    /** 本会话追加的复习事件数，用作「待同步 N 条」角标。 */
    @Volatile
    private var pendingSyncCount: Int = 0

    /** 实际通信目录：由先出现控制文件的那一侧决定，两个候选目录同时监听。 */
    @Volatile
    private var activeDir: File? = null

    private val observers = mutableListOf<FileObserver>()
    private var appContext: Context? = null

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
            d.resolve(CONTROL_FILE).exists() || d.resolve(CARDS_FILE).exists()
        } ?: dirs.first()
        chosen.mkdirs()
        activeDir = chosen
        return chosen
    }

    /** 启动监听；attach 前已存在的文件会补读一次，避免错过首批词卡/启动指令。 */
    fun attach(
        context: Context,
        onBatch: (OverlayBatch) -> Unit,
        onCommand: (command: String, seq: Long) -> Unit
    ) {
        detach()
        val ctx = context.applicationContext
        appContext = ctx

        val mask = FileObserver.CLOSE_WRITE or FileObserver.MOVED_TO or FileObserver.CREATE
        candidateDirs(ctx).forEach { dir ->
            dir.mkdirs()
            observers += object : FileObserver(dir.absolutePath, mask) {
                override fun onEvent(event: Int, path: String?) {
                    when (path) {
                        CARDS_FILE -> readBatch(dir)?.let { onBatch(it) }
                        CONTROL_FILE -> readControl(dir)?.let { (cmd, seq) -> onCommand(cmd, seq) }
                    }
                }
            }.also { it.startWatching() }
        }

        candidateDirs(ctx).forEach { dir ->
            readBatch(dir)?.let { onBatch(it) }
            readControl(dir)?.let { (cmd, seq) -> onCommand(cmd, seq) }
        }
    }

    fun detach() {
        observers.forEach { it.stopWatching() }
        observers.clear()
        appContext = null
    }

    fun pendingSyncCount(): Int = pendingSyncCount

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

    /** 供 control.json 的 refresh 指令主动重载批次（observer 未触发时使用）。 */
    fun readBatchForRefresh(): OverlayBatch? {
        val ctx = appContext ?: return null
        activeDir?.let { readBatch(it)?.let { b -> return b } }
        for (dir in candidateDirs(ctx)) {
            readBatch(dir)?.let { return it }
        }
        return null
    }

    /** 消费 control.json；相同 seq 重复到达时忽略，天然幂等。 */
    private fun readControl(dir: File): Pair<String, Long>? {
        val file = dir.resolve(CONTROL_FILE)
        if (!file.exists()) return null
        val text = runCatching { file.readText(Charsets.UTF_8) }
            .onFailure { Log.w(TAG, "读取 control.json 失败", it) }
            .getOrNull() ?: return null
        val (command, seq) = runCatching { OverlayJson.parseControl(text) }
            .onFailure { Log.w(TAG, "解析 control.json 失败", it) }
            .getOrNull() ?: return null
        if (seq == lastSeq) return null
        lastSeq = seq
        activeDir = dir
        return command to seq
    }

    /**
     * 回写 status.json；同目录临时文件 + rename，前端轮询不会读到半截 JSON。
     *
     * @param context 用服务自身的 Context 调用：状态可能在服务启动前（尚未 attach）
     *   就要写一次，此时没有缓存目录可用。
     */
    fun setRuntimeState(context: Context, granted: Boolean, running: Boolean) {
        val dir = writableDir(context)
        appContext?.let { activeDir = dir }
        runCatching {
            val tmp = dir.resolve("$STATUS_FILE.tmp")
            tmp.writeText(OverlayJson.statusToJson(granted, running, lastSeq), Charsets.UTF_8)
            if (!tmp.renameTo(dir.resolve(STATUS_FILE))) {
                // rename 失败时退化为直接写，不会留下半行。
                dir.resolve(STATUS_FILE).writeText(tmp.readText(Charsets.UTF_8), Charsets.UTF_8)
                tmp.delete()
            }
        }.onFailure { Log.w(TAG, "写 status.json 失败", it) }
    }

    /** 追加一条复习事件到 review_events.jsonl，event_id 用 ov-UUID，不触碰 local_seq。 */
    fun appendReviewEvent(wordId: String, grade: Int, deviceId: String): OverlayReviewEvent {
        val event = OverlayReviewEvent(
            event_id = "ov-${UUID.randomUUID()}",
            word_id = wordId,
            grade = grade,
            reviewed_at = System.currentTimeMillis(),
            device_id = deviceId
        )
        appContext?.let { ctx ->
            runCatching {
                writableDir(ctx).resolve(EVENTS_FILE)
                    .appendText(OverlayJson.eventToJson(event) + "\n", Charsets.UTF_8)
            }.onFailure { Log.e(TAG, "追加 review_events.jsonl 失败", it) }
        }
        pendingSyncCount++
        return event
    }

    /**
     * 写文件用的目录（status.json / review_events.jsonl）。
     * 与读目录分开：写侧必须跟着「Rust 实际在用哪个目录」走，
     * 优先选已有 control.json / cards.json 的候选目录，都没有才退回 filesDir。
     */
    private fun writableDir(context: Context): File {
        val dirs = candidateDirs(context)
        dirs.firstOrNull { d ->
            d.resolve(CONTROL_FILE).exists() || d.resolve(CARDS_FILE).exists()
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

        /** 只取 command/seq，忽略 Rust 侧新增的 type/payload/timestamp_ms 等字段。 */
        fun parseControl(text: String): Pair<String, Long> {
            val obj = JSONObject(text)
            return obj.optString("command") to obj.optLong("seq", -1L)
        }

        fun eventToJson(event: OverlayReviewEvent): String = JSONObject().apply {
            put("event_id", event.event_id)
            put("word_id", event.word_id)
            put("grade", event.grade)
            put("reviewed_at", event.reviewed_at)
            put("device_id", event.device_id)
        }.toString()

        /** status.json 额外回显 seq（前端可读）；Rust 只读 granted/running，其余字段应忽略。 */
        fun statusToJson(granted: Boolean, running: Boolean, seq: Long): String = JSONObject().apply {
            put("granted", granted)
            put("running", running)
            put("seq", seq)
        }.toString()

        private fun JSONObject.nullableString(key: String): String? =
            if (has(key) && !isNull(key)) optString(key) else null
    }
}
