package io.github.harborbrowser

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.WebChromeClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.mediarouter.app.MediaRouteButton
import com.google.android.gms.cast.framework.CastButtonFactory
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.progressindicator.LinearProgressIndicator
import io.github.harborbrowser.browser.TabHost
import io.github.harborbrowser.browser.TabManager
import io.github.harborbrowser.browser.UrlInput
import io.github.harborbrowser.cast.CastController
import io.github.harborbrowser.cast.MediaFinder
import io.github.harborbrowser.cast.RokuClient
import io.github.harborbrowser.cast.RokuProtocol
import io.github.harborbrowser.vpn.VpnActivity
import io.github.harborbrowser.vpn.VpnManager
import kotlinx.coroutines.launch
import java.text.NumberFormat

/** The browser screen. */
class MainActivity : AppCompatActivity(), TabHost {

    private lateinit var tabs: TabManager
    private lateinit var cast: CastController
    private val roku by lazy { RokuClient(this) }
    private var rokuDevices: List<RokuProtocol.Device> = emptyList()
    private var rokuActive: RokuProtocol.Device? = null
    private var rokuSearching = false
    private var rokuSearched = false
    private var mediaSearching = false
    private lateinit var address: EditText
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null
    private var openSheet: BottomSheetDialog? = null
    private var sheetRefresh: (() -> Unit)? = null

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        setContentView(R.layout.activity_main)

        // Keep content clear of the status bar, navigation bar and keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.root)) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        tabs = TabManager(this, findViewById(R.id.web_container), harbor.adBlocker, this)
        cast = CastController(
            this,
            currentWebView = { tabs.active?.webView },
            onChange = { runOnUiThread { refreshToolbar(); sheetRefresh?.invoke() } },
            onMessage = { msg -> runOnUiThread { toast(msg) } },
            networkMedia = { tabs.active?.mediaSnapshot().orEmpty() },
        )

        wireToolbar()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val wv = tabs.active?.webView
                when {
                    fullscreenView != null -> hideFullscreen()
                    wv != null && wv.canGoBack() -> wv.goBack()
                    else -> {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        // Android ended Harbor in the background (to free memory) and is now
        // recreating it: bring the tabs back instead of opening a blank one.
        val restored = savedInstanceState?.getBundle(STATE_TABS)?.let { tabs.restoreState(it) } ?: false
        if (!restored) {
            // A link opened from another app is handled only on a real first
            // launch. When the screen is being recreated, `intent` is that same
            // old launch intent and its link is already open in a restored tab.
            val link = if (savedInstanceState == null) intentUrl(intent) else null
            tabs.newTab(link ?: UrlInput.HOME_URL)
        }

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                harbor.vpn.status.collect { refreshVpnPill(it) }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intentUrl(intent)?.let { tabs.newTab(it) }
    }

    /** A link opened from another app: only http(s) is accepted. */
    private fun intentUrl(intent: Intent?): String? =
        intent?.takeIf { it.action == Intent.ACTION_VIEW }?.dataString?.takeIf { UrlInput.isNavigable(it) }

    override fun onStart() {
        super.onStart()
        cast.start()
        tabs.foreground = true // a tab whose page died in the background reloads now
    }

    override fun onStop() {
        tabs.foreground = false
        cast.stopListening()
        super.onStop()
    }

    /**
     * Android may end Harbor's process while it is in the background (for
     * example while you use another app). Whatever is saved here is handed
     * back to onCreate when you return, so your tabs and their back/forward
     * history survive.
     *
     * Privacy: Android keeps this state only while Harbor's task exists in
     * Recents; swiping Harbor away discards it. Nothing is written to Harbor's
     * own storage, and backups are disabled (allowBackup="false" in the manifest).
     */
    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBundle(STATE_TABS, tabs.saveState())
    }

    override fun onDestroy() {
        tabs.destroyAll()
        super.onDestroy()
    }

    /* ----------------------------- toolbar ----------------------------- */

