/*
 * ArchiveTune (2026)
 * © Rukamori — github.com/rukamori
 * GPL-3.0 License | Contributors: see git history
 * Do not remove or alter this notice. - Per GPL-3.0 Section 4 & Section 5
 */
package moe.rukamori.archivetune.morideobfuscator.youtubei

import okhttp3.Dns
import okhttp3.Interceptor
import java.io.IOException
import java.net.Proxy

enum class YoutubeiAudioQuality {
    LOW,
    HIGH,
    HIGHEST,
    AUTO,
}

enum class YoutubeiResolutionPriority {
    FOREGROUND,
    BACKGROUND,
}

enum class YoutubeiFailureKind {
    LOGIN_REQUIRED,
    UNAVAILABLE,
    NO_FORMAT,
    PO_TOKEN,
    NETWORK,
    HTTP,
    DECIPHER,
    TIMEOUT,
    INVALID_RESPONSE,
    INTERNAL,
}

data class YoutubeiStreamRequest(
    val mediaId: String,
    val quality: YoutubeiAudioQuality,
    val networkMetered: Boolean,
    val authFingerprint: String,
    val pinnedItag: Int? = null,
    val requiresSongMetadata: Boolean = false,
    val cookie: String? = null,
    val visitorData: String? = null,
    val dataSyncId: String? = null,
    val accountIndex: Int? = null,
    val sessionPoToken: String? = null,
    val videoPoToken: String? = null,
    val language: String = "en",
    val location: String = "US",
    val timezone: String = "UTC",
    /** Skip the WEB_REMIX client, e.g. after googlevideo rejected one of its streams. */
    val avoidMusicClient: Boolean = false,
    /**
     * Probe the primary client's stream before returning it and fall back to the other clients when
     * googlevideo refuses it. Logged-in requests are always probed; this enables it for logged-out ones.
     */
    val probePrimaryStream: Boolean = false,
    /**
     * Do not try the fallback clients when the primary client fails or its stream is refused; the
     * primary failure is returned as is. Used when retrying with a fresh PO token, which cannot
     * change the outcome of the fallback clients (their streams carry no PO token).
     */
    val skipFallbackClients: Boolean = false,
)

data class YoutubeiResolvedStream(
    val url: String,
    val requestHeaders: Map<String, String>,
    val formatId: Int,
    val mimeType: String,
    val codecs: String,
    val bitrate: Int,
    val sampleRate: Int?,
    val contentLength: Long,
    val expiresAtMs: Long,
    val runtimeVersion: String,
    val title: String?,
    val durationSeconds: Int?,
    val thumbnailUrl: String?,
    val loudnessDb: Double?,
    val perceptualLoudnessDb: Double?,
    val playbackTrackingUrl: String?,
    /** googlevideo refused the primary client's stream, so this one comes from a fallback client. */
    val primaryStreamRejected: Boolean = false,
)

data class YoutubeiNetworkConfiguration(
    val proxy: Proxy?,
    val proxyUsername: String?,
    val proxyPassword: String?,
    val dns: Dns,
    val interceptors: List<Interceptor> = emptyList(),
    val networkIdentity: String = "",
)

class YoutubeiException(
    val kind: YoutubeiFailureKind,
    message: String,
    val httpStatus: Int? = null,
    cause: Throwable? = null,
) : IOException(message, cause)
