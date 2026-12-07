package io.github.harborbrowser.cast

import org.json.JSONArray

/**
 * Finds castable video/audio on a web page (same logic as the desktop app).
 *
 * The page's answer is untrusted input, so it is validated: only http(s)
 * URLs under 4 KB are kept. "blob:" URLs only exist inside the browser
 * (YouTube, Netflix), so they're counted to explain why they can't be cast.
 */
object MediaFinder {

    data class Media(val url: String, val contentType: String, val isAudio: Boolean, val time: Double)
    data class Result(val media: List<Media>, val blobOnly: Int)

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

    private val TYPES = listOf(
        Regex("\\.(mp4|m4v)($|\\?)", RegexOption.IGNORE_CASE) to "video/mp4",
        Regex("\\.webm($|\\?)", RegexOption.IGNORE_CASE) to "video/webm",
        Regex("\\.m3u8($|\\?)", RegexOption.IGNORE_CASE) to "application/x-mpegURL",
        Regex("\\.mpd($|\\?)", RegexOption.IGNORE_CASE) to "application/dash+xml",
        Regex("\\.mp3($|\\?)", RegexOption.IGNORE_CASE) to "audio/mpeg",
        Regex("\\.m4a($|\\?)", RegexOption.IGNORE_CASE) to "audio/mp4",
        Regex("\\.(ogg|oga)($|\\?)", RegexOption.IGNORE_CASE) to "audio/ogg",
    )

    fun guessContentType(url: String, isAudio: Boolean = false): String =
        TYPES.firstOrNull { it.first.containsMatchIn(url) }?.second ?: if (isAudio) "audio/mpeg" else "video/mp4"

    private fun isHttp(u: String) = u.startsWith("http://", true) || u.startsWith("https://", true)

    /**
     * @param json the page script's result, as returned by WebView.evaluateJavascript
     * @param pageUrl the tab's URL (it may itself be a direct video file)
     */
    fun parse(json: String?, pageUrl: String?): Result {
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
        return Result(media, blobOnly)
    }
}