    private fun wireToolbar() {
        address = findViewById(R.id.address)
        address.setOnEditorActionListener { _, actionId, event ->
            val go = actionId == EditorInfo.IME_ACTION_GO ||
                (event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN)
            if (go) {
                tabs.load(address.text.toString())
                address.clearFocus()
                hideKeyboard()
            }
            go
        }
        address.setOnFocusChangeListener { _, focused -> if (!focused) refreshToolbar() }

        findViewById<View>(R.id.btn_back).setOnClickListener { tabs.active?.webView?.takeIf { it.canGoBack() }?.goBack() }
        findViewById<View>(R.id.btn_forward).setOnClickListener { tabs.active?.webView?.takeIf { it.canGoForward() }?.goForward() }
        findViewById<View>(R.id.btn_tabs).setOnClickListener { showTabsSheet() }
        findViewById<View>(R.id.btn_shield).setOnClickListener { showShieldSheet() }
        findViewById<View>(R.id.btn_vpn).setOnClickListener { startActivity(Intent(this, VpnActivity::class.java)) }
        findViewById<View>(R.id.btn_more).setOnClickListener { showMenu(it) }

        findViewById<View>(R.id.btn_cast).setOnClickListener { showCastSheet() }
    }

    private fun refreshToolbar() {
        val tab = tabs.active ?: return
        val url = tab.url
        if (!address.hasFocus()) address.setText(if (url.startsWith("data:")) "" else url)

        val icon = findViewById<ImageView>(R.id.site_icon)
        when {
            url.startsWith("https://") -> {
                icon.setImageResource(R.drawable.ic_lock)
                icon.imageTintList = ColorStateList.valueOf(getColor(R.color.good))
            }
            url.startsWith("http://") -> {
                icon.setImageResource(R.drawable.ic_warn_circle)
                icon.imageTintList = ColorStateList.valueOf(getColor(R.color.warn))
            }
            else -> {
                icon.setImageResource(R.drawable.ic_search)
                icon.imageTintList = ColorStateList.valueOf(getColor(R.color.muted))
            }
        }

        val progress = findViewById<LinearProgressIndicator>(R.id.progress)
        progress.visibility = if (tab.progress in 1..99) View.VISIBLE else View.INVISIBLE
        progress.setProgressCompat(tab.progress, true)

        val wv = tab.webView
        findViewById<View>(R.id.btn_back).alpha = if (wv.canGoBack()) 1f else 0.35f
        findViewById<View>(R.id.btn_forward).alpha = if (wv.canGoForward()) 1f else 0.35f
        findViewById<TextView>(R.id.tab_count).text = tabs.tabs.size.let { if (it > 99) "99+" else it.toString() }

        val ab = harbor.adBlocker
        val count = tab.blocked.get()
        val active = ab.shouldHideOn(tab.pageHost)
        findViewById<ImageView>(R.id.shield_icon).imageTintList =
            ColorStateList.valueOf(getColor(if (active) R.color.accent else R.color.muted))
        findViewById<TextView>(R.id.shield_badge).apply {
            visibility = if (active && count > 0) View.VISIBLE else View.GONE
            text = if (count > 99) "99+" else count.toString()
        }
    }

    private fun refreshVpnPill(status: VpnManager.Status) {
        val color = getColor(
            when (status) {
                VpnManager.Status.UP -> R.color.good
                VpnManager.Status.CONNECTING -> R.color.warn
                VpnManager.Status.ERROR -> R.color.bad
                VpnManager.Status.DOWN -> R.color.muted
            },
        )
        findViewById<View>(R.id.vpn_dot).backgroundTintList = ColorStateList.valueOf(color)
        findViewById<TextView>(R.id.vpn_label).setTextColor(color)
        sheetRefresh?.invoke()
    }

    override fun onTabsChanged() {
        refreshToolbar()
        sheetRefresh?.invoke()
    }

    /* ------------------------------ sheets ----------------------------- */

    private fun showSheet(layout: Int, bind: (View) -> (() -> Unit)) {
        openSheet?.dismiss()
        val view = LayoutInflater.from(this).inflate(layout, null)
        val sheet = BottomSheetDialog(this)
        sheet.setContentView(view)
        val refresh = bind(view)
        sheetRefresh = refresh
        sheet.setOnDismissListener {
            if (openSheet == sheet) {
                openSheet = null
                sheetRefresh = null
            }
        }
        openSheet = sheet
        refresh()
        sheet.show()
    }

