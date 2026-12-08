package io.github.harborbrowser

import io.github.harborbrowser.cast.MediaFinder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Video found in a page's network traffic (embedded players, streaming players). */
class MediaNetworkTest {

    @Test fun recognisesMediaFilesAndPlaylists() {
        for (url in listOf(
            "https://cdn.org/live/master.m3u8",
            "https://cdn.org/live/master.m3u8?token=abc&exp=1",
            "https://cdn.org/dash/manifest.MPD",
            "http://cdn.org/v/Movie.MP4#t=10",
            "HTTPS://CDN.ORG/A.M3U8",
            "https://cdn.org/a.m4v",
            "https://cdn.org/a.webm",
            "https://cdn.org/a.mov",
            "https://cdn.org/a.mkv",
            "https://cdn.org/a.mp3",
            "https://cdn.org/a.m4a",
            "https://cdn.org/a.ogg",
            "https://cdn.org/a.oga?x=1",
            "https://cdn.org:8443/path.with.dots/a.mp4",
        )) {
            assertTrue(url, MediaFinder.isMediaUrl(url))
        }
    }

    @Test fun refusesEverythingElse() {
        for (url in listOf(
            // stream pieces and subtitles: a TV needs the playlist instead
            "https://cdn.org/seg-00001.ts",
            "https://cdn.org/chunk-1.m4s",
            "https://cdn.org/subs.vtt",
            "https://cdn.org/player.js",
            "https://cdn.org/page.html",
            // the extension must be on the path, not in the query or fragment
            "https://cdn.org/watch?file=movie.mp4",
            "https://cdn.org/watch#movie.mp4",
            "https://cdn.org?x=/a.mp4",
            "https://cdn.org/movie.mp4/",
            "https://cdn.org/movie.",
            "https://cdn.org",
            "https:///a.mp4",
            // only http(s)
            "javascript:alert('x.mp4')",
            "blob:https://site.org/1234.mp4",
            "data:video/mp4;base64,AAAA/a.mp4",
            "file:///sdcard/a.mp4",
            "ftp://cdn.org/a.mp4",
            "content://media/a.mp4",
            // spaces and control characters never appear in real request URLs
            "https://cdn.org/a b.mp4",
            "https://cdn.org/a\n.mp4",
            "",
        )) {
            assertFalse(url, MediaFinder.isMediaUrl(url))
        }
    }

    @Test fun lengthLimitIs4096() {
        val prefix = "https://c.org/"
        val exactly = prefix + "a".repeat(4096 - prefix.length - 4) + ".mp4"
        assertEquals(4096, exactly.length)
        assertTrue(MediaFinder.isMediaUrl(exactly))
        assertFalse(MediaFinder.isMediaUrl(prefix + "a" + exactly.removePrefix(prefix)))
    }

    @Test fun playlistsComeFirstWithoutDuplicates() {
        val ranked = MediaFinder.rankNetworkMedia(
            listOf(
                "https://cdn.org/preview.mp4",
                "https://cdn.org/master.m3u8",
                "https://cdn.org/preview.mp4",
                "https://cdn.org/player.js",
                "javascript:alert(1)",
                "https://cdn.org/dash.mpd",
                "https://cdn.org/master.m3u8",
                "https://cdn.org/song.mp3",
            ),
        )
        // dash.mpd is in master.m3u8's folder: part of the same video, after it.
        // Plain files: newest first.
        assertEquals(
            listOf("https://cdn.org/master.m3u8", "https://cdn.org/dash.mpd", "https://cdn.org/song.mp3", "https://cdn.org/preview.mp4"),
            ranked,
        )
    }

    @Test fun rankingIsCappedAtTen() {
        val many = (1..25).map { "https://cdn.org/clip$it.mp4" } + "https://cdn.org/live.m3u8"
        val ranked = MediaFinder.rankNetworkMedia(many)
        assertEquals(10, ranked.size)
        assertEquals("https://cdn.org/live.m3u8", ranked[0])
        assertEquals("https://cdn.org/clip25.mp4", ranked[1])
        assertEquals("https://cdn.org/clip17.mp4", ranked[9])
    }

    @Test fun newestVideoComesFirst() {
        // An ad (or preview) played before the real video: the real one is offered.
        val afterAd = MediaFinder.rankNetworkMedia(
            listOf(
                "https://ads.example/preroll/master.m3u8",
                "https://ads.example/preroll/720/index.m3u8",
                "https://cdn.example/videoA/master.m3u8",
                "https://cdn.example/videoA/720/index.m3u8",
            ),
        )
        assertEquals("https://cdn.example/videoA/master.m3u8", afterAd[0])
        assertEquals("https://ads.example/preroll/master.m3u8", afterAd[1])
        // A single-page site switched videos (same site, other folder).
        val switched = MediaFinder.rankNetworkMedia(
            listOf("https://cdn.example/videoA/master.m3u8", "https://cdn.example/videoB/master.m3u8"),
        )
        assertEquals("https://cdn.example/videoB/master.m3u8", switched[0])
        // A plain-file ad before the real file.
        assertEquals(
            "https://cdn.example/movie.mp4",
            MediaFinder.rankNetworkMedia(listOf("https://ads.example/ad.mp4", "https://cdn.example/movie.mp4"))[0],
        )
    }

