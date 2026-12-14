# Pastracker

## Android APK のビルド

### GitHub Actions でビルド

GitHub の **Actions → Build Android APK → Run workflow** で対象ブランチと **APK build type** を選んで実行します。このワークフローは手動でのみ起動します。

- **`debug`** は実行結果の **Artifacts → pastracker-android-debug** にデバッグ署名済みの `app-debug.apk` を格納します。
- **`release`** は GitHub の **Releases** に `android-v<バージョン名>` タグで公開します。**Assets** の `pastracker-android-v<バージョン名>.apk` は配布用の鍵で署名済みです。ダウンロードした APK を端末で開いてインストールできます。既存のデバッグ版には署名が異なるため上書きできません。

リリース APK のバージョン名は `0.1.<ワークフローの実行番号>`、内部バージョン番号（`versionCode`）は実行番号に 1 を足した値です。実行番号はデバッグビルドでも進み、同じ実行を再実行すると同じ番号を使います。

配布用の鍵は GitHub Actions のシークレット（**Settings → Secrets and variables → Actions**）で管理します。

- `ANDROID_RELEASE_KEYSTORE_BASE64`: エイリアス `pastracker-release` を含む PKCS#12 キーストアの Base64 表現
- `ANDROID_RELEASE_KEYSTORE_PASSWORD`: キーストアと鍵に共通のパスワード

リリース版を上書き更新できるよう、同じ鍵を使い続けます。初回のみローカルでキーストアを作成し、Base64 文字列をシークレットへ登録します（`.p12` ファイル自体はリポジトリへコミットしません）。

```powershell
keytool -genkeypair -v `
  -storetype PKCS12 `
  -keystore pastracker-release.p12 `
  -alias pastracker-release `
  -keyalg RSA -keysize 4096 -validity 10000

[Convert]::ToBase64String([IO.File]::ReadAllBytes('pastracker-release.p12')) | Set-Clipboard
```

### Windows でローカルビルド

Windows 上でビルドするには、Rust (`aarch64-linux-android` ターゲット追加済み)、JDK 17、Android SDK Platform 35、Android SDK Build-Tools 35.0.0、Android NDK `28.2.13676358` を用意し、`ANDROID_HOME` と `JAVA_HOME` を設定します。

```powershell
rustup target add aarch64-linux-android

# Rust ネイティブライブラリ (libpastracker_ffi.so) をビルドして jniLibs へ配置
.\apps\android\scripts\build-rust-jni.ps1

# Gradle Wrapper でデバッグ APK をビルド
Push-Location apps\android
try {
    .\gradlew.bat --no-daemon :app:assembleDebug
} finally {
    Pop-Location
}
```

APK の出力先は `apps/android/app/build/outputs/apk/debug/app-debug.apk` です。