    private fun showShieldSheet() = showSheet(R.layout.sheet_shield) { v ->
        val ab = harbor.adBlocker
        val enabled = v.findViewById<MaterialSwitch>(R.id.sh_enabled)
        val siteOn = v.findViewById<MaterialSwitch>(R.id.sh_site_on)
        var binding = false
        enabled.setOnCheckedChangeListener { _, on ->
            if (binding) return@setOnCheckedChangeListener
            ab.enabled = on
            tabs.reload()
        }
        siteOn.setOnCheckedChangeListener { _, on ->
            if (binding) return@setOnCheckedChangeListener
            tabs.active?.let { ab.setSiteAllowed(it.pageHost, !on); tabs.reload() }
        }
        v.findViewById<MaterialButton>(R.id.sh_update).setOnClickListener { view ->
            val btn = view as MaterialButton
            btn.isEnabled = false
            btn.text = "Downloading…"
            lifecycleScope.launch {
                try {
                    val n = ab.update()
                    toast("Block list updated: ${NumberFormat.getInstance().format(n)} domains")
                } catch (e: Exception) {
                    toast("Update failed: ${e.message}")
                }
                btn.isEnabled = true
                btn.text = "Update block list"
                sheetRefresh?.invoke()
            }
        }
        val refresh: () -> Unit = {
            val tab = tabs.active
            val host = tab?.pageHost.orEmpty()
            val active = ab.shouldHideOn(host)
            binding = true
            enabled.isChecked = ab.enabled
            siteOn.isChecked = active
            siteOn.isEnabled = ab.enabled && host.isNotEmpty()
            siteOn.text = if (host.isEmpty()) "Block on this site" else "Block on $host"
            binding = false
            v.findViewById<TextView>(R.id.sh_count).text = (if (active) tab?.blocked?.get() ?: 0 else 0).toString()
            v.findViewById<TextView>(R.id.sh_site).text = "ads & trackers blocked on ${host.ifEmpty { "this page" }}"
            val nf = NumberFormat.getInstance()
            v.findViewById<TextView>(R.id.sh_stats).text =
                "Blocked this session: ${nf.format(ab.totalBlocked)}\nBlock list: ${ab.source} · ${nf.format(ab.list.size)} domains"
        }
        refresh
    }

    private fun showTabsSheet() = showSheet(R.layout.sheet_tabs) { v ->
        v.findViewById<View>(R.id.tabs_new).setOnClickListener {
            tabs.newTab(UrlInput.HOME_URL)
            openSheet?.dismiss()
            address.requestFocus()
            showKeyboard()
        }
        val refresh: () -> Unit = {
            v.findViewById<TextView>(R.id.tabs_title).text = if (tabs.tabs.size == 1) "1 tab" else "${tabs.tabs.size} tabs"
            val list = v.findViewById<LinearLayout>(R.id.tabs_list)
            list.removeAllViews()
            for (tab in tabs.tabs.reversed()) {
                val row = LayoutInflater.from(this).inflate(R.layout.row_tab, list, false)
                row.findViewById<TextView>(R.id.row_title).text = tab.title.ifBlank { "New tab" }
                row.findViewById<TextView>(R.id.row_url).text = tab.url
                if (tab == tabs.active) row.setBackgroundResource(R.drawable.bg_card_on)
                row.setOnClickListener {
                    tabs.select(tab)
                    openSheet?.dismiss()
                }
                row.findViewById<View>(R.id.row_close).setOnClickListener { tabs.close(tab) }
                list.addView(row)
            }
        }
        refresh
    }

