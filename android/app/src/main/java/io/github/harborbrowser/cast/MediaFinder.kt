package io.github.harborbrowser.cast

import org.json.JSONArray

/**
 * Finds castable video/audio on a web page (same logic as the desktop app).
 *
 * Two places to look:
 *   1. The page itself: a script lists the main page's <video>/<audio> elements.
 *   2. The page's network traffic. A player inside another site's frame (an
 *      embedded player) is invisible to that script, and players that stream
 *      through JavaScript only show a "blob:" address. Both still download a
 *      stream playlist (.m3u8 / .mpd) or a video file, and the browser notes
 *      those requests (see Tab.recordMedia). They are offered after what the
 *      script found, and only sent to a TV once the Cast panel has shown you
 *      their file and site name (see needsConfirmation).
 *
 * Both are untrusted input (any web page controls them), so they are validated:
 * only http(s) URLs up to 4 KB are kept and every list is capped. "blob:" URLs
 * only exist inside the browser (YouTube, Netflix), so they're counted to
 * explain why they can't be cast. Nothing here is logged or written to disk.
 */
object MediaFinder {

    /** [fromNetwork]: seen in the page's network traffic, not on the page itself. */
    data class Media(
        val url: String,
        val contentType: String,
        val isAudio: Boolean,
        val time: Double,
        val fromNetwork: Boolean = false,
    )
    data class Result(val media: List<Media>, val blobOnly: Int)

    const val MAX_URL_LENGTH = 4096
    /** How many network candidates are offered to the user. */
    const val MAX_NETWORK_MEDIA = 10
    /** How many media URLs one tab remembers from its page's traffic. */
    const val MAX_RECORDED = 30
    /** Never look at more than this many traffic entries, whatever we're given. */
    private const val MAX_NETWORK_SCAN = 200

    /** JavaScript run inside the page. Returns plain data only. */
    const val SCRIPT = """(function(){
      var out=[]; var els=document.querySelectorAll('video,audio');
      for (var i=0;i<els.length && out.length<20;i++){ var el=els[i];
        var urls=[el.currentSrc, el.src];
        var srcs=el.querySelectorAll('source'); for (var j=0;j<srcs.length && j<5;j++) urls.push(srcs[j].src);
        out.push({tag: el.tagName.toLowerCase(), urls: urls.filter(Boolean), time: isFinite(el.currentTime)? el.currentTime : 0});
      }
      return out; })()"""

    const val PAUSE_SCRIPT = "document.querySelectorAll('video,audio').forEach(function(e){try{e.pause()}catch(x){}})"

    // File types a TV can play from a link. Stream pieces (.ts, .m4s) and
    // subtitles (.vtt) are deliberately not here: a TV needs the playlist that
    // lists the pieces, not one six-second piece.
    private val STREAM_EXTENSIONS = setOf("m3u8", "mpd")
    private val AUDIO_EXTENSIONS = setOf("mp3", "m4a", "ogg", "oga")
    private val MEDIA_EXTENSIONS = STREAM_EXTENSIONS + AUDIO_EXTENSIONS + setOf("mp4", "m4v", "webm", "mov", "mkv")

    private val EXTENSION_TYPES = mapOf(
        "mp4" to "video/mp4",
        "m4v" to "video/mp4",
        "webm" to "video/webm",
        "m3u8" to "application/x-mpegURL",
        "mpd" to "application/dash+xml",
        "mp3" to "audio/mpeg",
        "m4a" to "audio/mp4",
        "ogg" to "audio/ogg",
        "oga" to "audio/ogg",
    )

    private val TYPES = listOf(
        Regex("\\.(mp4|m4v)($|\\?)", RegexOption.IGNORE_CASE) to "video/mp4",
        Regex("\\.webm($|\\?)", RegexOption.IGNORE_CASE) to "video/webm",
        Regex("\\.m3u8($|\\?)", RegexOption.IGNORE_CASE) to "application/x-mpegURL",
        Regex("\\.mpd($|\\?)", RegexOption.IGNORE_CASE) to "application/dash+xml",
        Regex("\\.mp3($|\\?)", RegexOption.IGNORE_CASE) to "audio/mpeg",
        Regex("\\.m4a($|\\?)", RegexOption.IGNORE_CASE) to "audio/mp4",
        Regex("\\.(ogg|oga)($|\\?)", RegexOption.IGNORE_CASE) to "audio/ogg",
    )

    /**
     * The path's file extension decides first, so "master.m3u8?fallback=low.mp4"
     * is a playlist, not an mp4. Then the older whole-URL patterns, then a default.
     */
    fun guessContentType(url: String, isAudio: Boolean = false): String =
        pathExtension(url)?.let { EXTENSION_TYPES[it] }
            ?: TYPES.firstOrNull { it.first.containsMatchIn(url) }?.second
            ?: if (isAudio) "audio/mpeg" else "video/mp4"

