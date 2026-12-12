# Capture the foreground window (the app in its `shot` layout) to $Out.
# Runs as `powershell -File capture-pane.ps1 -Out <path>` from the menu mod:
# a file, not an inline -Command, because the app's exec mangled the inline
# form ($r.Rt arrived as an array and the subtraction threw), while -File
# scripts (tree.ps1, watch.ps1) have always run clean.
param([string]$Out, [string]$Old)
$ErrorActionPreference = 'Stop'
try {
  Start-Sleep -Milliseconds 350   # let the shot layout settle
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  public struct R { public int L, T, Rt, B; }
}
'@
  $h = [W]::GetForegroundWindow()
  $r = New-Object W+R
  [void][W]::GetWindowRect($h, [ref]$r)
  $bmp = New-Object System.Drawing.Bitmap (($r.Rt - $r.L), ($r.B - $r.T))
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size)
  $g.Dispose()
  $bmp.Save($Out)
  $bmp.Dispose()
} catch {
  Write-Output $_.Exception.Message
}

# Restore the layout from here: the menu copy that started the exec is
# destroyed by the time this process finishes, so its .then never runs —
# but this process itself is alive and free to drive the app through the
# CLI (the exec that owns it has already handed it off; the app's loop is
# idle). The capture is saved by now, so even if this hangs or fails it
# costs nothing. Absolute path: the app's own PATH has no herdr-app.
if ($Old) {
  & 'C:\Users\question\AppData\Local\Programs\herdr-app\herdr-app.exe' do layout.switch --name $Old
}
exit 0
