package io.github.harborbrowser

import io.github.harborbrowser.cast.RokuProtocol
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RokuProtocolTest {
    private val answer = "HTTP/1.1 200 OK\r\nCache-Control: max-age=3600\r\nST: roku:ecp\r\n" +
        "LOCATION: http://192.168.40.50:8060/\r\nUSN: uuid:roku:ecp:X00000000000\r\n\r\n"

    @Test fun acceptsARokuAnswerFromTheSameLanDevice() {
        assertEquals("http://192.168.40.50:8060/", RokuProtocol.baseUrlFromResponse(answer, "192.168.40.50"))
    }

    @Test fun rejectsSpoofedOrUnsafeAnswers() {
        // LOCATION points somewhere other than the device that answered
        assertNull(RokuProtocol.baseUrlFromResponse(answer, "192.168.40.99"))
        // public address
        assertNull(RokuProtocol.baseUrlFromResponse(answer.replace("192.168.40.50", "8.8.8.8"), "8.8.8.8"))
        // not a Roku (a DLNA TV answering a different search)
        assertNull(RokuProtocol.baseUrlFromResponse(answer.replace("roku:ecp", "urn:schemas-upnp-org:service:AVTransport:1"), "192.168.40.50"))
        // https / junk
        assertNull(RokuProtocol.baseUrlFromResponse(answer.replace("http://", "file://"), "192.168.40.50"))
    }

    @Test fun privateRanges() {
        for (ip in listOf("10.0.0.5", "172.16.1.1", "192.168.40.243", "169.254.3.3")) assertTrue(ip, RokuProtocol.isPrivateIpv4(ip))
        for (ip in listOf("8.8.8.8", "172.32.0.1", "198.28.1.1", "999.1.1.1", "nope")) assertFalse(ip, RokuProtocol.isPrivateIpv4(ip))
    }

    @Test fun deviceNamePrefersTheNameYouGaveIt() {
        val xml = "<device-info><model-name>Roku Ultra</model-name><friendly-device-name>Roku Ultra - X1</friendly-device-name>" +
            "<user-device-name>Living Room &amp; Den</user-device-name></device-info>"
        assertEquals("Living Room & Den", RokuProtocol.deviceName(xml))
        assertEquals("Roku Ultra - X1", RokuProtocol.deviceName(xml.replace(Regex("<user-device-name>.*</user-device-name>"), "")))
        assertEquals("Roku", RokuProtocol.deviceName("<device-info/>"))
    }

    @Test fun playPathEncodesEverything() {
        val path = RokuProtocol.playPath("https://cdn.org/a b.mp4?x=1&y=2", "Cats & Dogs", "video/mp4", isAudio = false)
        assertEquals(
            "input/15985?t=v&u=https%3A%2F%2Fcdn.org%2Fa+b.mp4%3Fx%3D1%26y%3D2&videoName=Cats+%26+Dogs&videoFormat=mp4",
            path,
        )
        // An "&" in the title can't inject an extra parameter
        assertFalse(path.contains("&y=2"))
    }

    @Test fun formatsAndAudio() {
        assertEquals("hls", RokuProtocol.format("application/x-mpegURL", "https://x/live.m3u8"))
        assertEquals("dash", RokuProtocol.format("application/dash+xml", "https://x/a.mpd"))
        assertEquals("mp4", RokuProtocol.format("video/mp4", "https://x/a.mp4"))
        val audio = RokuProtocol.playPath("https://x/song.mp3", "Song", "audio/mpeg", isAudio = true)
        assertTrue(audio.startsWith("input/15985?t=a&u="))
        assertTrue(audio.endsWith("songFormat=mp3"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun refusesNonWebLinks() {
        RokuProtocol.playPath("file:///sdcard/x.mp4", "x", "video/mp4", isAudio = false)
    }
}
