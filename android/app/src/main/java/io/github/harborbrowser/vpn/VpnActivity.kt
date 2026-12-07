package io.github.harborbrowser.vpn

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Typeface
import android.net.VpnService
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.android.material.appbar.MaterialToolbar
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import io.github.harborbrowser.R
import io.github.harborbrowser.harbor
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** The VPN screen: status, on/off, import/edit config, kill-switch setup. */
class VpnActivity : AppCompatActivity() {

    private val vpn get() = harbor.vpn
    private lateinit var toggle: MaterialSwitch
    private var updatingToggle = false

    // Android asks the user once: "Harbor wants to set up a VPN connection".
    private val vpnPermission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == RESULT_OK) connect() else {
            toast("Android didn't allow the VPN")
            render()
        }
    }

    private val importFile = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@registerForActivityResult
        try {
            val text = contentResolver.openInputStream(uri)?.use { input ->
                val bytes = input.readNBytesCompat(64 * 1024) // configs are tiny; refuse huge files
                String(bytes, Charsets.UTF_8)
            }.orEmpty()
            openEditor(text)
        } catch (e: Exception) {
            toast("Couldn't read that file")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Keys are shown on this screen: block screenshots, screen recording,
        // and the preview thumbnail in the recent-apps list.
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        setContentView(R.layout.activity_vpn)
        val root = findViewById<View>(R.id.vpn_root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        findViewById<MaterialToolbar>(R.id.vpn_toolbar).setNavigationOnClickListener { finish() }
        toggle = findViewById(R.id.vpn_switch)
        toggle.setOnCheckedChangeListener { _, on ->
            if (updatingToggle) return@setOnCheckedChangeListener
            if (on) requestAndConnect() else disconnect()
        }
        findViewById<View>(R.id.vpn_import).setOnClickListener { importFile.launch(arrayOf("*/*")) }
        findViewById<View>(R.id.vpn_scan).setOnClickListener { scanQr() }
        findViewById<View>(R.id.vpn_edit).setOnClickListener { openEditor(vpn.savedConfig() ?: WgConfigCheck.template(VpnManager.newPrivateKey())) }
        findViewById<View>(R.id.vpn_pubkey).setOnClickListener { showPublicKey() }
        findViewById<View>(R.id.vpn_killswitch).setOnClickListener {
            try {
                startActivity(Intent(Settings.ACTION_VPN_SETTINGS))
            } catch (e: Exception) {
                startActivity(Intent(Settings.ACTION_SETTINGS))
            }
        }
        findViewById<View>(R.id.vpn_forget).setOnClickListener { confirmForget() }

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch { vpn.status.collect { render() } }
                launch {
                    while (isActive) {
                        renderTraffic()
                        delay(1000)
                    }
                }
            }
        }
    }

    private fun render() {
        val status = vpn.status.value
        val has = vpn.hasConfig()
        updatingToggle = true
        toggle.isChecked = status == VpnManager.Status.UP || status == VpnManager.Status.CONNECTING
        toggle.isEnabled = has && status != VpnManager.Status.CONNECTING
        updatingToggle = false

        val card = findViewById<View>(R.id.vpn_card)
        card.setBackgroundResource(if (status == VpnManager.Status.UP) R.drawable.bg_card_on else R.drawable.bg_card)
        val headline = findViewById<TextView>(R.id.vpn_headline)
        val sub = findViewById<TextView>(R.id.vpn_sub)
        when {
            !has -> {
                headline.text = getString(R.string.vpn_not_set_up)
                sub.text = getString(R.string.vpn_not_set_up_sub)
            }
            status == VpnManager.Status.UP -> {
                headline.text = getString(R.string.vpn_on)
                sub.text = getString(R.string.vpn_on_sub)
            }
            status == VpnManager.Status.CONNECTING -> {
                headline.text = getString(R.string.vpn_connecting)
                sub.text = ""
            }
            status == VpnManager.Status.ERROR -> {
                headline.text = getString(R.string.vpn_error)
                sub.text = vpn.lastError.orEmpty()
            }
            else -> {
                headline.text = getString(R.string.vpn_off)
                sub.text = getString(R.string.vpn_off_sub)
            }
        }
        headline.setTextColor(getColor(if (status == VpnManager.Status.UP) R.color.good else R.color.text))

        findViewById<TextView>(R.id.vpn_summary).text = vpn.summary() ?: getString(R.string.vpn_no_config)
        findViewById<View>(R.id.vpn_pubkey).isEnabled = has
        findViewById<View>(R.id.vpn_forget).visibility = if (has) View.VISIBLE else View.GONE
        findViewById<TextView>(R.id.vpn_edit).text = getString(if (has) R.string.vpn_edit else R.string.vpn_paste)

        val warn = findViewById<TextView>(R.id.vpn_warnings)
        val warnings = vpn.savedConfig()?.let { WgConfigCheck.check(it).warnings }.orEmpty()
        warn.visibility = if (warnings.isEmpty()) View.GONE else View.VISIBLE
        warn.text = warnings.joinToString("\n\n")
    }

    private fun renderTraffic() {
        val t = vpn.traffic()
        val view = findViewById<TextView>(R.id.vpn_traffic)
        view.visibility = if (t == null) View.GONE else View.VISIBLE
        if (t != null) view.text = getString(R.string.vpn_traffic, human(t.first), human(t.second))
    }

    private fun requestAndConnect() {
        val ask = VpnService.prepare(this)
        if (ask != null) vpnPermission.launch(ask) else connect()
    }

    private fun connect() {
        lifecycleScope.launch {
            try {
                vpn.connect()
            } catch (e: Exception) {
                toast(e.message ?: "Couldn't connect")
            }
            render()
        }
    }

    private fun disconnect() {
        lifecycleScope.launch {
            try {
                vpn.disconnect()
            } catch (e: Exception) {
                toast(e.message ?: "Couldn't disconnect")
            }
            render()
        }
    }

    private fun openEditor(initial: String) {
        val input = EditText(this).apply {
            setText(initial)
            typeface = Typeface.MONOSPACE
            textSize = 13f
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            // Keep keys out of the keyboard's learning/cloud dictionary.
            imeOptions = imeOptions or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            setHorizontallyScrolling(true)
            minLines = 10
            setPadding(40, 30, 40, 30)
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.vpn_editor_title)
            .setMessage(R.string.vpn_editor_help)
            .setView(input)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.save) { _, _ -> saveConfig(input.text.toString()) }
            .show()
    }

    /**
     * Scan the QR code the server prints. The config goes straight from the
     * server's screen into encrypted storage: no file is ever created that
     * could linger in Downloads or get synced to a cloud drive.
     */
    private fun scanQr() {
        val options = GmsBarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .build()
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { code ->
                val text = code.rawValue.orEmpty()
                if (text.length > 64 * 1024 || !text.contains("[Interface]")) {
                    toast("That QR code isn't a WireGuard config")
                } else {
                    openEditor(text) // review, then Save
                }
            }
            .addOnFailureListener { e -> toast("Scanner unavailable: ${e.message}") }
    }

    private fun saveConfig(text: String) {
        try {
            val report = vpn.save(text)
            toast(if (report.warnings.isEmpty()) "Saved and encrypted" else "Saved, with warnings. See below.")
            if (vpn.status.value == VpnManager.Status.UP) connect() // apply the new config now
        } catch (e: Exception) {
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.vpn_not_saved)
                .setMessage(e.message)
                .setPositiveButton(R.string.edit_again) { _, _ -> openEditor(text) }
                .setNegativeButton(android.R.string.cancel, null)
                .show()
        }
        render()
    }

    private fun showPublicKey() {
        val key = vpn.publicKey() ?: return
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.vpn_pubkey_title)
            .setMessage(getString(R.string.vpn_pubkey_help, key))
            .setPositiveButton(R.string.copy) { _, _ ->
                (getSystemService(CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("WireGuard public key", key))
                toast("Public key copied")
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun confirmForget() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.vpn_forget_title)
            .setMessage(R.string.vpn_forget_help)
            .setPositiveButton(R.string.delete) { _, _ ->
                lifecycleScope.launch {
                    runCatching { vpn.disconnect() }
                    vpn.forget()
                    render()
                }
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()

    private fun human(bytes: Long): String = when {
        bytes >= 1L shl 30 -> "%.2f GB".format(bytes / (1L shl 30).toDouble())
        bytes >= 1L shl 20 -> "%.1f MB".format(bytes / (1L shl 20).toDouble())
        bytes >= 1L shl 10 -> "%.0f KB".format(bytes / (1L shl 10).toDouble())
        else -> "$bytes B"
    }
}

/** InputStream.readNBytes only exists on Android 13+; this works everywhere. */
private fun java.io.InputStream.readNBytesCompat(limit: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buf = ByteArray(8192)
    while (out.size() < limit) {
        val n = read(buf, 0, minOf(buf.size, limit - out.size()))
        if (n < 0) break
        out.write(buf, 0, n)
    }
    return out.toByteArray()
}
