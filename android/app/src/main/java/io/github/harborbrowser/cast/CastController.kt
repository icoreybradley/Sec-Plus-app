package io.github.harborbrowser.cast

import android.content.Context
import android.webkit.WebView
import com.google.android.gms.cast.MediaInfo
import com.google.android.gms.cast.MediaLoadRequestData
import com.google.android.gms.cast.MediaMetadata
import com.google.android.gms.cast.framework.CastContext
import com.google.android.gms.cast.framework.CastSession
import com.google.android.gms.cast.framework.SessionManagerListener
import com.google.android.gms.cast.framework.media.RemoteMediaClient

/**
 * Glue between the browser and the Cast SDK.
 *
 * Flow: tap the Cast icon -> pick a TV -> Harbor finds the video on the
 * current page and tells the TV to play its URL. The TV downloads the video
 * itself (so it does not go through the phone's VPN).
 */
class CastController(
    context: Context,
    private val currentWebView: () -> WebView?,
    private val onChange: () -> Unit,
    private val onMessage: (String) -> Unit,
) {
    /** Null when Google Play services (and so casting) isn't available on this phone. */
    @Suppress("DEPRECATION")
    val castContext: CastContext? = try {
        CastContext.getSharedInstance(context)
    } catch (e: Exception) {
        null
    }

    var lastResult: MediaFinder.Result? = null
        private set

    val session: CastSession? get() = castContext?.sessionManager?.currentCastSession
    val isConnected: Boolean get() = session?.isConnected == true
    val deviceName: String? get() = session?.castDevice?.friendlyName
    private val client: RemoteMediaClient? get() = session?.remoteMediaClient
    val isPlaying: Boolean get() = client?.isPlaying == true
    val hasMedia: Boolean get() = client?.hasMediaSession() == true

    private val mediaCallback = object : RemoteMediaClient.Callback() {
        override fun onStatusUpdated() = onChange()
    }

    private val listener = object : SessionManagerListener<CastSession> {
        override fun onSessionStarted(session: CastSession, sessionId: String) {
            session.remoteMediaClient?.registerCallback(mediaCallback)
            onChange()
            castCurrentPage() // picked a TV: send the video right away
        }
        override fun onSessionResumed(session: CastSession, wasSuspended: Boolean) {
            session.remoteMediaClient?.registerCallback(mediaCallback)
            onChange()
        }
        override fun onSessionEnded(session: CastSession, error: Int) = onChange()
        override fun onSessionStartFailed(session: CastSession, error: Int) {
            onMessage("Couldn't connect to the TV")
            onChange()
        }
        override fun onSessionStarting(session: CastSession) = Unit
        override fun onSessionEnding(session: CastSession) = Unit
        override fun onSessionResuming(session: CastSession, sessionId: String) = Unit
        override fun onSessionResumeFailed(session: CastSession, error: Int) = Unit
        override fun onSessionSuspended(session: CastSession, reason: Int) = Unit
    }

    fun start() {
        castContext?.sessionManager?.addSessionManagerListener(listener, CastSession::class.java)
        client?.registerCallback(mediaCallback)
    }

    fun stopListening() {
        castContext?.sessionManager?.removeSessionManagerListener(listener, CastSession::class.java)
        client?.unregisterCallback(mediaCallback)
    }

    /** Look for video on the current page. */
    fun findMedia(done: (MediaFinder.Result) -> Unit) {
        val wv = currentWebView() ?: return done(MediaFinder.Result(emptyList(), 0))
        wv.evaluateJavascript(MediaFinder.SCRIPT) { json ->
            val result = MediaFinder.parse(json, wv.url)
            lastResult = result
            done(result)
        }
    }

    /** Send the first video on the current page to the connected TV. */
    fun castCurrentPage() {
        val wv = currentWebView()
        findMedia { result ->
            val media = result.media.firstOrNull()
            when {
                !isConnected -> onMessage("Pick a TV with the Cast button first")
                media == null && result.blobOnly > 0 -> onMessage("This site's player can't be cast. Use the site's own TV app (e.g. YouTube).")
                media == null -> onMessage("No video found on this page. Start the video, then try again.")
                else -> {
                    load(media, wv?.title)
                    wv?.evaluateJavascript(MediaFinder.PAUSE_SCRIPT, null) // don't play twice
                }
            }
            onChange()
        }
    }

    private fun load(media: MediaFinder.Media, title: String?) {
        val metadata = MediaMetadata(if (media.isAudio) MediaMetadata.MEDIA_TYPE_MUSIC_TRACK else MediaMetadata.MEDIA_TYPE_MOVIE)
        metadata.putString(MediaMetadata.KEY_TITLE, title?.take(120)?.ifBlank { null } ?: "Harbor")
        val info = MediaInfo.Builder(media.url)
            .setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
            .setContentType(media.contentType)
            .setMetadata(metadata)
            .build()
        val request = MediaLoadRequestData.Builder()
            .setMediaInfo(info)
            .setAutoplay(true)
            .setCurrentTime((media.time * 1000).toLong())
            .build()
        client?.load(request)?.setResultCallback { r ->
            if (!r.status.isSuccess) onMessage("The TV couldn't play this video")
            onChange()
        }
    }

    fun togglePlay() {
        val c = client ?: return
        if (c.isPlaying) c.pause() else c.play()
    }

    fun stop() {
        castContext?.sessionManager?.endCurrentSession(true)
        onChange()
    }
}
