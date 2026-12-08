package io.github.harborbrowser.browser

import java.net.URI
import java.net.URLEncoder

/**
 * Address-bar logic (same rules as the desktop app's url.js).
 *
 * Only http and https are ever loaded from the address bar. javascript:,
 * file:, content: and data: URLs are classic attack vectors (script
 * injection, reading app files, fake pages), so typing them becomes a search.
 */
object UrlInput {
    const val SEARCH_URL = "https://duckduckgo.com/?q="
    const val HOME_URL = "https://duckduckgo.com/"

    private val SCHEME = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")
    private val LOCALHOST = Regex("^localhost(:\\d+)?(/|$)", RegexOption.IGNORE_CASE)
    private val IPV4 = Regex("^\\d{1,3}(\\.\\d{1,3}){3}(:\\d+)?(/|$)")
    private val HOST = Regex("^[^/?#:\\s]+\\.[a-zA-Z]{2,}(:\\d+)?([/?#]|$)")
    private val LOCAL_NET = Regex("^(localhost|127\\.|10\\.|192\\.168\\.)", RegexOption.IGNORE_CASE)

    fun looksLikeHost(text: String): Boolean {
        if (text.any { it.isWhitespace() }) return false
        return LOCALHOST.containsMatchIn(text) || IPV4.containsMatchIn(text) || HOST.containsMatchIn(text)
    }

    fun search(text: String): String = SEARCH_URL + URLEncoder.encode(text, "UTF-8").replace("+", "%20")

    /** Always returns a URL that is safe to load. */
    fun normalize(raw: String?): String {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return HOME_URL

        if (SCHEME.containsMatchIn(text) && !looksLikeHost(text)) {
            return if (isNavigable(text)) text else search(text)
        }
        if (looksLikeHost(text)) {
            val scheme = if (LOCAL_NET.containsMatchIn(text)) "http://" else "https://"
            val candidate = scheme + text
            if (isNavigable(candidate)) return candidate
        }
        return search(text)
    }

    /** True for URLs a tab may load (links, redirects, address bar). */
    fun isNavigable(url: String): Boolean {
        return try {
            val uri = URI(url)
            val scheme = uri.scheme?.lowercase()
            (scheme == "http" || scheme == "https") && !uri.host.isNullOrEmpty()
        } catch (e: Exception) {
            false
        }
    }

    /**
     * Turn Android WebView's user agent into the matching Chrome for Android
     * one by removing the WebView-only markers ("; wv" and "Version/x.y").
     * The Chrome version number stays the real one.
     */
    fun chromeUserAgent(webViewUa: String): String =
        webViewUa.replace("; wv)", ")").replace(Regex(" Version/\\d+(\\.\\d+)*"), "")

    fun hostOf(url: String?): String {
        if (url == null) return ""
        return try {
            URI(url).host?.lowercase()?.removePrefix("www.").orEmpty()
        } catch (e: Exception) {
            ""
        }
    }
}