    private fun showCastSheet() {
        showSheet(R.layout.sheet_cast) { v ->
            // Chromecast needs Google Play services; Roku doesn't.
            val hasCast = cast.castContext != null
            v.findViewById<View>(R.id.cc_section).visibility = if (hasCast) View.VISIBLE else View.GONE
            if (hasCast) {
                maybeAskNotifications()
                val route = v.findViewById<MediaRouteButton>(R.id.cc_route_button)
                CastButtonFactory.setUpMediaRouteButton(applicationContext, route)
                route.setAlwaysVisible(true)
            }
            v.findViewById<View>(R.id.cast_send).setOnClickListener { cast.castCurrentPage() }
            v.findViewById<View>(R.id.cast_toggle).setOnClickListener { cast.togglePlay() }
            v.findViewById<View>(R.id.cast_stop).setOnClickListener { cast.stop() }
            // "Search again" looks for Rokus and for the video again: the stream
            // often only appears after you press play on the page.
            v.findViewById<View>(R.id.roku_find).setOnClickListener {
                searchRoku()
                refreshMedia()
            }
            v.findViewById<View>(R.id.roku_toggle).setOnClickListener { rokuPress(RokuProtocol.Key.PLAY_PAUSE) }
            v.findViewById<View>(R.id.roku_stop).setOnClickListener {
                rokuPress(RokuProtocol.Key.HOME)
                rokuActive = null
                sheetRefresh?.invoke()
            }
            refreshMedia()
            if (!rokuSearched) searchRoku()
            val refresh: () -> Unit = {
                renderRoku(v)
                val status = v.findViewById<TextView>(R.id.cast_status)
                status.text = if (cast.isConnected) {
                    "Connected to ${cast.deviceName}" + if (cast.hasMedia) (if (cast.isPlaying) "\nPlaying" else "\nPaused") else ""
                } else {
                    "Tap the cast icon on the right to choose a Chromecast."
                }
                val result = cast.lastResult
                val first = result?.media?.firstOrNull()
                v.findViewById<TextView>(R.id.cast_media).text = when {
                    result == null || (mediaSearching && first == null) -> "Looking for video on this page…"
                    // Name the site too: a link from the page's traffic can come
                    // from any frame on the page, including an ad.
                    first != null && first.fromNetwork ->
                        "Video found in page traffic: ${MediaFinder.fileName(first.url)} from ${MediaFinder.siteOf(first.url)}"
                    first != null -> "Video found: " + MediaFinder.fileName(first.url)
                    result.blobOnly > 0 -> CANT_CAST
                    else -> NO_VIDEO_YET
                }
                v.findViewById<View>(R.id.cast_send).isEnabled = cast.isConnected && (result?.media?.isNotEmpty() == true)
                v.findViewById<View>(R.id.cast_controls).visibility = if (cast.isConnected) View.VISIBLE else View.GONE
                v.findViewById<MaterialButton>(R.id.cast_toggle).text = if (cast.isPlaying) "Pause" else "Play"
                v.findViewById<View>(R.id.cast_vpn_note).visibility =
                    if (harbor.vpn.status.value == VpnManager.Status.UP) View.VISIBLE else View.GONE
            }
            refresh
        }
    }

    /* ------------------------------- Roku ------------------------------ */

    private fun searchRoku() {
        if (rokuSearching) return
        rokuSearching = true
        rokuSearched = true
        sheetRefresh?.invoke()
        lifecycleScope.launch {
            rokuDevices = try {
                roku.discover()
            } catch (e: Exception) {
                emptyList()
            }
            rokuSearching = false
            sheetRefresh?.invoke()
        }
    }

    /**
     * Look for video on the current page again. The page may have started
     * playing (and so requested its stream) since the last look.
     */
    private fun refreshMedia(then: (MediaFinder.Result) -> Unit = {}) {
        mediaSearching = true
        sheetRefresh?.invoke()
        cast.findMedia { result ->
            mediaSearching = false
            sheetRefresh?.invoke()
            then(result)
        }
    }

    private fun castToRoku(device: RokuProtocol.Device) {
        val tab = tabs.active
        val shown = cast.lastResult?.media?.firstOrNull() // what the panel showed when you tapped
        // Search again instead of reusing the result from when this panel
        // opened: that was before you pressed play, so it can be out of date.
        refreshMedia { result ->
            val media = result.media.firstOrNull()
            if (media == null) {
                toast(if (result.blobOnly > 0) CANT_CAST else NO_VIDEO_YET)
            } else if (MediaFinder.needsConfirmation(media, shown)) {
                // New, and only seen in the page's traffic (maybe an ad frame):
                // the panel now names its file and site. Send it on the next tap.
                toast("Video found in this page's traffic, from ${MediaFinder.siteOf(media.url)}. Check it above, then tap ${device.name} again.")
            } else {
                lifecycleScope.launch {
                    try {
                        roku.play(device, media, tab?.webView?.title.orEmpty())
                        rokuActive = device
                        tab?.webView?.evaluateJavascript(MediaFinder.PAUSE_SCRIPT, null) // don't play twice
                        toast("Sent to ${device.name}")
                    } catch (e: Exception) {
                        toast(e.message ?: "Couldn't reach the Roku")
                    }
                    sheetRefresh?.invoke()
                }
            }
        }
    }

