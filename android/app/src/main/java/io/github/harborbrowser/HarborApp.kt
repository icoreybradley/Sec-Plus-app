package io.github.harborbrowser

import android.app.Application
import android.util.Log
import com.wireguard.android.backend.GoBackend
import io.github.harborbrowser.adblock.AdBlocker
import io.github.harborbrowser.vpn.VpnManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/** App-wide objects that outlive any single screen. */
class HarborApp : Application() {
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    lateinit var adBlocker: AdBlocker
        private set
    lateinit var vpn: VpnManager
        private set

    override fun onCreate() {
        super.onCreate()
        adBlocker = AdBlocker(this).also { it.loadAsync(appScope) }
        vpn = VpnManager(this, appScope)

        // "Always-on VPN": when Android starts our VPN by itself (e.g. after a
        // reboot), reconnect with the saved config. Together with "Block
        // connections without VPN" this is the OS-level kill switch.
        GoBackend.setAlwaysOnCallback {
            appScope.launch {
                try {
                    vpn.connect()
                } catch (e: Exception) {
                    Log.w("Harbor", "Always-on VPN couldn't connect: ${e.message}")
                }
            }
        }
    }
}

val android.content.Context.harbor: HarborApp get() = applicationContext as HarborApp
