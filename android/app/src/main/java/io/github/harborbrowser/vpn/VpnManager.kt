package io.github.harborbrowser.vpn

import android.content.Context
import com.wireguard.android.backend.BackendException
import com.wireguard.android.backend.GoBackend
import com.wireguard.android.backend.Tunnel
import com.wireguard.config.BadConfigException
import com.wireguard.config.Config
import com.wireguard.crypto.KeyPair
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.BufferedReader
import java.io.StringReader

/**
 * Whole-phone VPN using the official WireGuard library.
 *
 * Android's VpnService creates a virtual network interface ("tun"); Android
 * then routes the traffic of EVERY app into it. The WireGuard library
 * encrypts those packets and sends them to your VPN server over UDP.
 */
class VpnManager(private val context: Context, scope: CoroutineScope) {

    enum class Status { DOWN, CONNECTING, UP, ERROR }

    private val backend by lazy { GoBackend(context) }
    private val store = SecureStore(context)
    private val lock = Mutex()

    private val _status = MutableStateFlow(Status.DOWN)
    val status: StateFlow<Status> = _status
    @Volatile var lastError: String? = null
        private set

    private val tunnel = object : Tunnel {
        override fun getName() = TUNNEL_NAME
        override fun onStateChange(newState: Tunnel.State) {
            _status.value = if (newState == Tunnel.State.UP) Status.UP else Status.DOWN
        }
    }

    init {
        // If the tunnel was already running (e.g. app restarted), show that.
        scope.launch(Dispatchers.IO) {
            try {
                if (TUNNEL_NAME in backend.runningTunnelNames) _status.value = Status.UP
            } catch (e: Exception) {
                /* backend not available yet */
            }
        }
    }

    fun savedConfig(): String? = store.load()

    fun hasConfig(): Boolean = savedConfig() != null

    /** Parse with the official WireGuard parser. Throws with a readable message. */
    fun parse(text: String): Config = try {
        Config.parse(BufferedReader(StringReader(text)))
    } catch (e: BadConfigException) {
        throw IllegalArgumentException("Config problem in [${e.section}] ${e.location}: ${e.reason}${e.text?.let { " ($it)" } ?: ""}")
    }

    /** Validate and store (encrypted). Returns warnings to show. */
    fun save(text: String): WgConfigCheck.Report {
        val report = WgConfigCheck.check(text)
        require(!report.isPlaceholder) {
            "This is still the placeholder. Fill in your VPN server's PublicKey and Endpoint from your provider."
        }
        parse(text)
        store.save(text)
        return report
    }

    fun forget() {
        store.clear()
    }

    /** Your public key: give it to a self-hosted WireGuard server. */
    fun publicKey(): String? = savedConfig()?.let {
        try {
            parse(it).getInterface().keyPair.publicKey.toBase64()
        } catch (e: Exception) {
            null
        }
    }

    fun summary(): String? = savedConfig()?.let {
        try {
            val cfg = parse(it)
            val iface = cfg.getInterface()
            val peer = cfg.peers.firstOrNull()
            buildString {
                append("Server: ").append(peer?.endpoint?.orElse(null)?.toString() ?: "–")
                append("\nYour VPN address: ").append(iface.addresses.joinToString())
                append("\nDNS: ").append(iface.dnsServers.joinToString { a -> a.hostAddress ?: "" }.ifEmpty { "not set" })
            }
        } catch (e: Exception) {
            "Saved config can't be read: ${e.message}"
        }
    }

    /** Connect using the saved config. VpnService permission must be granted first. */
    suspend fun connect() = withContext(Dispatchers.IO) {
        lock.withLock {
            val text = savedConfig() ?: throw IllegalStateException("No VPN set up yet")
            val config = parse(text)
            _status.value = Status.CONNECTING
            lastError = null
            try {
                backend.setState(tunnel, Tunnel.State.UP, config)
                _status.value = Status.UP
            } catch (e: Exception) {
                _status.value = Status.ERROR
                lastError = describe(e)
                throw IllegalStateException(lastError, e)
            }
        }
    }

    suspend fun disconnect() = withContext(Dispatchers.IO) {
        lock.withLock {
            try {
                backend.setState(tunnel, Tunnel.State.DOWN, null)
            } finally {
                _status.value = Status.DOWN
            }
        }
    }

    /** Bytes received / sent through the tunnel, or null when it's down. */
    fun traffic(): Pair<Long, Long>? = try {
        if (_status.value != Status.UP) null else backend.getStatistics(tunnel).let { it.totalRx() to it.totalTx() }
    } catch (e: Exception) {
        null
    }

    private fun describe(e: Exception): String = when (e) {
        is BackendException -> when (e.reason) {
            BackendException.Reason.VPN_NOT_AUTHORIZED -> "Android hasn't allowed Harbor to create a VPN yet."
            BackendException.Reason.UNABLE_TO_START_VPN -> "Android couldn't start the VPN. Another VPN app may be active."
            BackendException.Reason.TUN_CREATION_ERROR -> "Couldn't create the VPN network interface."
            BackendException.Reason.GO_ACTIVATION_ERROR_CODE -> "WireGuard couldn't start with this config."
            else -> "VPN error: ${e.reason}"
        }
        else -> e.message ?: e.javaClass.simpleName
    }

    companion object {
        const val TUNNEL_NAME = "harbor"

        /** A fresh Curve25519 key pair (the private key never leaves the phone). */
        fun newPrivateKey(): String = KeyPair().privateKey.toBase64()
    }
}
