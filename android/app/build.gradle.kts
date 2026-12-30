import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Chave de assinatura fora do repositório (que é público). Sem ela, usa a chave de debug local.
val signing = Properties().apply {
    rootProject.file("keystore.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) }
}

android {
    namespace = "br.onlinecamera"
    compileSdk = 36

    defaultConfig {
        applicationId = "br.onlinecamera"
        minSdk = 26
        targetSdk = 35
        versionCode = 11
        versionName = "0.11"
        // Fora do repositório: qual servidor usar e o código que permite cadastrar o celular nele.
        buildConfigField("String", "SERVER_URL", "\"${signing.getProperty("serverUrl", "")}\"")
        buildConfigField("String", "INSTALL_CODE", "\"${signing.getProperty("installCode", "")}\"")
        ndk {
            abiFilters += listOf("arm64-v8a", "armeabi-v7a")
            // Só para emulador: ./gradlew assembleRelease -Pemulador
            if (project.hasProperty("emulador")) abiFilters += "x86_64"
        }
    }
    signingConfigs {
        if (signing.containsKey("storeFile")) create("own") {
            storeFile = file(signing.getProperty("storeFile"))
            storePassword = signing.getProperty("storePassword")
            keyAlias = signing.getProperty("keyAlias")
            keyPassword = signing.getProperty("keyPassword")
        }
    }
    buildTypes {
        release {
            // Sem ofuscação: as bibliotecas nativas chamam classes Java pelo nome.
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("own") ?: signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
    buildFeatures { compose = true; buildConfig = true }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.12.00"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.4")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("io.github.webrtc-sdk:android:144.7559.15")
    // UVCAndroid 1.0.13 com correção para câmeras "bulk", como a Osmo Pocket 4. Ver android/uvc/README.md.
    implementation(files("libs/uvcandroid-1.0.13-bulk.aar"))
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("androidx.legacy:legacy-support-v4:1.0.0")
    implementation("cn.hutool:hutool-core:5.8.35")
    implementation("com.google.zxing:core:3.5.3")
    testImplementation("junit:junit:4.13.2")
}
