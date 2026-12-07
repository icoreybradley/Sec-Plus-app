plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.harborbrowser"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.harborbrowser"
        minSdk = 26 // Android 8.0+
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    // Release signing comes from environment variables (GitHub Actions secrets),
    // so the signing key is never stored in the repository.
    val keystorePath = System.getenv("HARBOR_KEYSTORE")
    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("HARBOR_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("HARBOR_KEY_ALIAS")
                keyPassword = System.getenv("HARBOR_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            // Release builds are NOT debuggable: other apps and USB debugging
            // can't attach to Harbor or read its private files.
            isDebuggable = false
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        buildConfig = true
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
    packaging {
        jniLibs.useLegacyPackaging = false
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // Official WireGuard library (by the WireGuard authors): whole-phone VPN tunnel.
    implementation("com.wireguard.android:tunnel:1.0.20230706")

    // Google Cast (Chromecast / Google TV).
    implementation("com.google.android.gms:play-services-cast-framework:22.0.0")

    // Google code scanner: scans QR codes in Google's own screen, so Harbor
    // itself never needs camera permission.
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
    implementation("androidx.mediarouter:mediarouter:1.7.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
