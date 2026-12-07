package io.github.harborbrowser.vpn

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Stores the WireGuard config (which contains your private key) encrypted.
 *
 * How it works:
 *  - An AES-256 key is created inside the Android Keystore: secure hardware
 *    (TEE or a dedicated security chip) on most phones. The key can be USED
 *    to encrypt and decrypt, but it can never be read out or copied, not
 *    even by Harbor itself.
 *  - The config is encrypted with AES-GCM, which also detects tampering:
 *    if anyone changes the stored bytes, decryption fails instead of
 *    returning altered data (confidentiality + integrity).
 *  - The app has backups turned off, so neither the encrypted file nor the
 *    key goes to cloud backups.
 */
class SecureStore(context: Context) {
    private val prefs = context.getSharedPreferences("vpn_secure", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    fun save(plain: String) {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key()) // Keystore picks a fresh random IV every time
        val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val packed = b64(cipher.iv) + ":" + b64(ct)
        prefs.edit().putString(PREF, packed).apply()
    }

    fun load(): String? {
        val packed = prefs.getString(PREF, null) ?: return null
        return try {
            val (iv, ct) = packed.split(":", limit = 2).map { Base64.decode(it, Base64.NO_WRAP) }
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (e: Exception) {
            null // tampered with, or the key was lost (e.g. device reset)
        }
    }

    fun clear() {
        prefs.edit().remove(PREF).apply()
    }

    private fun b64(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_WRAP)

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "harbor_vpn_config_key"
        const val TRANSFORM = "AES/GCM/NoPadding"
        const val PREF = "config"
    }
}