    @Test fun mainPlaylistBeatsItsQualityAudioAndSubtitleParts() {
        // These arrive after the main playlist. Casting one of them would give
        // the TV a single quality, or sound or subtitles only.
        val ranked = MediaFinder.rankNetworkMedia(
            listOf(
                "https://cdn.example/v/1/master.m3u8?sig=a",
                "https://cdn.example/v/1/1080p/index.m3u8",
                "https://cdn.example/v/1/audio_eng.m3u8",
                "https://cdn.example/v/1/subs/eng.m3u8",
                "https://cdn.example/v/1/1080p/index.m3u8?_HLS_msn=5",
            ),
        )
        assertEquals("https://cdn.example/v/1/master.m3u8?sig=a", ranked[0])
        assertEquals(5, ranked.size)
        // "/v/1/" is not a parent folder of "/v/10/": that's another video, and newer.
        val other = MediaFinder.rankNetworkMedia(
            listOf("https://cdn.example/v/1/master.m3u8", "https://cdn.example/v/10/master.m3u8"),
        )
        assertEquals("https://cdn.example/v/10/master.m3u8", other[0])
        // Same for a host name that only starts like another one.
        val otherHost = MediaFinder.rankNetworkMedia(
            listOf("https://cdn.example/master.m3u8", "https://cdn.example.evil/x/master.m3u8"),
        )
        assertEquals("https://cdn.example.evil/x/master.m3u8", otherHost[0])
    }

    @Test fun pageResultsFirstThenTrafficWithoutRepeats() {
        val json = """[{"tag":"video","urls":["https://cdn.org/movie.mp4"],"time":3}]"""
        val r = MediaFinder.parse(
            json,
            "https://site.org/watch",
            listOf(
                "https://cdn.org/movie.mp4", // the same file the page shows: not repeated
                "https://cdn.org/movie-hd.mp4",
                "https://cdn.org/live.m3u8",
            ),
        )
        assertEquals(
            listOf("https://cdn.org/movie.mp4", "https://cdn.org/live.m3u8", "https://cdn.org/movie-hd.mp4"),
            r.media.map { it.url },
        )
        assertFalse(r.media[0].fromNetwork)
        assertEquals(3.0, r.media[0].time, 0.001)
        assertTrue(r.media[1].fromNetwork)
        assertTrue(r.media[2].fromNetwork)
        assertEquals("application/x-mpegURL", r.media[1].contentType)
        assertEquals("video/mp4", r.media[2].contentType)
        assertEquals(0.0, r.media[1].time, 0.0)
    }

    @Test fun blobPlayerIsFoundThroughItsTraffic() {
        val json = """[{"tag":"video","urls":["blob:https://site.org/abc"]}]"""
        val r = MediaFinder.parse(json, "https://site.org/watch", listOf("https://cdn.org/hls/master.m3u8?sig=1"))
        assertEquals(1, r.blobOnly)
        val m = r.media.single()
        assertEquals("https://cdn.org/hls/master.m3u8?sig=1", m.url)
        assertTrue(m.fromNetwork)
        assertFalse(m.isAudio)
        assertEquals("application/x-mpegURL", m.contentType)
    }

    @Test fun audioAndDashFromTraffic() {
        val r = MediaFinder.parse("[]", null, listOf("https://cdn.org/ep1.M4A?x=1", "https://cdn.org/s.mpd"))
        assertEquals("https://cdn.org/s.mpd", r.media[0].url)
        assertEquals("application/dash+xml", r.media[0].contentType)
        assertFalse(r.media[0].isAudio)
        assertTrue(r.media[1].isAudio)
        assertEquals("audio/mp4", r.media[1].contentType)
    }

    @Test fun trafficIsValidatedToo() {
        val r = MediaFinder.parse(null, null, listOf("javascript:alert(1)//.mp4", "https://cdn.org/seg1.ts", "blob:https://x.org/1"))
        assertTrue(r.media.isEmpty())
    }

    @Test fun contentTypeFollowsThePathNotTheQuery() {
        assertEquals("application/x-mpegURL", MediaFinder.guessContentType("https://cdn.org/master.m3u8?fallback=low.mp4"))
        assertEquals("video/mp4", MediaFinder.guessContentType("https://cdn.org/stream?id=1"))
        assertEquals("audio/mpeg", MediaFinder.guessContentType("https://cdn.org/stream?id=1", isAudio = true))
    }

