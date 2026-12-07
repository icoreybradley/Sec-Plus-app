package io.github.harborbrowser.vpn

/**
 * Quick checks on a WireGuard config before handing it to the official
 * parser. Pure Kotlin so it can be unit-tested.
 *
 * A WireGuard config looks like:
 *
 *   [Interface]
 *   PrivateKey = <your secret key>      <- never leaves this phone
 *   Address    = 10.64.0.2/32           <- your address inside the VPN
 *   DNS        = 10.64.0.1              <- DNS server inside the VPN (no DNS leaks)
 *
 *   [Peer]
 *   PublicKey  = <the server's public key>
 *   Endpoint   = vpn.provider.net:51820 <- the VPN server
 *   AllowedIPs = 0.0.0.0/0, ::/0        <- send ALL traffic through the VPN
 */
object WgConfigCheck {
    const val PLACEHOLDER_HOST = "vpn.example.com"

    private val ENDPOINT = Regex("^\\s*Endpoint\\s*=\\s*(\\S+)\\s*$", setOf(RegexOption.MULTILINE, RegexOption.IGNORE_CASE))
    private val ALLOWED = Regex("^\\s*AllowedIPs\\s*=\\s*(.+)$", setOf(RegexOption.MULTILINE, RegexOption.IGNORE_CASE))
    private val DNS = Regex("^\\s*DNS\\s*=", setOf(RegexOption.MULTILINE, RegexOption.IGNORE_CASE))
    private val PUBKEY = Regex("^\\s*PublicKey\\s*=\\s*(\\S+)\\s*$", setOf(RegexOption.MULTILINE, RegexOption.IGNORE_CASE))

    data class Report(
        val endpointHost: String?,
        val isPlaceholder: Boolean,
        val routesAllTraffic: Boolean,
        val hasDns: Boolean,
        val warnings: List<String>,
    )

    fun endpointHost(config: String): String? {
        val ep = ENDPOINT.find(config)?.groupValues?.get(1) ?: return null
        return if (ep.startsWith("[")) ep.substringAfter("[").substringBefore("]") else ep.substringBeforeLast(":")
    }

    fun check(config: String): Report {
        val host = endpointHost(config)
        val placeholder = host == null ||
            host.equals(PLACEHOLDER_HOST, true) ||
            host.endsWith(".example.com", true) ||
            PUBKEY.find(config)?.groupValues?.get(1)?.startsWith("<") == true

        val allowed = ALLOWED.findAll(config).flatMap { it.groupValues[1].split(',') }.map { it.trim() }.toSet()
        val allTraffic = "0.0.0.0/0" in allowed
        val hasDns = DNS.containsMatchIn(config)

        val warnings = buildList {
            if (!allTraffic) add("This config only sends some traffic through the VPN (AllowedIPs isn't 0.0.0.0/0). Other traffic uses your normal connection.")
            if (allTraffic && "::/0" !in allowed) add("IPv6 traffic isn't routed through the VPN (add ::/0 to AllowedIPs) and could leak on IPv6 networks.")
            if (!hasDns) add("No DNS server set: your DNS lookups may go to your normal provider. Add a DNS line from your VPN provider.")
        }
        return Report(host, placeholder, allTraffic, hasDns, warnings)
    }

    /** Starting template shown when no config is saved yet. */
    fun template(privateKey: String): String = """
        [Interface]
        PrivateKey = $privateKey
        Address = 10.64.0.2/32
        DNS = 10.64.0.1

        [Peer]
        PublicKey = <paste your VPN server's public key>
        Endpoint = $PLACEHOLDER_HOST:51820
        AllowedIPs = 0.0.0.0/0, ::/0
    """.trimIndent() + "\n"
}