    private fun isHttp(u: String) = u.startsWith("http://", true) || u.startsWith("https://", true)

    /**
     * Lower-case extension of the URL's path, ignoring ?query and #fragment:
     * "https://cdn.org/a/Movie.MP4?token=1#t=5" -> "mp4". Null when the URL has
     * no host, no path or no extension. Plain string work (no URL parser), so it
     * is cheap enough to run on every request a page makes.
     */
    private fun pathExtension(url: String): String? {
        val start = url.indexOf("://").takeIf { it >= 0 }?.plus(3) ?: return null
        val end = url.indexOfAny(charArrayOf('?', '#'), start).let { if (it < 0) url.length else it }
        val firstSlash = url.indexOf('/', start)
        if (firstSlash <= start || firstSlash >= end) return null // no host, or no path
        val name = url.substring(url.lastIndexOf('/', end - 1) + 1, end)
        val dot = name.lastIndexOf('.')
        if (dot < 0 || dot == name.length - 1) return null
        return name.substring(dot + 1).lowercase()
    }

    private fun hasExtension(url: String, extensions: Set<String>): Boolean =
        pathExtension(url)?.let { it in extensions } ?: false

    /**
     * True for an http(s) link (at most 4 KB) to a video/audio file or stream
     * playlist, judged by the path's extension (the query and fragment are
     * ignored, any letter case). URLs with spaces or control characters are
     * refused: real request URLs never contain them.
     */
    fun isMediaUrl(url: String): Boolean =
        url.length <= MAX_URL_LENGTH &&
            isHttp(url) &&
            hasExtension(url, MEDIA_EXTENSIONS) &&
            url.none { it <= ' ' || it == '\u007f' }

    /** HLS (.m3u8) or DASH (.mpd) playlist: the whole stream, the best thing to cast. */
    fun isStreamManifest(url: String): Boolean = hasExtension(url, STREAM_EXTENSIONS)

    fun isAudioUrl(url: String): Boolean = hasExtension(url, AUDIO_EXTENSIONS)

    /**
     * Network candidates in the order to offer them, at most 10, from [urls]
     * in the order they were first requested (oldest first; duplicates and
     * non-media are removed).
     *
     * Stream playlists come before plain files (a page often loads small
     * preview clips before the real stream). Among each kind, the NEWEST video
     * comes first: what you pressed play on last is what you want on the TV,
     * not an ad or preview that played before it.
     *
     * One video's stream is several playlists, though: a main ("master")
     * playlist first, then one per quality, audio language and subtitle
     * language. Casting one of those parts would give the TV one quality, or
     * sound or subtitles only. They are almost always in the main playlist's
     * folder or below it, so each playlist joins the group of the oldest
     * playlist in its folder or a parent folder. Then the group used most
     * recently offers its main playlist first.
     */
    fun rankNetworkMedia(urls: List<String>): List<String> {
        val unique = LinkedHashSet<String>()
        for (url in urls.takeLast(MAX_NETWORK_SCAN)) {
            if (isMediaUrl(url)) unique.add(url)
        }
        val (streams, files) = unique.partition { isStreamManifest(it) }

        val mains = ArrayList<String>() // one per video, oldest first
        val lastUsed = HashMap<String, Int>() // main playlist -> newest request in its group
        streams.forEachIndexed { i, url ->
            val folder = folderOf(url)
            val main = mains.firstOrNull { folder.startsWith(folderOf(it)) } ?: url.also { mains.add(it) }
            lastUsed[main] = i
        }
        val newestVideoFirst = mains.sortedByDescending { lastUsed.getValue(it) }
        val parts = streams.filter { it !in lastUsed }.asReversed()
        return (newestVideoFirst + parts + files.asReversed()).take(MAX_NETWORK_MEDIA)
    }

    /** "https://cdn.org/v/1/master.m3u8?sig=1" -> "https://cdn.org/v/1/" (ends with "/", so /v/1/ is not a parent of /v/10/). */
    private fun folderOf(url: String): String =
        url.substringBefore('#').substringBefore('?').substringBeforeLast('/') + "/"

    /**
     * The page address without its ?query or #fragment. When a single-page
     * site (history.pushState) changes this, it has moved to another page, so
     * the videos seen so far belong to the previous page.
     */
    fun pageAddress(url: String?): String = url.orEmpty().substringBefore('#').substringBefore('?')

    /** For display only: "https://cdn.org/v/movie.mp4?token=1" -> "movie.mp4". */
    fun fileName(url: String): String =
        url.substringBefore('#').substringBefore('?').substringAfterLast('/').take(60)