    @Test fun networkLogKeepsMediaOnlyOnce() {
        val log = MediaFinder.NetworkLog()
        log.record("https://cdn.org/app.js")
        log.record("https://cdn.org/a.mp4")
        log.record("https://cdn.org/a.mp4")
        log.record("blob:https://cdn.org/a.mp4")
        val before = log.snapshot()
        assertEquals(listOf("https://cdn.org/a.mp4"), before)
        log.record("https://cdn.org/b.mp4")
        assertEquals(1, before.size) // a snapshot is a copy
        log.clear()
        assertTrue(log.snapshot().isEmpty())
    }

    @Test fun networkLogIsCappedAndKeepsTheNewest() {
        val log = MediaFinder.NetworkLog()
        for (i in 1..40) log.record("https://cdn.org/clip$i.mp4")
        assertEquals(30, log.snapshot().size)
        assertEquals("https://cdn.org/clip11.mp4", log.snapshot().first())
        assertEquals("https://cdn.org/clip40.mp4", log.snapshot().last())
        log.record("https://cdn.org/live.m3u8")
        val s = log.snapshot()
        assertEquals(30, s.size)
        assertTrue("https://cdn.org/live.m3u8" in s)
        assertFalse("https://cdn.org/clip11.mp4" in s)
        assertEquals("https://cdn.org/live.m3u8", MediaFinder.rankNetworkMedia(s).first())
        // More plain files push out plain files, never the playlist.
        for (i in 41..100) log.record("https://cdn.org/clip$i.mp4")
        assertTrue("https://cdn.org/live.m3u8" in log.snapshot())
    }

    @Test fun networkLogFullOfPlaylistsStillTakesANewVideo() {
        val log = MediaFinder.NetworkLog()
        // A live stream asks for its playlist again and again, each time with
        // a different address.
        for (i in 1..30) log.record("https://live.example/ch1/v.m3u8?_HLS_msn=$i")
        log.record("https://cdn.example/videoNew/master.m3u8")
        val s = log.snapshot()
        assertEquals(30, s.size)
        assertTrue("https://cdn.example/videoNew/master.m3u8" in s)
        assertFalse("https://live.example/ch1/v.m3u8?_HLS_msn=1" in s)
        assertEquals("https://cdn.example/videoNew/master.m3u8", MediaFinder.rankNetworkMedia(s).first())
        // A plain file is not worth a playlist's place.
        log.record("https://cdn.example/clip.mp4")
        assertFalse("https://cdn.example/clip.mp4" in log.snapshot())
    }

    @Test fun pageAddressIgnoresQueryAndFragment() {
        assertEquals("https://v.example/watch", MediaFinder.pageAddress("https://v.example/watch?v=1#t=30"))
        assertEquals("https://v.example/watch", MediaFinder.pageAddress("https://v.example/watch#a?b"))
        assertEquals("", MediaFinder.pageAddress(null))
    }

    @Test fun displayNamesShowTheRealSite() {
        assertEquals("master.m3u8", MediaFinder.fileName("https://cdn.example/v/master.m3u8?sig=1#x"))
        assertEquals("cdn.example", MediaFinder.siteOf("https://cdn.example/v/master.m3u8"))
        assertEquals("cdn.example", MediaFinder.siteOf("https://User:pw@CDN.example:8443/a.mp4"))
        // The part before "@" is not the site.
        assertEquals("evil.example", MediaFinder.siteOf("https://netflix.com@evil.example/a.mp4"))
        assertEquals("[::1]", MediaFinder.siteOf("http://[::1]:8080/a.mp4"))
        assertEquals("", MediaFinder.siteOf("not a url"))
        // Long names keep their end: that is the part that says who owns them.
        val long = MediaFinder.siteOf("https://www.netflix.com." + "a".repeat(80) + ".evil.example/a.mp4")
        assertEquals(60, long.length)
        assertTrue(long, long.startsWith("…") && long.endsWith(".evil.example"))
    }

    @Test fun trafficFindsNeedToBeShownBeforeSending() {
        val page = MediaFinder.Media("https://cdn.example/a.mp4", "video/mp4", false, 0.0)
        val traffic = MediaFinder.Media("https://cdn.example/a.m3u8", "application/x-mpegURL", false, 0.0, fromNetwork = true)
        val other = traffic.copy(url = "https://ads.example/b.m3u8")
        // Videos on the page itself are sent right away.
        assertFalse(MediaFinder.needsConfirmation(page, null))
        // A traffic find is sent only if the panel already showed it.
        assertTrue(MediaFinder.needsConfirmation(traffic, null))
        assertTrue(MediaFinder.needsConfirmation(traffic, other))
        assertTrue(MediaFinder.needsConfirmation(traffic, page))
        assertFalse(MediaFinder.needsConfirmation(traffic, traffic))
    }

    @Test fun networkLogIsThreadSafe() {
        val log = MediaFinder.NetworkLog()
        val threads = (1..8).map { t ->
            Thread {
                for (i in 1..500) {
                    log.record("https://cdn.org/t$t-$i.mp4")
                    if (i % 50 == 0) log.snapshot()
                }
            }
        }
        threads.forEach { it.start() }
        threads.forEach { it.join() }
        assertEquals(30, log.snapshot().size)
    }
}
