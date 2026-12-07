package io.github.harborbrowser.adblock

/**
 * A set of ad/tracker domains with "suffix" matching:
 * if "doubleclick.net" is listed, "ad.g.doubleclick.net" is blocked too.
 *
 * The list format is the common "hosts file" format used by StevenBlack's
 * unified hosts list (one of the most widely used open blocklists):
 *
 *   0.0.0.0 doubleclick.net      <- blocked domain
 *   # comment                    <- ignored
 *
 * A plain "one domain per line" format is accepted too.
 */
class Blocklist private constructor(private val domains: HashSet<String>) {

    val size: Int get() = domains.size

    /** Is this host (or any parent domain of it) on the list? */
    fun isBlocked(host: String?): Boolean {
        if (host.isNullOrEmpty()) return false
        var h = host.lowercase().trimEnd('.')
        while (true) {
            if (h in domains) return true
            val dot = h.indexOf('.')
            if (dot < 0) return false
            h = h.substring(dot + 1)
            if (!h.contains('.')) return false // never match bare TLDs like "com"
        }
    }

    companion object {
        private val VALID = Regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
        private val IGNORED = setOf("localhost", "localhost.localdomain", "local", "broadcasthost", "ip6-localhost", "ip6-loopback", "0.0.0.0")

        fun parse(text: String): Blocklist = parse(text.lineSequence())

        fun parse(lines: Sequence<String>): Blocklist {
            val set = HashSet<String>(128_000)
            for (raw in lines) {
                val line = raw.substringBefore('#').trim()
                if (line.isEmpty()) continue
                val parts = line.split(Regex("\\s+"))
                // "0.0.0.0 domain" / "127.0.0.1 domain" or just "domain"
                val domain = (if (parts.size >= 2) parts[1] else parts[0]).lowercase()
                if (domain in IGNORED || !VALID.matches(domain)) continue
                set.add(domain)
            }
            return Blocklist(set)
        }

        val EMPTY = Blocklist(HashSet())
    }
}