    /**
     * For display only: the site a link points to,
     * "https://user@cdn.example:8443/a.m3u8" -> "cdn.example".
     * Security: a long name is shortened at the START, because its end says
     * who owns it ("netflix.com.evil.example" belongs to evil.example).
     */
    fun siteOf(url: String): String {
        val start = url.indexOf("://").takeIf { it >= 0 }?.plus(3) ?: return ""
        val end = url.indexOfAny(charArrayOf('/', '?', '#', '\\'), start).let { if (it < 0) url.length else it }
        val hostAndPort = url.substring(start, end).substringAfterLast('@')
        val host = if (hostAndPort.startsWith('[')) hostAndPort.substringBefore(']') + "]" else hostAndPort.substringBefore(':')
        return host.lowercase().let { if (it.length > 60) "…" + it.takeLast(59) else it }
    }

    /**
     * Whether [media], the first result of a new search, must be shown to you
     * before it is sent to a TV. Videos on the page itself are sent right away.
     * Security: a link seen only in the page's traffic may come from any frame
     * on the page, including an ad the blocklist missed. It is sent only if it
     * is the one the Cast panel was already showing ([shown]), with its file
     * and site name, when you tapped. Pass null for [shown] when you didn't tap
     * anything (a TV was just picked): then it is never sent on its own.
     */
    fun needsConfirmation(media: Media, shown: Media?): Boolean =
        media.fromNetwork && media.url != shown?.url

    /**
     * @param json the page script's result, as returned by WebView.evaluateJavascript
     * @param pageUrl the tab's URL (it may itself be a direct video file)
     * @param networkUrls media URLs the page requested (Tab.mediaSnapshot); offered last
     */
    fun parse(json: String?, pageUrl: String?, networkUrls: List<String> = emptyList()): Result {
        val media = mutableListOf<Media>()
        val seen = HashSet<String>()
        var blobOnly = 0

        if (pageUrl != null && isHttp(pageUrl) && TYPES.any { it.first.containsMatchIn(pageUrl) }) {
            seen.add(pageUrl)
            media.add(Media(pageUrl, guessContentType(pageUrl), false, 0.0))
        }

        val arr = try {
            JSONArray(json ?: "[]")
        } catch (e: Exception) {
            JSONArray()
        }
        for (i in 0 until minOf(arr.length(), 20)) {
            val item = arr.optJSONObject(i) ?: continue
            val urlsJson = item.optJSONArray("urls") ?: continue
            val urls = (0 until minOf(urlsJson.length(), 6)).mapNotNull { urlsJson.optString(it, null) }.filter { it.length < 4096 }
            val http = urls.firstOrNull { isHttp(it) }
            if (http == null) {
                if (urls.any { it.startsWith("blob:") }) blobOnly++
                continue
            }
            if (!seen.add(http)) continue
            val isAudio = item.optString("tag") == "audio"
            media.add(Media(http, guessContentType(http, isAudio), isAudio, item.optDouble("time", 0.0).coerceAtLeast(0.0)))
        }

        // What the page downloaded comes after what is visible on the page.
        // The start time is unknown (0): the TV starts from the beginning.
        for (url in rankNetworkMedia(networkUrls)) {
            if (!seen.add(url)) continue
            val isAudio = isAudioUrl(url)
            media.add(Media(url, guessContentType(url, isAudio), isAudio, 0.0, fromNetwork = true))
        }
        return Result(media, blobOnly)
    }

    /**
     * The media URLs one tab's page has requested, in the order they were
     * first requested (oldest first), at most [limit]. WebView reports
     * requests on a background thread, so every access is synchronized. Kept
     * in memory only and cleared when a new page starts (or a single-page
     * site moves to another page); never logged and never saved.
     */
    class NetworkLog(private val limit: Int = MAX_RECORDED) {
        private val urls = LinkedHashSet<String>()

        fun record(url: String) {
            if (!isMediaUrl(url)) return
            synchronized(urls) {
                if (url in urls) return
                if (urls.size >= limit) {
                    // Full: forget the oldest entry, so the newest video (the
                    // one you just started) is always kept. Plain files go
                    // first (say, a page of preview clips): stream playlists
                    // are the better candidates. A plain file never pushes out
                    // a playlist; it would be offered after them anyway.
                    val oldest = urls.firstOrNull { !isStreamManifest(it) }
                        ?: if (isStreamManifest(url)) urls.first() else return
                    urls.remove(oldest)
                }
                urls.add(url)
            }
        }

        /** A copy, safe to use on any thread. */
        fun snapshot(): List<String> = synchronized(urls) { urls.toList() }

        fun clear() = synchronized(urls) { urls.clear() }
    }
}
