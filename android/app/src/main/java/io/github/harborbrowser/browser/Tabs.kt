package io.github.harborbrowser.browser

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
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
import java.io.ByteArrayInputStream
import java.util.concurrent.atomic.AtomicInteger

class Tab(val id: Int, val webView: WebView) {
    @Volatile var pageHost: String = ""
    val blocked = AtomicInteger(0)
    var title: String = "New tab"
    var progress: Int = 100
    val url: String get() = webView.url.orEmpty()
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
        val webView = createWebView()
        val tab = Tab(nextId++, webView)
        webView.webViewClient = Client(tab)
        webView.webChromeClient = Chrome(tab)
        tabs.add(tab)
        if (activate) select(tab)
        webView.loadUrl(if (UrlInput.isNavigable(url)) url else UrlInput.HOME_URL)
        changed()
        return tab
    }

    fun select(tab: Tab) {
        active?.webView?.let { container.removeView(it); it.onPause() }
        active = tab
        container.addView(tab.webView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        tab.webView.onResume()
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
        active?.webView?.loadUrl(UrlInput.normalize(text))
    }

    fun destroyAll() {
        tabs.forEach { it.webView.destroy() }
        tabs.clear()
        active = null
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
            if (request.isForMainFrame) return null
            val reqHost = request.url.host ?: return null
            if (!adBlocker.shouldBlock(tab.pageHost, reqHost)) return null
            tab.blocked.incrementAndGet()
            adBlocker.recordBlocked()
            if (tab == active) changed()
            return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            tab.pageHost = UrlInput.hostOf(url)
            tab.blocked.set(0)
            applySiteCompatibility(view, tab.pageHost)
            changed()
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
}
