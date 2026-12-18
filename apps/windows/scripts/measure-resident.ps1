# PowerShell 7. Run against a release build, with no existing history or cloud endpoint.
# -TestWindow reopens the dashboard in maximized and normal states. Only this test's processes are measured.
[CmdletBinding()]
param(
    [string]$Exe,
    [ValidateRange(1, 3600)][int]$Seconds = 30,
    [switch]$TestWindow
)

$ErrorActionPreference = 'Stop'
if (-not $Exe) {
    Push-Location -LiteralPath "$PSScriptRoot\..\..\.."
    try {
        $metadata = cargo metadata --locked --no-deps --format-version 1 | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0) { throw 'Failed to resolve the Cargo target directory.' }
        $Exe = Join-Path $metadata.target_directory 'release\pastracker-windows-tauri.exe'
    } finally {
        Pop-Location
    }
}
$exePath = (Resolve-Path -LiteralPath $Exe).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ("pastracker-measure-" + [guid]::NewGuid().ToString("N"))
$db = Join-Path $root 'Pastracker\pastracker.db'
$original = $env:LOCALAPPDATA
if (-not ('PastrackerTestWindow' -as [type])) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class PastrackerTestWindow {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr FindWindow(string name, string title);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")]
    public static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")]
    public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string name, string title);
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int left, top, right, bottom; }
    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int x, y; }
    [DllImport("user32.dll")]
    private static extern IntPtr ChildWindowFromPoint(IntPtr hwnd, POINT point);

    // Wait for Tauri to install the resize overlay, then hit-test the top-right
    // pixel of the close button without moving the mouse or requiring focus.
    public static bool? ResizeBorderAtCorner(IntPtr hwnd) {
        var border = FindWindowEx(hwnd, IntPtr.Zero, "TAURI_DRAG_RESIZE_BORDERS", null);
        if (border == IntPtr.Zero || !GetClientRect(hwnd, out var rect)) return null;
        var target = ChildWindowFromPoint(hwnd, new POINT { x = rect.right - 1, y = 0 });
        if (target == IntPtr.Zero || target == hwnd) return null;
        return target == border;
    }
}
'@
}

function Get-ResidentChildren {
    Get-CimInstance Win32_Process -Filter "ParentProcessId = $($resident.Id)" |
        Where-Object { $_.ExecutablePath -eq $exePath }
}

function Measure-ResidentProcess([string]$stage) {
    $resident.Refresh()
    if ($resident.HasExited) { throw 'Resident exited early' }
    $cpu = $resident.TotalProcessorTime
    $watch = [Diagnostics.Stopwatch]::StartNew()
    Start-Sleep -Seconds $Seconds
    $resident.Refresh()
    $ms = ($resident.TotalProcessorTime - $cpu).TotalMilliseconds
    [pscustomobject]@{
        Stage = $stage
        WorkingSetMiB = [Math]::Round($resident.WorkingSet64 / 1MB, 2)
        PrivateMiB = [Math]::Round($resident.PrivateMemorySize64 / 1MB, 2)
        Threads = $resident.Threads.Count
        CpuMilliseconds = $ms
        CpuPercent = [Math]::Round(100 * $ms / $watch.Elapsed.TotalMilliseconds / [Environment]::ProcessorCount, 5)
        Seconds = $Seconds
    }
}

function Invoke-AnotherLaunch([switch]$Background) {
    $options = @{ FilePath = $exePath; WindowStyle = 'Hidden'; PassThru = $true }
    if ($Background) { $options.ArgumentList = '--background' }
    $other = Start-Process @options
    if (!$other.WaitForExit(5000) -or $other.ExitCode -ne 0) { throw 'Single instance check failed' }
}

function Wait-Dashboard {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($watch.Elapsed.TotalSeconds -lt 15) {
        $children = @(Get-ResidentChildren)
        if ($children.Count -gt 1) { throw 'More than one dashboard process' }
        if ($children.Count -eq 1) {
            $ui = Get-Process -Id $children[0].ProcessId -ErrorAction SilentlyContinue
            if ($ui.MainWindowHandle -ne 0 -and $ui.MainWindowTitle -eq 'Pastracker') { return $ui }
        }
        Start-Sleep -Milliseconds 100
    }
    throw 'Dashboard did not open'
}

function Open-DashboardFromTray {
    # Simulate the left click sent to tray::CALLBACK (WM_APP + 2, WM_LBUTTONUP).
    if (![PastrackerTestWindow]::PostMessageW($hwnd, 0x8002, 1, 0x0202)) { throw 'Tray click failed' }
    Wait-Dashboard
}

