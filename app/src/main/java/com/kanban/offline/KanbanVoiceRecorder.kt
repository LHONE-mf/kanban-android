package com.kanban.offline

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.webkit.WebResourceResponse
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.util.UUID

/** One foreground capture, one private temporary file. Recorder calls are serialized off the UI thread. */
internal class KanbanVoiceRecorder(
    private val context: Context,
    private val emit: (JSONObject) -> Unit
) {
    private val directory = File(context.cacheDir, "voice-capture").apply { mkdirs() }
    private val drafts = KanbanVoiceDrafts(File(context.noBackupFilesDir, "voice-drafts"))
    private val input = KanbanVoiceInput(context)
    private val thread = HandlerThread("ComradeVoice").apply { start() }
    private val worker = Handler(thread.looper)
    private val main = Handler(Looper.getMainLooper())
    private var recorder: MediaRecorder? = null
    private var id: String? = null
    private var file: File? = null
    private var owner: KanbanVoiceDrafts.Owner? = null
    private var elapsed = 0L
    private var started = 0L
    private var paused = false
    private val amplitudes = ArrayList<Int>()
    @Volatile private var closed = false
    private data class Ready(val id: String, val token: String, val draft: KanbanVoiceDrafts.Draft) {
        val file get() = draft.file
    }
    @Volatile private var ready: Ready? = null

    init {
        worker.post {
            val cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
            directory.listFiles()?.filter { it.name.startsWith("capture-") && it.name.endsWith(".m4a") &&
                it.lastModified() < cutoff }?.forEach { it.delete() }
        }
    }

    private fun send(session: String, type: String, fields: JSONObject = JSONObject()) {
        fields.put("id", session).put("type", type)
        main.post { if (!closed) emit(fields) }
    }
    private fun duration() = elapsed + if (paused) 0L else SystemClock.elapsedRealtime() - started
    private val tick = object : Runnable {
        override fun run() {
            val current = recorder ?: return
            val session = id ?: return
            val ms = duration()
            if (ms >= 1_200_000L) { finish(session); return }
            val amplitude = if (paused) 0 else runCatching { current.maxAmplitude }.getOrDefault(0)
            if (!paused) amplitudes.add(amplitude.coerceIn(0, 32767))
            send(session, "level", JSONObject().put("ms", ms).put("level", amplitude / 32768.0))
            input.report(current)?.let { send(session, "input", it) }
            worker.postDelayed(this, 200)
        }
    }
    @Suppress("DEPRECATION")
    private fun newRecorder(): MediaRecorder =
        if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else MediaRecorder()

    fun start(session: String, sourceOwner: KanbanVoiceDrafts.Owner, options: KanbanVoiceInput.Options) = enqueue {
        if (id != null || ready != null) {
            send(session, "error", JSONObject().put("message", "Предыдущая запись ещё не завершена"))
            return@enqueue
        }
        if (!drafts.hasRoom()) {
            send(session, "error", JSONObject().put("message", "Нет места для новых черновиков. Сохраните или удалите предыдущие записи"))
            return@enqueue
        }
        id = session
        owner = sourceOwner
        try {
            val target = File.createTempFile("capture-", ".m4a", directory)
            file = target
            val capture = newRecorder()
            recorder = capture
            input.configure(capture, options)
            capture.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            capture.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            capture.setAudioChannels(1)
            capture.setAudioSamplingRate(48000)
            capture.setAudioEncodingBitRate(128000)
            capture.setOutputFile(target.absolutePath)
            capture.setOnErrorListener { _, _, _ -> worker.post {
                if (recorder === capture) fail(session, "Ошибка записи Android")
            } }
            capture.prepare()
            capture.start()
            amplitudes.clear()
            elapsed = 0L
            started = SystemClock.elapsedRealtime()
            paused = false
            send(session, "started")
            worker.post(tick)
        } catch (error: KanbanVoiceInput.Unavailable) { fail(session, error.message ?: "Микрофон недоступен") }
        catch (_: Exception) { fail(session, "Не удалось начать запись на Android") }
    }

    fun command(session: String, action: String, draft: String = "") = enqueue {
        if (action == "list") {
            send(session, "drafts", JSONObject().put("items", JSONArray(drafts.list().map { it.metadata })))
            return@enqueue
        }
        if (action == "remove-draft") {
            if (ready?.draft?.id == draft) ready = null
            drafts.remove(draft)
            return@enqueue
        }
        if (action == "recover") {
            val selected = drafts.open(draft)
            if (id == null && ready == null && selected != null) publishReady(session, selected)
            else send(session, "error", JSONObject().put("message", "Черновик записи недоступен"))
            return@enqueue
        }
        if (action == "resume-ui") {
            ready?.takeIf { it.id == session }?.let {
                send(session, "ready", JSONObject(it.draft.metadata.toString()).put("token", it.token))
            }
            return@enqueue
        }
        if (action == "ack") {
            if (ready?.id == session) ready = null
            return@enqueue
        }
        if (action == "cancel" || action == "leave") {
            if (id == session) {
                if (action == "cancel") reset(true) else finish(session, notify = false)
            }
            ready?.takeIf { it.id == session }?.let {
                ready = null
                if (action == "cancel") drafts.remove(it.draft.id)
            }
            send(session, "cancelled")
            return@enqueue
        }
        if (id != session) return@enqueue
        try {
            when (action) {
                "pause" -> if (!paused) {
                    recorder?.pause()
                    elapsed = duration()
                    paused = true
                    send(session, "paused", JSONObject().put("ms", elapsed))
                }
                "resume" -> if (paused) {
                    recorder?.resume()
                    started = SystemClock.elapsedRealtime()
                    paused = false
                    send(session, "resumed", JSONObject().put("ms", elapsed))
                }
                "stop" -> finish(session)
            }
        } catch (_: Exception) { fail(session, "Ошибка записи на Android") }
    }

    private fun finish(session: String, notify: Boolean = true) {
        if (id != session) return
        val target = file ?: return
        val sourceOwner = owner ?: return
        val ms = duration()
        try {
            recorder?.stop()
            reset(false)
            if (target.length() !in 1L..(50L * 1024 * 1024)) throw IllegalStateException("Пустая или слишком большая запись")
            val peaks = JSONArray()
            val count = amplitudes.size
            if (count > 0) for (i in 0 until 56) {
                val from = i * count / 56
                val to = ((i + 1) * count / 56).coerceAtLeast(from + 1).coerceAtMost(count)
                val max = (from until to).maxOf { amplitudes[it] }
                peaks.put((kotlin.math.sqrt(max / 32768.0) * 100).toInt().coerceIn(8, 100))
            }
            val draft = drafts.publish(target, sourceOwner, JSONObject().put("ms", ms).put("peaks", peaks))
            if (notify) publishReady(session, draft)
        } catch (_: Exception) {
            target.delete()
            fail(session, "Не удалось сохранить запись. Проверьте свободное место и попробуйте снова")
        }
    }
    private fun publishReady(session: String, draft: KanbanVoiceDrafts.Draft) {
        val transfer = Ready(session, UUID.randomUUID().toString(), draft)
        ready = transfer
        send(session, "ready", JSONObject(draft.metadata.toString()).put("token", transfer.token))
    }
    private fun fail(session: String, message: String) {
        reset(true)
        send(session, "error", JSONObject().put("message", message))
    }
    private fun reset(delete: Boolean) {
        worker.removeCallbacks(tick)
        runCatching { recorder?.release() }
        input.release()
        recorder = null
        if (delete) file?.delete()
        file = null
        owner = null
        id = null
        paused = false
    }
    // Only the exact, unpredictable token for the finished file is served.
    fun resource(path: String): WebResourceResponse {
        val current = ready
        if (closed || current == null || path != current.token) return WebResourceResponse(null, null, null)
        return try {
            WebResourceResponse("audio/mp4", null, 200, "OK",
                mapOf("Cache-Control" to "no-store", "Content-Length" to current.file.length().toString()),
                current.file.inputStream())
        } catch (_: Exception) { WebResourceResponse(null, null, null) }
    }
    fun stopInBackground() = enqueue { id?.let { finish(it) } }
    fun cancelForNavigation() = enqueue {
        id?.let { finish(it, notify = false) }
        ready = null
    }
    private fun enqueue(block: () -> Unit) {
        if (!closed) worker.post { if (!closed) block() }
    }
    fun close() {
        closed = true
        worker.post {
            id?.let { finish(it, notify = false) }
            ready = null
            thread.quitSafely()
        }
    }
}
