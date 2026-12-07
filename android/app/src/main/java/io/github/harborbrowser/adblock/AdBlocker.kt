package io.github.harborbrowser.adblock

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicInteger

/**
 * Ad & tracker blocking for the browser.
 *
 * List sources, in order of preference:
 *   1. a list you downloaded with "Update list" (files/blocklist.txt)
 *   2. the full list bundled at build time (assets/blocklist.txt)
 *   3. a small built-in list (assets/blocklist-basic.txt)
 */
class AdBlocker(private val context: Context) {

    @Volatile var list: Blocklist = Blocklist.EMPTY
        private set
    @Volatile var source: String = "Loading…"
        private set
    private val total = AtomicInteger(0)
    val totalBlocked: Int get() = total.get()

    private val prefs = context.getSharedPreferences("adblock", Context.MODE_PRIVATE)
    private val updatedFile get() = File(context.filesDir, "blocklist.txt")

    var enabled: Boolean
        get() = prefs.getBoolean("enabled", true)
        set(value) = prefs.edit().putBoolean("enabled", value).apply()

    private val allowlist: Set<String>
        get() = prefs.getStringSet("allowlist", emptySet()) ?: emptySet()

    fun isSiteAllowed(host: String): Boolean =
        host.isNotEmpty() && allowlist.any { host == it || host.endsWith(".$it") }

    fun setSiteAllowed(host: String, allowed: Boolean) {
        if (host.isEmpty()) return
        val next = allowlist.toMutableSet()
        if (allowed) next.add(host) else next.remove(host)
        prefs.edit().putStringSet("allowlist", next).apply()
    }

    /** Called on a background thread for every sub-request of a page. */
    fun shouldBlock(pageHost: String, requestHost: String): Boolean =
        enabled && !isSiteAllowed(pageHost) && list.isBlocked(requestHost)

    fun shouldHideOn(pageHost: String): Boolean = enabled && !isSiteAllowed(pageHost)

    fun recordBlocked() {
        total.incrementAndGet()
    }

    fun loadAsync(scope: CoroutineScope) = scope.launch(Dispatchers.IO) { load() }

    private fun load() {
        try {
            if (updatedFile.exists()) {
                list = updatedFile.bufferedReader().useLines { Blocklist.parse(it) }
                source = "Updated list"
                return
            }
        } catch (e: Exception) {
            updatedFile.delete()
        }
        for ((name, label) in listOf("blocklist.txt" to "Full list", "blocklist-basic.txt" to "Basic list")) {
            try {
                list = context.assets.open(name).bufferedReader().useLines { Blocklist.parse(it) }
                source = label
                return
            } catch (e: Exception) {
                /* try the next one */
            }
        }
    }

    /** Download the latest list over HTTPS. Returns the number of domains. */
    suspend fun update(): Int = withContext(Dispatchers.IO) {
        val conn = URL(UPDATE_URL).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        conn.instanceFollowRedirects = false // a redirect could send us anywhere
        try {
            if (conn.responseCode != 200) error("Server answered ${conn.responseCode}")
            val text = conn.inputStream.bufferedReader().use { reader ->
                val sb = StringBuilder()
                val buf = CharArray(64 * 1024)
                while (true) {
                    val n = reader.read(buf)
                    if (n < 0) break
                    sb.append(buf, 0, n)
                    if (sb.length > MAX_BYTES) error("List is unexpectedly large")
                }
                sb.toString()
            }
            val parsed = Blocklist.parse(text)
            // Sanity check: a tiny list means something went wrong (or was tampered with).
            if (parsed.size < 10_000) error("Downloaded list looks wrong (${parsed.size} domains)")
            val tmp = File(context.filesDir, "blocklist.txt.tmp")
            tmp.writeText(text)
            if (!tmp.renameTo(updatedFile)) error("Couldn't save the list")
            list = parsed
            source = "Updated list"
            parsed.size
        } finally {
            conn.disconnect()
        }
    }

    companion object {
        // StevenBlack's unified hosts (ads + malware), MIT licensed, ~80k domains.
        const val UPDATE_URL = "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts"
        private const val MAX_BYTES = 20 * 1024 * 1024

        /** Hides the empty boxes ads leave behind. Conservative selectors to avoid breaking sites. */
        const val COSMETIC_JS = """(function(){ if (document.getElementById('harbor-hide')) return;
          var s=document.createElement('style'); s.id='harbor-hide';
          s.textContent='ins.adsbygoogle,.adsbygoogle,[id^="google_ads_iframe"],[id^="div-gpt-ad"],iframe[src*="doubleclick.net"],iframe[src*="googlesyndication.com"],.ad-slot,.ad-banner,.advertisement{display:none!important}';
          (document.head||document.documentElement).appendChild(s); })()"""
    }
}
