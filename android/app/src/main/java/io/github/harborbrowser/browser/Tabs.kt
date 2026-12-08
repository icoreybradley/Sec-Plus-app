package io.github.harborbrowser.browser

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Parcel
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import io.github.harborbrowser.adblock.AdBlocker
import io.github.harborbrowser.cast.MediaFinder
import java.io.ByteArrayInputStream
import java.util.concurrent.atomic.AtomicInteger

class Tab(val id: Int, webView: WebView) {
    /** Replaced by a brand-new WebView if the page's renderer process dies (TabManager.recoverTab). */
    var webView: WebView = webView
        internal set
    @Volatile var pageHost: String = ""
    /**
     * The last web address (http/https only) this tab showed. Kept here so a
     * tab can be reopened without asking its WebView, which may be dead.
     */
    @Volatile var lastUrl: String = ""
    val blocked = AtomicInteger(0)
    var title: String = "New tab"
    var progress: Int = 100
    /** A tab that hasn't loaded yet (restored or recovered) shows its last address. */
    val url: String get() = webView.url ?: lastUrl

    // Restored and recovered tabs load when they're first shown, not all at
    // once: reopening 20 pages together would need lots of memory right when
    // Android is short of it. savedPage is the WebView history to bring back.
    internal var waitingToLoad = false
    internal var savedPage: Bundle? = null

    // The history saved the last time Harbor went to the background. If only
    // the renderer dies later, it brings the tab's back/forward list back too.
    // In memory only.
    internal var lastSavedPage: Bundle? = null
    internal var lastSavedUrl: String = ""

    internal val crashGuard = TabRecovery.CrashLoopGuard()

    // Video/audio URLs this tab's page requested, also from frames of other
    // sites, so players the page scan can't see can still be cast. Requests
    // arrive on a background thread; NetworkLog is thread-safe. Memory only:
    // never logged, never saved.
    private val networkMedia = MediaFinder.NetworkLog()

    fun recordMedia(url: String) = networkMedia.record(url)

    fun mediaSnapshot(): List<String> = networkMedia.snapshot()

    fun clearMedia() = networkMedia.clear()
}

/** Callbacks the browser screen provides to the tabs. */
interface TabHost {
    fun onTabsChanged()
    fun showFullscreen(view: View, callback: WebChromeClient.CustomViewCallback)
    fun hideFullscreen()
}

/**
 * Owns all open tabs. Each tab is a WebView (Android's built-in Chromium).
 * Only the active tab is attached to the screen.
 */
