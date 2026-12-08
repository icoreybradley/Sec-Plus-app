package io.github.harborbrowser.cast

import android.content.Context
import android.os.Handler
import android.os.Looper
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
    /** Video/audio URLs the current tab's page requested (see Tab.mediaSnapshot). */
    private val networkMedia: () -> List<String> = { emptyList() },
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

    private val mainThread = Handler(Looper.getMainLooper())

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
            castCurrentPage(auto = true) // picked a TV: send the video right away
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

    /**
     * Look for video on the current page: what the page shows, then what it
     * downloaded. [done] is called once, on the main thread.
     */
    fun findMedia(done: (MediaFinder.Result) -> Unit) {
        val wv = currentWebView() ?: return done(MediaFinder.Result(emptyList(), 0))
        // Both taken now, from the same tab. The answer can take up to 3 s,
        // and by then you may be on another tab: its traffic must not be
        // mixed into this page's results.
        val pageUrl = wv.url
        val network = networkMedia()
        var answered = false
        val finish: (String?) -> Unit = { json ->
            if (!answered) {
                answered = true
                val result = MediaFinder.parse(json, pageUrl, network)
                lastResult = result
                done(result)
            }
        }
        wv.evaluateJavascript(MediaFinder.SCRIPT) { json -> finish(json) }
        // A busy or frozen page (or one whose renderer just died) may never
        // answer. Then go on with what was seen in its network traffic.
        mainThread.postDelayed({ finish(null) }, SCAN_TIMEOUT_MS)
    }

    /**
     * Send the first video on the current page to the connected TV.
     * [auto]: called because a TV was just picked, not because you tapped Send.
     */
    fun castCurrentPage(auto: Boolean = false) {
        val wv = currentWebView()
        // What the Cast panel shows right now, before this new search.
        val shown = if (auto) null else lastResult?.media?.firstOrNull()
        findMedia { result ->
            val media = result.media.firstOrNull()
            when {
                !isConnected -> onMessage("Pick a TV with the Cast button first")
                media == null && result.blobOnly > 0 -> onMessage("This site's player can't be cast. Use the site's own TV app (e.g. YouTube).")
                media == null -> onMessage("No video found yet. Press play on the video, wait a few seconds, then try again.")
                // Found only in the page's traffic, possibly from an ad frame:
                // show it (the panel now names its file and site) and let you
                // tap Send instead of sending it unseen.
                MediaFinder.needsConfirmation(media, shown) ->
                    onMessage("Video found in this page's traffic, from ${MediaFinder.siteOf(media.url)}. Check it in the Cast panel, then tap Send.")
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

    private companion object {
        const val SCAN_TIMEOUT_MS = 3_000L
    }
}
