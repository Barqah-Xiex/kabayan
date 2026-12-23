import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val localProperties = Properties().apply {
    val f = rootProject.file("local.properties")
    if (f.exists()) f.inputStream().use { this.load(it) }
}


android {
    namespace = "com.brainxiex.kabayan"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.brainxiex.kabayan"
        minSdk = 26
        targetSdk = 35
        versionCode = 92
        versionName = "1.0.13"
    }

    signingConfigs {
        create("release") {
            storeFile = rootProject.file(localProperties.getProperty("kabayan.storeFile", "release.keystore"))
            storePassword = localProperties.getProperty("kabayan.storePassword", "")
            keyAlias = localProperties.getProperty("kabayan.keyAlias", "kabayan")
            keyPassword = localProperties.getProperty("kabayan.keyPassword", "")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { viewBinding = false }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
}