function Assert-DashboardMaximized([Diagnostics.Process]$Ui, [bool]$Expected) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($watch.Elapsed.TotalSeconds -lt 5 -and !$Ui.HasExited) {
        $zoomed = [PastrackerTestWindow]::IsZoomed($Ui.MainWindowHandle)
        $border = [PastrackerTestWindow]::ResizeBorderAtCorner($Ui.MainWindowHandle)
        if ($zoomed -eq $Expected -and $border -eq !$Expected) { return }
        Start-Sleep -Milliseconds 50
    }
    throw "Expected dashboard maximized state to be $Expected (IsZoomed=$zoomed, resize border=$border)"
}

$hwnd = [IntPtr]::Zero
try {
    $env:LOCALAPPDATA = $root
    $resident = Start-Process -FilePath $exePath -ArgumentList '--background' -WindowStyle Hidden -PassThru
    Start-Sleep -Seconds 5
    $hwnd = [PastrackerTestWindow]::FindWindow('PastrackerWinCollectorClass', $db)
    [uint32]$owner = 0
    [void][PastrackerTestWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
    if ($hwnd -eq 0 -or $owner -ne $resident.Id) { throw 'Missing resident HWND' }
    Invoke-AnotherLaunch -Background
    if (@(Get-ResidentChildren).Count -or (Test-Path -LiteralPath (Join-Path $root 'Pastracker\icon-cache'))) {
        throw 'Background startup initialized the dashboard'
    }
    Measure-ResidentProcess 'Background'
    if ($TestWindow) {
        Invoke-AnotherLaunch
        $first = Wait-Dashboard
        Invoke-AnotherLaunch
        if ((Wait-Dashboard).Id -ne $first.Id) { throw 'Duplicate launch did not reuse the UI' }
        Start-Sleep -Seconds 2
        $web = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
            Where-Object { $_.CommandLine -like "*$root*" })
        if (!$web.Count) { throw 'No WebView2 found for the test profile' }
        Assert-DashboardMaximized $first $false
        # WM_SYSCOMMAND, SC_MAXIMIZE
        [void][PastrackerTestWindow]::PostMessageW($first.MainWindowHandle, 0x0112, 0xF030, 0)
        Assert-DashboardMaximized $first $true
        if (!$first.CloseMainWindow() -or !$first.WaitForExit(10000)) { throw 'Dashboard did not exit' }
        Start-Sleep -Seconds 5
        if (@(Get-ResidentChildren).Count -or @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
            Where-Object { $_.CommandLine -like "*$root*" }).Count) { throw 'UI or WebView2 remained after close' }
        Measure-ResidentProcess 'After close'
        $second = Open-DashboardFromTray
        Assert-DashboardMaximized $second $true
        # WM_SYSCOMMAND, SC_RESTORE
        [void][PastrackerTestWindow]::PostMessageW($second.MainWindowHandle, 0x0112, 0xF120, 0)
        Assert-DashboardMaximized $second $false
        if (!$second.CloseMainWindow() -or !$second.WaitForExit(10000)) { throw 'Restored dashboard did not exit' }
        $third = Open-DashboardFromTray
        Assert-DashboardMaximized $third $false
    }
} finally {
    $env:LOCALAPPDATA = $original
    if ($resident -and !$resident.HasExited) {
        if ($hwnd -ne 0 -and $owner -eq $resident.Id) {
            [void][PastrackerTestWindow]::PostMessageW($hwnd, 0x0010, 0, 0)
        }
        if (!$resident.WaitForExit(10000)) {
            $resident.Kill()
            throw 'Test resident failed to stop gracefully'
        }
    }
    if ($third -and !$third.WaitForExit(10000)) { throw 'Dashboard outlived resident' }
    # WebView's profile files may still be in use briefly after its parent exits.
    for ($i = 0; $i -lt 40; $i++) {
        $remaining = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
            Where-Object { $_.CommandLine -like "*$root*" })
        if (!$remaining.Count) { break }
        Start-Sleep -Milliseconds 250
    }
    if (Test-Path -LiteralPath $root) {
        $resolved = (Resolve-Path -LiteralPath $root).Path
        if ((Split-Path -Parent $resolved) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
            (Split-Path -Leaf $resolved) -match '^pastracker-measure-[0-9a-f]{32}$') {
            Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction Continue
        }
    }
}