    private fun rokuPress(key: RokuProtocol.Key) {
        val device = rokuActive ?: return
        lifecycleScope.launch {
            try {
                roku.press(device, key)
            } catch (e: Exception) {
                toast(e.message ?: "Couldn't reach the Roku")
            }
        }
    }

    private fun renderRoku(v: View) {
        v.findViewById<MaterialButton>(R.id.roku_find).apply {
            isEnabled = !rokuSearching
            text = if (rokuSearching) "Searching…" else "Search again"
        }
        v.findViewById<TextView>(R.id.roku_status).text = when {
            rokuSearching && rokuDevices.isEmpty() -> "Looking for Rokus on your Wi-Fi…"
            rokuDevices.isEmpty() -> "No Rokus found. Check the Roku is on, on the same Wi-Fi, and \"Control by mobile apps\" is enabled. If a VPN is on, pause it and search again."
            rokuActive != null -> "Casting to ${rokuActive?.name}. Tap a Roku to send this page's video."
            else -> "Tap a Roku to send this page's video."
        }
        val list = v.findViewById<LinearLayout>(R.id.roku_list)
        list.removeAllViews()
        for (device in rokuDevices) {
            val row = LayoutInflater.from(this).inflate(R.layout.row_tab, list, false)
            row.findViewById<TextView>(R.id.row_title).text = device.name
            row.findViewById<TextView>(R.id.row_url).text = "Roku · " + device.baseUrl.removePrefix("http://").substringBefore(':')
            row.findViewById<View>(R.id.row_close).visibility = View.GONE
            if (device == rokuActive) row.setBackgroundResource(R.drawable.bg_card_on)
            row.setOnClickListener { castToRoku(device) }
            list.addView(row)
        }
        v.findViewById<View>(R.id.roku_controls).visibility = if (rokuActive != null) View.VISIBLE else View.GONE
    }

    private fun showMenu(anchor: View) {
        PopupMenu(this, anchor).apply {
            menuInflater.inflate(R.menu.main_menu, menu)
            setOnMenuItemClickListener { item ->
                when (item.itemId) {
                    R.id.m_new_tab -> {
                        tabs.newTab(UrlInput.HOME_URL)
                        address.requestFocus()
                        showKeyboard()
                    }
                    R.id.m_reload -> tabs.reload()
                    R.id.m_cast -> showCastSheet()
                    R.id.m_vpn -> startActivity(Intent(this@MainActivity, VpnActivity::class.java))
                    R.id.m_shield -> showShieldSheet()
                    R.id.m_about -> showAbout()
                }
                true
            }
            show()
        }
    }

    private fun showAbout() {
        MaterialAlertDialogBuilder(this)
            .setTitle("Harbor ${BuildConfig.VERSION_NAME}")
            .setMessage(
                "A privacy browser with ad blocking, a whole-phone WireGuard VPN, and casting.\n\n" +
                    "Ad block list: StevenBlack/hosts (MIT).\nVPN: WireGuard® official library.\n\n" +
                    "WireGuard is a registered trademark of Jason A. Donenfeld.",
            )
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    private fun maybeAskNotifications() {
        // Android 13+: casting controls appear as a notification, which needs permission.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    /* ---------------------------- fullscreen --------------------------- */

    override fun showFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
        if (fullscreenView != null) {
            callback.onCustomViewHidden()
            return
        }
        fullscreenView = view
        fullscreenCallback = callback
        (window.decorView as FrameLayout).addView(
            view,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    override fun hideFullscreen() {
        val view = fullscreenView ?: return
        (window.decorView as FrameLayout).removeView(view)
        WindowInsetsControllerCompat(window, window.decorView).show(WindowInsetsCompat.Type.systemBars())
        fullscreenView = null
        fullscreenCallback?.onCustomViewHidden()
        fullscreenCallback = null
    }

    /* ------------------------------ helpers ---------------------------- */

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()

    private fun hideKeyboard() {
        (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(address.windowToken, 0)
    }

    private fun showKeyboard() {
        address.post {
            (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(address, InputMethodManager.SHOW_IMPLICIT)
        }
    }

    private companion object {
        /** Key of the tabs in the saved instance state. */
        const val STATE_TABS = "harbor.tabs"
        const val CANT_CAST = "This site's player can't be cast. Use the site's own TV app."
        const val NO_VIDEO_YET = "No video found yet. Press play on the video, wait a few seconds, then tap Search again."
    }
}
