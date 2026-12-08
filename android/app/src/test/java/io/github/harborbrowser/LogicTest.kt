package io.github.harborbrowser

import io.github.harborbrowser.adblock.Blocklist
import io.github.harborbrowser.browser.UrlInput
import io.github.harborbrowser.cast.MediaFinder
import io.github.harborbrowser.vpn.WgConfigCheck
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UrlInputTest {
    @Test fun hostsUrlsAndSearches() {
        assertEquals("https://example.com", UrlInput.normalize("example.com"))
        assertEquals("https://example.com/a?b=1", UrlInput.normalize("https://example.com/a?b=1"))
        assertEquals("http://192.168.1.1", UrlInput.normalize("192.168.1.1"))
        assertEquals("http://localhost:3000", UrlInput.normalize("localhost:3000"))
        assertEquals(UrlInput.SEARCH_URL + "security%20plus%20ports", UrlInput.normalize("security plus ports"))
        assertEquals(UrlInput.HOME_URL, UrlInput.normalize("  "))
    }

    @Test fun dangerousSchemesNeverLoad() {
        for (evil in listOf("javascript:alert(1)", "file:///data/data/x", "content://contacts/1", "data:text/html,<h1>", "intent://x#Intent;end")) {
            assertTrue(evil, UrlInput.normalize(evil).startsWith(UrlInput.SEARCH_URL))
            assertFalse(evil, UrlInput.isNavigable(evil))
        }
        assertTrue(UrlInput.isNavigable("https://ok.org/"))
    }

    @Test fun userAgentLooksLikeChrome() {
        val wv = "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36"
        assertEquals(
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36",
            UrlInput.chromeUserAgent(wv),
        )
        // Already-clean strings are left alone
        val chrome = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
        assertEquals(chrome, UrlInput.chromeUserAgent(chrome))
    }

    @Test fun hostOfStripsWww() {
        assertEquals("news.org", UrlInput.hostOf("https://www.news.org/x"))
        assertEquals("", UrlInput.hostOf("not a url"))
    }
}

class BlocklistTest {
    private val list = Blocklist.parse(
        """
        # StevenBlack-style hosts file
        127.0.0.1 localhost
        0.0.0.0 0.0.0.0
        0.0.0.0 doubleclick.net
        0.0.0.0 ads.example.org   # trailing comment
        googlesyndication.com
        0.0.0.0 bad_domain!
        """.trimIndent(),
    )

    @Test fun parsesHostsFormat() {
        assertEquals(3, list.size)
    }

    @Test fun matchesSubdomains() {
        assertTrue(list.isBlocked("doubleclick.net"))
        assertTrue(list.isBlocked("securepubads.g.doubleclick.net"))
        assertTrue(list.isBlocked("PAGEAD2.GOOGLESYNDICATION.COM"))
        assertTrue(list.isBlocked("ads.example.org"))
    }

    @Test fun doesNotOverblock() {
        assertFalse(list.isBlocked("example.org")) // parent of a listed subdomain
        assertFalse(list.isBlocked("notdoubleclick.net"))
        assertFalse(list.isBlocked("localhost"))
        assertFalse(list.isBlocked("net"))
        assertFalse(list.isBlocked(null))
    }
}

class MediaFinderTest {
    @Test fun keepsHttpMediaAndFlagsBlobPlayers() {
        val json = """[
          {"tag":"video","urls":["https://cdn.org/movie.mp4"],"time":12.5},
          {"tag":"video","urls":["blob:https://yt.com/123"]},
          {"tag":"audio","urls":["https://cdn.org/song.mp3"]},
          {"tag":"video","urls":["https://cdn.org/movie.mp4"]},
          {"tag":"video","urls":["javascript:alert(1)"]},
          "garbage"
        ]"""
        val r = MediaFinder.parse(json, "https://site.org/watch")
        assertEquals(2, r.media.size)
        assertEquals("video/mp4", r.media[0].contentType)
        assertEquals(12.5, r.media[0].time, 0.001)
        assertEquals("audio/mpeg", r.media[1].contentType)
        assertEquals(1, r.blobOnly)
    }

    @Test fun pageItselfCanBeAVideo() {
        val r = MediaFinder.parse("null", "https://x.org/live.m3u8?t=1")
        assertEquals("application/x-mpegURL", r.media.single().contentType)
    }

    @Test fun malformedInputIsHarmless() {
        assertEquals(0, MediaFinder.parse("{not json", null).media.size)
    }
}

class WgConfigCheckTest {
    private val good = """
        [Interface]
        PrivateKey = yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=
        Address = 10.64.0.2/32
        DNS = 10.64.0.1

        [Peer]
        PublicKey = xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg=
        Endpoint = se1.provider.net:51820
        AllowedIPs = 0.0.0.0/0, ::/0
    """.trimIndent()

    @Test fun goodConfigHasNoWarnings() {
        val r = WgConfigCheck.check(good)
        assertEquals("se1.provider.net", r.endpointHost)
        assertFalse(r.isPlaceholder)
        assertTrue(r.routesAllTraffic)
        assertTrue(r.warnings.isEmpty())
    }

    @Test fun templateIsPlaceholder() {
        assertTrue(WgConfigCheck.check(WgConfigCheck.template("abc=")).isPlaceholder)
    }

    @Test fun warnsAboutLeaks() {
        val split = good.replace("AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 10.0.0.0/8").replace("DNS = 10.64.0.1\n", "")
        val r = WgConfigCheck.check(split)
        assertFalse(r.routesAllTraffic)
        assertEquals(2, r.warnings.size)
        val noV6 = WgConfigCheck.check(good.replace(", ::/0", ""))
        assertTrue(noV6.warnings.single().contains("IPv6"))
    }

    @Test fun ipv6Endpoint() {
        assertEquals("2001:db8::1", WgConfigCheck.endpointHost("Endpoint = [2001:db8::1]:51820"))
    }
}
