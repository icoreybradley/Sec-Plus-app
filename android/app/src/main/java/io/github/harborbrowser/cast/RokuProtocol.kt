package io.github.harborbrowser.cast

import java.net.URI
import java.net.URLEncoder

/**
 * Roku's "External Control Protocol" (ECP): pure helpers, unit-tested.
 *
 * How casting to a Roku works:
 *   1. Discovery: we send an SSDP "M-SEARCH" for "roku:ecp" to the local
 *      network. Each Roku answers with LOCATION: http://<its-ip>:8060/
 *   2. Its name comes from GET /query/device-info (XML).
 *   3. Play: POST /input/15985?t=v&u=<video url>&videoName=..&videoFormat=..
 *      sends the link to Roku's built-in "Play on Roku" player, which then
 *      downloads the video itself. (Same request Home Assistant uses.)
 *   4. Remote buttons: POST /keypress/Play (toggles play/pause), /keypress/Home.
 *
 * Security notes:
 *   - ECP is plain HTTP with no password: anything on your Wi-Fi can control
 *     a Roku. That's why newer Rokus have "Control by mobile apps" in
 *     Settings, which must be enabled for this to work.
 *   - Discovery answers are untrusted: we only accept private LAN addresses,
 *     and the LOCATION must point back at the device that answered.
 */
object RokuProtocol {
    const val PORT = 8060

    const val SEARCH =
        "M-SEARCH * HTTP/1.1\r\n" +
            "HOST: 239.255.255.250:1900\r\n" +
            "MAN: \"ssdp:discover\"\r\n" +
            "MX: 2\r\n" +
            "ST: roku:ecp\r\n\r\n"

    data class Device(val name: String, val baseUrl: String)

    fun isPrivateIpv4(ip: String): Boolean {
        val p = ip.split('.').mapNotNull { it.toIntOrNull() }
        if (p.size != 4 || p.any { it !in 0..255 }) return false
        return p[0] == 10 || (p[0] == 172 && p[1] in 16..31) || (p[0] == 192 && p[1] == 168) || (p[0] == 169 && p[1] == 254)
    }

    /**
     * From an SSDP answer, return the Roku's base URL ("http://ip:8060/"),
     * or null if it isn't a Roku or doesn't pass the safety checks.
     */
    fun baseUrlFromResponse(response: String, fromIp: String): String? {
        val lines = response.lineSequence().map { it.trim() }.toList()
        val isRoku = lines.any { it.startsWith("ST:", true) && it.substringAfter(':').trim().equals("roku:ecp", true) } ||
            lines.any { it.startsWith("USN:", true) && it.contains("roku:ecp", true) }
        if (!isRoku) return null
        val location = lines.firstOrNull { it.startsWith("LOCATION:", true) }?.substringAfter(':')?.trim() ?: return null
        return try {
            val uri = URI(location)
            val host = uri.host ?: return null
            if (uri.scheme != "http" || host != fromIp || !isPrivateIpv4(host)) return null
            val port = if (uri.port == -1) 80 else uri.port
            if (port !in 1..65535) return null
            "http://$host:$port/"
        } catch (e: Exception) {
            null
        }
    }

    private fun tag(xml: String, name: String): String? =
        Regex("<$name>([^<]{1,200})</$name>").find(xml)?.groupValues?.get(1)?.trim()?.takeIf { it.isNotEmpty() }

    /** The name you gave the Roku, or the best fallback. Cleaned for display. */
    fun deviceName(deviceInfoXml: String): String {
        val raw = tag(deviceInfoXml, "user-device-name")
            ?: tag(deviceInfoXml, "friendly-device-name")
            ?: tag(deviceInfoXml, "default-device-name")
            ?: tag(deviceInfoXml, "model-name")
            ?: "Roku"
        return unescape(raw).filter { it >= ' ' && it != '\u007f' }.take(80).ifBlank { "Roku" }
    }

    private fun unescape(s: String) = s
        .replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")

    /** Roku's "Play on Roku" format names. */
    fun format(contentType: String, url: String): String = when {
        contentType.contains("mpegurl", true) || url.contains(".m3u8", true) -> "hls"
        contentType.contains("dash", true) || url.contains(".mpd", true) -> "dash"
        url.contains(".mkv", true) -> "mkv"
        url.contains(".mov", true) -> "mov"
        url.contains(".m4v", true) -> "m4v"
        contentType == "audio/mpeg" -> "mp3"
        contentType == "audio/mp4" -> "m4a"
        contentType.startsWith("audio/") -> "mp3"
        else -> "mp4"
    }

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    /** Path + query for the play request (relative to the base URL). */
    fun playPath(url: String, title: String, contentType: String, isAudio: Boolean): String {
        require(url.startsWith("http://") || url.startsWith("https://")) { "Only web links can be cast" }
        val name = title.ifBlank { "Harbor" }.take(120)
        val fmt = format(contentType, url)
        return if (isAudio) {
            "input/15985?t=a&u=${enc(url)}&songName=${enc(name)}&songFormat=${enc(fmt)}"
        } else {
            "input/15985?t=v&u=${enc(url)}&videoName=${enc(name)}&videoFormat=${enc(fmt)}"
        }
    }

    /** Remote-control buttons we use. Only these can be sent. */
    enum class Key(val path: String) { PLAY_PAUSE("keypress/Play"), HOME("keypress/Home") }
}
