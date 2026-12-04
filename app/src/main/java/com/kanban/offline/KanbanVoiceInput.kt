package com.kanban.offline

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import org.json.JSONObject

/** Owns the optional Android audio route for one capture; releases it on every exit. */
internal class KanbanVoiceInput(context: Context) {
    data class Options(val input: String, val profile: String) {
        companion object {
            fun from(data: JSONObject): Options {
                val input = data.optString("input", "auto")
                val profile = data.optString("profile", "standard")
                require(input in setOf("auto", "phone", "headset"))
                require(profile in setOf("standard", "raw"))
                return Options(input, profile)
            }
        }
    }

    class Unavailable(message: String) : IllegalStateException(message)

    private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var communicationRequested = false
    private var modeChanged = false
    private var options = Options("auto", "standard")
    private var sourceName = "MIC"
    private var lastReport: String? = null

    private fun bluetooth(type: Int) = type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
        type == AudioDeviceInfo.TYPE_BLE_HEADSET

    private fun headset(type: Int) = bluetooth(type) || type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
        type == AudioDeviceInfo.TYPE_USB_HEADSET || type == AudioDeviceInfo.TYPE_USB_DEVICE

    fun configure(capture: MediaRecorder, requested: Options) {
        options = requested
        lastReport = null
        val raw = audio.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED) == "true"
        val source = when {
            requested.profile == "standard" -> MediaRecorder.AudioSource.MIC
            raw -> MediaRecorder.AudioSource.UNPROCESSED
            else -> MediaRecorder.AudioSource.VOICE_RECOGNITION
        }
        sourceName = when (source) {
            MediaRecorder.AudioSource.UNPROCESSED -> "UNPROCESSED"
            MediaRecorder.AudioSource.VOICE_RECOGNITION -> "VOICE_RECOGNITION"
            else -> "MIC"
        }
        capture.setAudioSource(source)
        if (requested.input == "auto") return

        fun inputs() = audio.getDevices(AudioManager.GET_DEVICES_INPUTS)
        if (requested.input == "phone") {
            val phone = inputs().firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
                ?: throw Unavailable("Микрофон телефона недоступен")
            if (!capture.setPreferredDevice(phone)) throw Unavailable("Android отклонил микрофон телефона")
            return
        }

        // A2DP playback alone does not provide a recording source. Prefer wired/USB,
        // otherwise request the matching Bluetooth communication route on Android 12+.
        val wired = inputs().firstOrNull { headset(it.type) && !bluetooth(it.type) }
        if (wired != null) {
            if (!capture.setPreferredDevice(wired)) throw Unavailable("Android отклонил микрофон гарнитуры")
            return
        }
        if (Build.VERSION.SDK_INT >= 31) {
            val device = audio.availableCommunicationDevices.firstOrNull { bluetooth(it.type) }
            if (device != null) {
                if (audio.mode != AudioManager.MODE_NORMAL)
                    throw Unavailable("Микрофон гарнитуры занят другим аудиорежимом")
                audio.mode = AudioManager.MODE_IN_COMMUNICATION
                modeChanged = true
                if (!audio.setCommunicationDevice(device))
                    throw Unavailable("Android не разрешил подключить микрофон Bluetooth")
                communicationRequested = true
                // The platform may expose the matching input only after routing starts.
                inputs().firstOrNull { bluetooth(it.type) }?.let { capture.setPreferredDevice(it) }
                return
            }
        }
        val direct = inputs().firstOrNull { headset(it.type) }
            ?: throw Unavailable("Микрофон гарнитуры недоступен. Подключите гарнитуру или выберите телефон.")
        if (!capture.setPreferredDevice(direct)) throw Unavailable("Android отклонил микрофон гарнитуры")
    }

    /** Report actual routing, never infer it from the preferred device. */
    fun report(capture: MediaRecorder): JSONObject? {
        val device = runCatching { capture.routedDevice }.getOrNull()
        val type = device?.type
        val label = when {
            type == null -> "определяется"
            type == AudioDeviceInfo.TYPE_BUILTIN_MIC -> "телефон"
            bluetooth(type) -> "Bluetooth-гарнитура"
            headset(type) -> "проводная/USB-гарнитура"
            else -> "другой вход Android"
        }
        val mismatch = type != null && when (options.input) {
            "phone" -> type != AudioDeviceInfo.TYPE_BUILTIN_MIC
            "headset" -> !headset(type)
            else -> false
        }
        val report = JSONObject().put("device", label).put("source", sourceName).put("mismatch", mismatch)
        val serialized = report.toString()
        if (serialized == lastReport) return null
        lastReport = serialized
        return report
    }

    fun release() {
        if (Build.VERSION.SDK_INT >= 31 && communicationRequested)
            runCatching { audio.clearCommunicationDevice() }
        if (modeChanged) runCatching { audio.mode = AudioManager.MODE_NORMAL }
        communicationRequested = false
        modeChanged = false
        lastReport = null
    }
}
