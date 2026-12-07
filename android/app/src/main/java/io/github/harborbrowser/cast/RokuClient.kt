package io.github.harborbrowser.cast

import android.content.Context
import android.net.wifi.WifiManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URL

/** Finds Roku devices on the Wi-Fi and sends them videos (see RokuProtocol). */
class RokuClient(private val context: Context) {

    /** Search the local network for Rokus for [timeoutMs]. */
    suspend fun discover(timeoutMs: Long = 3000): List<RokuProtocol.Device> = withContext(Dispatchers.IO) {
        val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        // Some phones filter multicast traffic to save battery; this lifts that briefly.
        val lock = wifi.createMulticastLock("harbor-roku").apply { setReferenceCounted(false) }
        val baseUrls = LinkedHashSet<String>()
        try {
            lock.acquire()
            DatagramSocket().use { socket ->
                val search = RokuProtocol.SEARCH.toByteArray()
                val group = InetAddress.getByName("239.255.255.250")
                repeat(2) { socket.send(DatagramPacket(search, search.size, group, 1900)) } // UDP can drop: ask twice
                val deadline = System.currentTimeMillis() + timeoutMs
                val buf = ByteArray(2048)
                while (true) {
                    val left = deadline - System.currentTimeMillis()
                    if (left <= 0) break
                    socket.soTimeout = left.toInt().coerceAtLeast(1)
                    val packet = DatagramPacket(buf, buf.size)
                    try {
                        socket.receive(packet)
                    } catch (e: SocketTimeoutException) {
                        break
                    }
                    val text = String(packet.data, 0, packet.length, Charsets.UTF_8)
                    val from = packet.address?.hostAddress ?: continue
                    RokuProtocol.baseUrlFromResponse(text, from)?.let { baseUrls.add(it) }
                }
            }
        } finally {
            if (lock.isHeld) lock.release()
        }
        baseUrls.map { base ->
            val name = try {
                RokuProtocol.deviceName(get(base + "query/device-info"))
            } catch (e: Exception) {
                "Roku"
            }
            RokuProtocol.Device(name, base)
        }
    }

    suspend fun play(device: RokuProtocol.Device, media: MediaFinder.Media, title: String) = withContext(Dispatchers.IO) {
        post(device.baseUrl + RokuProtocol.playPath(media.url, title, media.contentType, media.isAudio))
    }

    suspend fun press(device: RokuProtocol.Device, key: RokuProtocol.Key) = withContext(Dispatchers.IO) {
        post(device.baseUrl + key.path)
    }

    private fun open(url: String): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 4000
            readTimeout = 4000
            instanceFollowRedirects = false // a redirect could send us off the local network
            useCaches = false
        }

    private fun get(url: String): String {
        val conn = open(url)
        try {
            if (conn.responseCode != 200) error("HTTP ${conn.responseCode}")
            return conn.inputStream.bufferedReader().use { r ->
                val buf = CharArray(32 * 1024) // device-info is small; never read more than 32 KB
                val n = r.read(buf)
                if (n < 0) "" else String(buf, 0, n)
            }
        } finally {
            conn.disconnect()
        }
    }

    private fun post(url: String) {
        val conn = open(url)
        try {
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setFixedLengthStreamingMode(0)
            conn.outputStream.close()
            when (val code = conn.responseCode) {
                in 200..299 -> Unit
                401, 403 -> throw IllegalStateException(
                    "The Roku refused. On the Roku: Settings > System > Advanced system settings > " +
                        "Control by mobile apps > set it to Enabled.",
                )
                else -> throw IllegalStateException("The Roku answered with error $code")
            }
        } finally {
            conn.disconnect()
        }
    }
}
