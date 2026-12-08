package io.github.harborbrowser

import io.github.harborbrowser.browser.TabRecovery
import io.github.harborbrowser.browser.TabRecovery.Recovery
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Bringing tabs back after Android ends Harbor or a page's renderer in the background. */
class TabRecoveryTest {

    @Test fun onlyWebAddressesAreReopened() {
        assertEquals("https://news.org/a?b=1", TabRecovery.reopenableUrl("https://news.org/a?b=1"))
        for (bad in listOf(
            null, "", "about:blank", "data:text/html,hi", "javascript:alert(1)", "file:///data/x",
            "https://x.org/" + "a".repeat(4096),
            "javascript://x.org/%0aalert(1)", "ftp://x.org/", "http:/x.org/", "https://", "https:///a",
            "https://:443/", "https://user@/a", " https://x.org/", "https://x.org/a b", "https://x.org/\n",
            "content://x.org/", "intent://x.org/#Intent;end",
        )) {
            assertNull(bad, TabRecovery.reopenableUrl(bad))
        }
    }

    @Test fun realPageAddressesThatJavaUriRefusesAreReopened() {
        // WebView reports these characters as they are; java.net.URI refuses them.
        for (url in listOf(
            "https://news.example/a?tags=x|y",
            "https://a.org/a|b",
            "https://a.org/?x={1}",
            "https://a.org/?x=a^b",
            "https://a.org/?x=a`b",
            "https://shop.example/list?filter[color]=red",
            "https://app.example/#/route#section",
            "https://a.org/?q=100%",
            "HTTP://A.ORG/",
            "http://[::1]:8080/a",
            "https://user@a.org:8443/a",
        )) {
            assertEquals(url, TabRecovery.reopenableUrl(url))
        }
    }

    @Test fun titlesAreCleaned() {
        assertEquals("News", TabRecovery.cleanTitle("News"))
        assertEquals("ab", TabRecovery.cleanTitle("a\u0000\nb"))
        assertEquals("New tab", TabRecovery.cleanTitle(null))
        assertEquals("New tab", TabRecovery.cleanTitle("   "))
        assertEquals(200, TabRecovery.cleanTitle("x".repeat(1000)).length)
    }

    @Test fun savesTheNewestTabsAndAlwaysTheActiveOne() {
        assertEquals(0 until 5, TabRecovery.savedRange(5, 2))
        assertEquals(10 until 30, TabRecovery.savedRange(30, 25))
        assertEquals(3 until 23, TabRecovery.savedRange(30, 3))
        assertEquals(0 until 20, TabRecovery.savedRange(30, 0))
        assertEquals(10 until 30, TabRecovery.savedRange(30, -1)) // no active tab
        assertTrue(TabRecovery.savedRange(0, -1).isEmpty())
    }

    @Test fun crashLoopsAreStopped() {
        val guard = TabRecovery.CrashLoopGuard()
        assertEquals(Recovery.RELOAD, guard.onRendererGone(0))
        assertEquals(Recovery.RELOAD, guard.onRendererGone(1_000))
        assertEquals(Recovery.RELOAD, guard.onRendererGone(2_000))
        assertEquals(Recovery.GO_HOME, guard.onRendererGone(3_000))
        assertEquals(Recovery.WAIT_FOR_USER, guard.onRendererGone(4_000))
        assertEquals(Recovery.WAIT_FOR_USER, guard.onRendererGone(5_000))
        // Over a minute after the last one: a fresh start.
        assertEquals(Recovery.RELOAD, guard.onRendererGone(70_000))
    }

    @Test fun occasionalDeathsAlwaysReload() {
        val guard = TabRecovery.CrashLoopGuard()
        for (i in 0 until 10) assertEquals(Recovery.RELOAD, guard.onRendererGone(i * 30_000L))
    }
}