class TabManager(
    private val context: Context,
    private val container: FrameLayout,
    private val adBlocker: AdBlocker,
    private val host: TabHost,
) {
    val tabs = mutableListOf<Tab>()
    var active: Tab? = null
        private set
    private var nextId = 1
    @Volatile private var updatePending = false

    /**
     * False while Harbor is in the background (set by the activity). A tab
     * whose renderer died then waits until you come back to reload, instead
     * of reloading in the background where Android would likely end it again.
     */
    var foreground = true
        set(value) {
            field = value
            if (value) active?.let { loadIfWaiting(it) }
        }

    /** Coalesce many updates (e.g. dozens of blocked requests) into one UI refresh. */
    private fun changed() {
        if (updatePending) return
        updatePending = true
        container.post {
            updatePending = false
            host.onTabsChanged()
        }
    }

    fun newTab(url: String, activate: Boolean = true): Tab {
        val tab = createTab()
        tabs.add(tab)
        if (activate) select(tab)
        tab.webView.loadUrl(if (UrlInput.isNavigable(url)) url else UrlInput.HOME_URL)
        changed()
        return tab
    }

    private fun createTab(): Tab {
        val webView = createWebView()
        val tab = Tab(nextId++, webView)
        attachClients(tab, webView)
        return tab
    }

    private fun attachClients(tab: Tab, webView: WebView) {
        webView.webViewClient = Client(tab)
        webView.webChromeClient = Chrome(tab)
    }

    private fun fullSize() = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)

    fun select(tab: Tab) {
        active?.webView?.let { container.removeView(it); it.onPause() }
        active = tab
        container.addView(tab.webView, fullSize())
        tab.webView.onResume()
        loadIfWaiting(tab)
        changed()
    }

    fun close(tab: Tab) {
        val index = tabs.indexOf(tab)
        if (index < 0) return
        tabs.removeAt(index)
        if (tab == active) {
            container.removeView(tab.webView)
            active = null
            if (tabs.isEmpty()) newTab(UrlInput.HOME_URL) else select(tabs[minOf(index, tabs.size - 1)])
        }
        tab.webView.destroy()
        changed()
    }

    fun load(text: String) {
        val tab = active ?: return
        tab.waitingToLoad = false // what you typed wins over a pending restore
        tab.savedPage = null
        tab.webView.loadUrl(UrlInput.normalize(text))
    }

    /** The reload button. Also starts a tab that is still waiting to load. */
    fun reload() {
        val tab = active ?: return
        if (tab.waitingToLoad) loadIfWaiting(tab) else tab.webView.reload()
    }

    fun destroyAll() {
        tabs.forEach { it.webView.destroy() }
        tabs.clear()
        active = null
    }

    /* ------------------ surviving app switches ------------------ */

    /**
     * The open tabs, for Activity.onSaveInstanceState: up to 20 tabs, each
     * with its address, title and back/forward history (WebView.saveState).
     * If that is too big to hand to Android safely, it is rebuilt with only
     * the history of the tab on screen, and if even that is too big, with
     * addresses and titles only.
     */
    fun saveState(): Bundle {
        val all = buildState { true }
        if (fits(all)) return all
        val current = active
        val currentOnly = buildState { it == current }
        if (fits(currentOnly)) return currentOnly
        return buildState { false }
    }

    private fun fits(state: Bundle) = parcelSize(state) <= TabRecovery.MAX_STATE_BYTES

    private fun buildState(withHistory: (Tab) -> Boolean): Bundle {
        val out = Bundle()
        val activeIndex = active?.let { tabs.indexOf(it) } ?: -1
        var count = 0
        for (i in TabRecovery.savedRange(tabs.size, activeIndex)) {
            val tab = tabs[i]
            val saved = Bundle()
            saved.putString(KEY_URL, tab.lastUrl)
            saved.putString(KEY_TITLE, tab.title)
            if (withHistory(tab)) pageHistory(tab)?.let { saved.putBundle(KEY_PAGE, it) }
            if (i == activeIndex) out.putInt(KEY_ACTIVE, count)
            out.putBundle(KEY_TAB + count, saved)
            count++
        }
        out.putInt(KEY_COUNT, count)
        return out
    }

    /** The tab's back/forward history from its WebView, or null. */
    private fun pageHistory(tab: Tab): Bundle? {
        if (tab.waitingToLoad) return tab.savedPage // not shown since it was restored: pass it on
        val state = Bundle()
        val ok = try {
            tab.webView.saveState(state) != null
        } catch (e: Exception) {
            false
        }
        tab.lastSavedPage = if (ok) state else null
        tab.lastSavedUrl = tab.lastUrl
        return tab.lastSavedPage
    }

    /** Bytes the Bundle takes when Android sends it to the system (what the limit counts). */
    private fun parcelSize(bundle: Bundle): Int {
        val parcel = Parcel.obtain()
        return try {
            parcel.writeBundle(bundle)
            parcel.dataSize()
        } catch (e: Exception) {
            Int.MAX_VALUE // can't measure it: play safe and save the small version
        } finally {
            parcel.recycle()
        }
    }

    /**
     * Reopens the tabs saved by [saveState] after Android ended Harbor in the
     * background. Only the tab on screen loads now; the others load when you
     * switch to them. Returns false if there was nothing to restore.
     */
    fun restoreState(state: Bundle): Boolean {
        val count = state.getInt(KEY_COUNT, 0).coerceIn(0, TabRecovery.MAX_SAVED_TABS)
        val activeIndex = state.getInt(KEY_ACTIVE, -1)
        var toShow: Tab? = null
        for (i in 0 until count) {
            val saved = state.getBundle(KEY_TAB + i) ?: continue
            val tab = createTab()
            // The address and title came from web pages: checked again before use.
            tab.lastUrl = TabRecovery.reopenableUrl(saved.getString(KEY_URL)).orEmpty()
            tab.title = TabRecovery.cleanTitle(saved.getString(KEY_TITLE))
            tab.savedPage = saved.getBundle(KEY_PAGE)
            tab.waitingToLoad = true
            tabs.add(tab)
            if (i == activeIndex) toShow = tab
        }
        val show = toShow ?: tabs.lastOrNull() ?: return false
        select(show)
        return true
    }

    /** Loads a restored or recovered tab the first time it is shown. */
    private fun loadIfWaiting(tab: Tab) {
        if (!tab.waitingToLoad) return
        tab.waitingToLoad = false
        val page = tab.savedPage
        tab.savedPage = null
        // restoreState brings back the back/forward list and reopens the page
        // that was showing. It returns null if the saved data can't be used.
        var restored = false
        if (page != null) {
            restored = try {
                tab.webView.restoreState(page) != null
            } catch (e: Exception) {
                false
            }
        }
        if (!restored) tab.webView.loadUrl(TabRecovery.reopenableUrl(tab.lastUrl) ?: UrlInput.HOME_URL)
    }

    /**
     * A tab's renderer (the separate process that runs its page) crashed, or
     * Android ended it to free memory, which is common while Harbor is in the
     * background. That WebView can never be used again, so the same Tab gets a
     * brand-new WebView. The dead one is only taken off the screen and
     * destroyed; nothing else is ever called on it.
     */
    private fun recoverTab(tab: Tab, dead: WebView) {
        if (tab.webView !== dead || tab !in tabs) return // already replaced, or the tab was closed
        val shown = tab == active
        if (shown) host.hideFullscreen() // a fullscreen video belonged to the dead page
        (dead.parent as? ViewGroup)?.removeView(dead)
        dead.destroy()

        val fresh = createWebView()
        attachClients(tab, fresh)
        tab.webView = fresh
        tab.progress = 100
        tab.clearMedia()
        if (shown) container.addView(fresh, fullSize())

        tab.waitingToLoad = true
        when (tab.crashGuard.onRendererGone(SystemClock.elapsedRealtime())) {
            // Bring back the history saved when Harbor last went to the
            // background if the tab is still on that page; else just the page.
            TabRecovery.Recovery.RELOAD ->
                tab.savedPage = tab.lastSavedPage?.takeIf { tab.lastSavedUrl == tab.lastUrl }
            TabRecovery.Recovery.GO_HOME -> {
                tab.lastUrl = UrlInput.HOME_URL
                tab.savedPage = null
            }
            TabRecovery.Recovery.WAIT_FOR_USER -> {
                // Crashing over and over: stay blank until you reopen the tab
                // or come back to Harbor.
                tab.savedPage = null
                changed()
                return
            }
        }
        // Reload right away only if you're looking at it (other tabs load when
        // shown). Posted, so it runs after WebView has finished reporting the
        // dead renderer to every tab that shared it.
        if (shown) {
            container.post {
                if (tab in tabs && tab == active && foreground) loadIfWaiting(tab)
            }
        }
        changed()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(): WebView {
        val wv = WebView(context)
        wv.settings.apply {
            javaScriptEnabled = true // most sites need it
            domStorageEnabled = true
            // Websites can never read files on the phone or from other apps.
            allowFileAccess = false
            allowContentAccess = false
            // An https page may not load insecure http scripts/images.
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // No surprise pop-up windows.
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            // Videos don't autoplay with sound.
            mediaPlaybackRequiresUserGesture = true
            builtInZoomControls = true
            displayZoomControls = false
            // Identify as regular Chrome for Android. The default WebView
            // identity contains "; wv" and "Version/4.0", and many video
            // sites refuse to play for "embedded browsers" when they see it.
            userAgentString = UrlInput.chromeUserAgent(userAgentString)
            loadWithOverviewMode = true
            useWideViewPort = true
        }
        // Google Safe Browsing warns about phishing and malware pages.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SAFE_BROWSING_ENABLE)) {
            WebSettingsCompat.setSafeBrowsingEnabled(wv.settings, true)
        }
        // Block third-party cookies: the main way ad networks follow you between sites.
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, false)
        wv.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            download(url, userAgent, contentDisposition, mimeType)
        }
        return wv
    }

    private fun download(url: String, userAgent: String, contentDisposition: String?, mimeType: String?) {
        if (!UrlInput.isNavigable(url)) return
        val name = URLUtil.guessFileName(url, contentDisposition, mimeType)
        val request = DownloadManager.Request(Uri.parse(url)).apply {
            setMimeType(mimeType)
            addRequestHeader("User-Agent", userAgent)
            CookieManager.getInstance().getCookie(url)?.let { addRequestHeader("Cookie", it) }
            setTitle(name)
            setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            } else {
                setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, name)
            }
        }
        (context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
        Toast.makeText(context, "Downloading $name", Toast.LENGTH_SHORT).show()
    }

    /**
     * Strict by default. When you turn blocking OFF for a site (because videos
     * or the page don't work), that site also gets the two things embedded
     * video players most often need:
     *   - third-party cookies (players hosted on another domain use them), and
     *   - "compatibility" mixed content: an https page may play http video
     *     (but scripts still must be https).
     */
    private fun applySiteCompatibility(view: WebView, host: String) {
        val relaxed = adBlocker.isSiteAllowed(host)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, relaxed)
        view.settings.mixedContentMode =
            if (relaxed) WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE else WebSettings.MIXED_CONTENT_NEVER_ALLOW
    }

    /** Opens mailto:, tel:, maps links etc. in the right app, safely. */
    private fun openExternal(uri: Uri): Boolean {
        val intent = if (uri.scheme == "intent") {
            // "intent:" links can be abused to launch hidden parts of other apps.
            // Standard defense: strip any explicit target and only allow
            // components that are meant to be opened from a browser.
            try {
                Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME).apply {
                    component = null
                    selector = null
                    addCategory(Intent.CATEGORY_BROWSABLE)
                }
            } catch (e: Exception) {
                return true
            }
        } else {
            Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        }
        try {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(context, "No app can open this link", Toast.LENGTH_SHORT).show()
        } catch (e: SecurityException) {
            /* blocked by the target app */
        }
        return true
    }

    private inner class Client(private val tab: Tab) : WebViewClient() {

        // The page (address without ?query or #fragment) whose videos are in
        // the tab's media list. Only used on the main thread.
        private var mediaPage: String? = null

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            return when (uri.scheme?.lowercase()) {
                "http", "https" -> false // load normally
                "intent", "mailto", "tel", "sms", "geo", "market" -> openExternal(uri)
                else -> true // javascript:, file:, content:, data: ... are refused
            }
        }

        /**
         * Runs for every image, script, frame and XHR a page loads (on a
         * background thread). Ad/tracker requests get an empty response
         * instead of being fetched, so they never reach the network.
         */
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.isForMainFrame) return null // the page itself: MediaFinder.parse checks its address
            val reqHost = request.url.host ?: return null
            if (!adBlocker.shouldBlock(tab.pageHost, reqHost)) {
                // Allowed request. If it is a video file or stream playlist,
                // remember it for casting: players inside other sites' frames,
                // and streaming players whose <video> only shows "blob:", are
                // invisible to the page scan. Blocked requests never get here.
                tab.recordMedia(request.url.toString())
                return null
            }
            tab.blocked.incrementAndGet()
            adBlocker.recordBlocked()
            if (tab == active) changed()
            return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            tab.pageHost = UrlInput.hostOf(url)
            tab.blocked.set(0)
            tab.clearMedia() // a new page has new videos
            mediaPage = MediaFinder.pageAddress(url)
            tab.waitingToLoad = false // something loaded it, so nothing is pending any more
            tab.savedPage = null
            rememberUrl(url)
            applySiteCompatibility(view, tab.pageHost)
            changed()
        }

        // Also called for in-page navigation (history.pushState, #anchors)
        // that doesn't start a new page, so lastUrl follows single-page sites.
        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            rememberUrl(url)
            // Single-page video sites switch videos this way, without starting
            // a new page. Forget the previous page's videos, or the old one
            // could be sent to the TV. A change of only the ?query or #fragment
            // (often just the playback time) keeps them: the newest video is
            // offered first anyway.
            val page = MediaFinder.pageAddress(url)
            if (page != mediaPage) {
                mediaPage = page
                tab.clearMedia()
            }
        }

        private fun rememberUrl(url: String?) {
            TabRecovery.reopenableUrl(url)?.let { tab.lastUrl = it }
        }

        /**
         * The page's renderer process is gone: it crashed, or Android ended it
         * to free memory while Harbor was in the background. Without this
         * override, Android ends (or crashes) Harbor along with it. Returning
         * true means "handled": the tab gets a new WebView and reopens its page.
         */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recoverTab(tab, view)
            return true
        }

        override fun onPageCommitVisible(view: WebView, url: String?) {
            injectCosmetics(view)
        }

        override fun onPageFinished(view: WebView, url: String?) {
            injectCosmetics(view)
            changed()
        }

        // Note: we deliberately do NOT override onReceivedSslError. The default
        // cancels pages with invalid certificates, which protects against
        // man-in-the-middle attacks. Many apps "fix" errors by proceeding anyway.

        private fun injectCosmetics(view: WebView) {
            if (adBlocker.shouldHideOn(tab.pageHost)) view.evaluateJavascript(AdBlocker.COSMETIC_JS, null)
        }
    }

    private inner class Chrome(private val tab: Tab) : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            tab.progress = newProgress
            changed()
        }

        override fun onReceivedTitle(view: WebView, title: String?) {
            tab.title = title?.take(200) ?: tab.title
            changed()
        }

        // Privacy by default: websites can't get your location, camera or microphone.
        override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback) {
            callback.invoke(origin, false, false)
        }

        /**
         * Camera and microphone are always denied. The one thing we allow is
         * "protected media": the copy protection (DRM) that streaming services
         * like Netflix, Tubi or Peacock need to play movies. Chrome allows it
         * by default too. Only for https pages, never for insecure http ones.
         */
        override fun onPermissionRequest(request: PermissionRequest) {
            val drmOnly = request.resources.isNotEmpty() &&
                request.resources.all { it == PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID }
            if (drmOnly && request.origin?.scheme == "https") {
                request.grant(arrayOf(PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID))
            } else {
                request.deny()
            }
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            host.showFullscreen(view, callback)
        }

        override fun onHideCustomView() {
            host.hideFullscreen()
        }
    }

    private companion object {
        // Keys inside the saved-state Bundle.
        const val KEY_COUNT = "count"
        const val KEY_ACTIVE = "active"
        const val KEY_TAB = "tab"
        const val KEY_URL = "url"
        const val KEY_TITLE = "title"
        const val KEY_PAGE = "page"
    }
}
