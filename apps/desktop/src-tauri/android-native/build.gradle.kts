import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// 独立成 com.android.library 的原因：
//   1. 悬浮窗是纯 Android 能力（WindowManager / FileObserver / 前台 Service），
//      与 Tauri 的 app 模块只通过「私有目录文件协议」通信，不需要 JNI 或 Tauri Plugin；
//   2. 独立模块可在不触碰 tauri.conf.json / Rust 桥接层的前提下单独演进，
//      也不会把 Android SDK 依赖泄漏进桌面端构建。
// 不复用桌面端 pet 代码：桌面 pet 是 Tauri 的 DOM/WebView 窗口，
//   依赖浏览器布局与前端状态管理，无法在 Android WindowManager 上直接复用。
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.zhuomiancidian.overlay"
    // 与注入脚本一致降到 36：CI 已安装 platforms;android-36 / build-tools;36.0.0，
    // 且 Tauri 新版插件与 androidx.activity 1.10.1 要求 compileSdk >= 36。
    compileSdk = 36

    defaultConfig {
        // 与 tauri.android.conf.json 的 minSdkVersion = 24 保持一致。
        minSdk = 24
        // Tauri 通过反射实例化 mobile plugin，混淆时必须保留入口类。
        consumerProguardFiles("consumer-rules.pro")
        // 不要在这里写 targetSdk：com.android.library 没有该 DSL 属性
        // （AGP 8+ 且模块无 baseExtension，KTS 脚本编译期即报 Unresolved reference），
        // targetSdk 只由 app 模块决定；库模块的消费方也在 app 里。
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    // JSON 解析使用 Android 平台自带的 org.json，不引入第三方库：
    //   减少依赖面，避免与 app 模块的 Tauri / Kotlin 依赖版本冲突。
    implementation(project(":tauri-android"))
}
