# PROTOTYPE. Saves a picture of one window about every -IntervalMs milliseconds, to record a run in
# the user's own browser, where Playwright cannot record. PrintWindow asks the window to draw
# itself, so it captures only that window, even when another window covers it.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File capture-window.ps1 -Hwnd <id> -Out <folder>
#
# Each file is named f<number>_<milliseconds since the start>.jpg, so a video can keep the real
# timing. Stops when a file named "stop" appears in -Out, or after -MaxFrames pictures.
param([long]$Hwnd, [string]$Out, [int]$IntervalMs = 300, [int]$MaxFrames = 3000)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
}
"@
# -4 is per-monitor awareness. Without it, a window on a monitor with a different scale than the
# main one reports a smaller size than it draws at, and the picture loses its right and bottom.
[Win]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null
New-Item -ItemType Directory -Force $Out | Out-Null
$clock = [System.Diagnostics.Stopwatch]::StartNew()
for ($i = 0; $i -lt $MaxFrames -and -not (Test-Path "$Out\stop"); $i++) {
  $r = New-Object Win+RECT
  [Win]::GetWindowRect([IntPtr]$Hwnd, [ref]$r) | Out-Null
  $w = $r.R - $r.L; $h = $r.B - $r.T
  if ($w -gt 0 -and $h -gt 0) {
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $dc = $g.GetHdc()
    # 2 is PW_RENDERFULLCONTENT, which browsers need to return their GPU-drawn content.
    [Win]::PrintWindow([IntPtr]$Hwnd, $dc, 2) | Out-Null
    $g.ReleaseHdc($dc); $g.Dispose()
    # JPEG, because encoding a PNG of a large window takes longer than the interval.
    $bmp.Save(("{0}\f{1:D5}_{2}.jpg" -f $Out, $i, $clock.ElapsedMilliseconds), [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $bmp.Dispose()
  }
  Start-Sleep -Milliseconds $IntervalMs
}
