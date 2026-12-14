# Cross-compile pastracker-android-ffi for Android OS 17 (arm64-v8a) with mandatory 16KB ELF page alignment
param(
    [string]$NdkDir = "$env:ANDROID_HOME\ndk\28.2.13676358"
)

$ErrorActionPreference = "Stop"
$ndkBin = Join-Path $NdkDir "toolchains\llvm\prebuilt\windows-x86_64\bin"
$clang = Join-Path $ndkBin "aarch64-linux-android34-clang.cmd"
$ar = Join-Path $ndkBin "llvm-ar.exe"
$env:CC_aarch64_linux_android = $clang
$env:AR_aarch64_linux_android = $ar
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $clang
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_AR = $ar

cargo build --locked -p pastracker-android-ffi --target aarch64-linux-android --release
if ($LASTEXITCODE -ne 0) {
    throw "cargo build failed with exit code $LASTEXITCODE"
}

$targetRoot = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $PSScriptRoot "..\..\..\target" }
$soPath = Join-Path $targetRoot "aarch64-linux-android\release\libpastracker_ffi.so"
if (-not (Test-Path $soPath)) {
    throw "Could not find compiled libpastracker_ffi.so at $soPath"
}

Write-Output "Verifying 16KB (0x4000) ELF PT_LOAD alignment..."
& (Join-Path $ndkBin "llvm-readelf.exe") -l $soPath | Select-String "LOAD"

$jniOut = Join-Path $PSScriptRoot "..\app\src\main\jniLibs\arm64-v8a"
New-Item -ItemType Directory -Force $jniOut | Out-Null
Copy-Item $soPath (Join-Path $jniOut "libpastracker_ffi.so") -Force
Write-Output "Copied libpastracker_ffi.so -> $jniOut"
