plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

val configuredCompileSdk = (project.findProperty("pastracker.compileSdk") as String?)?.toIntOrNull() ?: 35
val configuredTargetSdk = (project.findProperty("pastracker.targetSdk") as String?)?.toIntOrNull() ?: 35
val releaseBuildNumber = providers.gradleProperty("releaseBuildNumber").map { value ->
    val number = value.toIntOrNull()
    require(number != null && number in 1..2_099_999_999) {
        "releaseBuildNumber must be an integer from 1 to 2099999999."
    }
    number
}.getOrElse(0)

android {
    namespace = "dev.pastracker.android"
    compileSdk = configuredCompileSdk
    ndkVersion = "28.2.13676358"

    defaultConfig {
        applicationId = "dev.pastracker.android"
        minSdk = 34
        targetSdk = configuredTargetSdk
        versionCode = 1 + releaseBuildNumber
        versionName = "0.1.$releaseBuildNumber"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            isMinifyEnabled = false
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
        compose = true
        buildConfig = true
    }

    packaging {
        jniLibs {
            // Mandatory for Android 15-17 16KB page-aligned uncompressed .so loading
            useLegacyPackaging = false
        }
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    val composeBom = platform("androidx.compose:compose-bom:2025.04.00")
    implementation(composeBom)
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    implementation("com.squareup.okhttp3:okhttp:5.0.0-alpha.14")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.0")
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
}
