package io.github.harborbrowser.browser

/**
 * Pure rules for keeping tabs alive when Android takes resources away from
 * Harbor (unit-tested; TabManager does the Android side). While Harbor is in
 * the background, two things can happen:
 *
 *   - Android ends Harbor's whole process to free memory. When you come back,
 *     Android recreates the screen and hands back the state Harbor saved for
 *     it (TabManager.saveState / restoreState).
 *   - Android (or a crash) ends only the "renderer", the separate process that
 *     runs web pages. The affected tabs get fresh WebViews (TabManager.recoverTab).
 */
object TabRecovery {
    const val MAX_SAVED_TABS = 20
    const val MAX_URL_LENGTH = 4096
    const val MAX_TITLE_LENGTH = 200

    /**
     * Saved state travels to the system through a 1 MB channel that the whole
     * app shares; going over throws TransactionTooLargeException, which would
     * crash Harbor. Above this size Harbor saves addresses only, no history.
     */
    const val MAX_STATE_BYTES = 300_000

    /**
     * A URL a tab may reopen on its own: http(s) with a host, not absurdly
     * long, no spaces or control characters. Null otherwise.
     *
     * Why not UrlInput.isNavigable: it uses java.net.URI, which is stricter
     * than browsers and refuses real page addresses that WebView reports
     * as they are, such as "?filter[color]=red", "?tags=a|b", "a^b", "{id}" or a
     * second "#" in "#/route#section". Those tabs would reopen the previous
     * page instead. These addresses come from WebView, which has already
     * cleaned them up, and WebView checks them again when the tab reopens.
     * Security: only the scheme decides what loading can do, so it must be
     * exactly http:// or https:// (never javascript:, file:, data: ...).
     */
    fun reopenableUrl(url: String?): String? {
        if (url == null || url.length > MAX_URL_LENGTH) return null
        if (url.any { it <= ' ' || it == '\u007f' }) return null
        val start = when {
            url.startsWith("https://", ignoreCase = true) -> 8
            url.startsWith("http://", ignoreCase = true) -> 7
            else -> return null
        }
        val end = url.indexOfAny(charArrayOf('/', '?', '#', '\\'), start).let { if (it < 0) url.length else it }
        val host = url.substring(start, end).substringAfterLast('@').let {
            if (it.startsWith('[')) it else it.substringBefore(':') // [::1] is an IPv6 address
        }
        return url.takeIf { host.isNotEmpty() }
    }

    /** Titles come from web pages: no control characters, limited length. */
    fun cleanTitle(title: String?): String =
        title?.filter { it >= ' ' && it != '\u007f' }?.take(MAX_TITLE_LENGTH)?.ifBlank { null } ?: "New tab"

    /**
     * Which tabs to save when there are more than [max]: a run of neighbours
     * that prefers the newest tabs but always includes the one on screen
     * ([activeIndex], or -1 for none).
     */
    fun savedRange(count: Int, activeIndex: Int, max: Int = MAX_SAVED_TABS): IntRange {
        if (count <= 0 || max <= 0) return IntRange.EMPTY
        var start = maxOf(0, count - max)
        if (activeIndex in 0 until start) start = activeIndex
        return start until minOf(count, start + max)
    }

    enum class Recovery {
        /** Reopen the page that was showing. */
        RELOAD,
        /** The page keeps crashing: open the home page instead. */
        GO_HOME,
        /** Still crashing: load nothing until you open or return to the tab yourself. */
        WAIT_FOR_USER,
    }

    /**
     * Stops crash loops. Some pages crash the renderer every time they load;
     * reloading them forever would freeze the phone and drain the battery.
     * Up to [limit] deaths within [windowMs]: reload. One more: go home.
     * More than that: wait for the user.
     */
    class CrashLoopGuard(private val limit: Int = 3, private val windowMs: Long = 60_000L) {
        private val deaths = mutableListOf<Long>()

        /** [nowMs] must come from a clock that never goes backwards (SystemClock.elapsedRealtime). */
        fun onRendererGone(nowMs: Long): Recovery {
            deaths.removeAll { nowMs - it >= windowMs }
            deaths.add(nowMs)
            return when {
                deaths.size <= limit -> Recovery.RELOAD
                deaths.size == limit + 1 -> Recovery.GO_HOME
                else -> Recovery.WAIT_FOR_USER
            }
        }
    }
}
