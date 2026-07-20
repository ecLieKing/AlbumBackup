$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class NativeIcon {
  [DllImport("user32.dll", SetLastError = true)] public static extern bool DestroyIcon(IntPtr handle);
}
'@

$root = Split-Path -Parent $PSScriptRoot
$assetDirectory = Join-Path $root 'assets'
New-Item -ItemType Directory -Path $assetDirectory -Force | Out-Null
$target = Join-Path $assetDirectory 'app.ico'

$bitmap = [Drawing.Bitmap]::new(256, 256, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
$graphics = [Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([Drawing.Color]::Transparent)
$graphics.FillEllipse([Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(255, 29, 68, 43)), 8, 8, 240, 240)
$graphics.FillEllipse([Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(255, 169, 211, 169)), 52, 52, 152, 152)
$graphics.FillRectangle([Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(255, 29, 68, 43)), 101, 101, 54, 54)
$handle = $bitmap.GetHicon()
$icon = [Drawing.Icon]::FromHandle($handle)
$stream = [IO.File]::Create($target)
try { $icon.Save($stream) } finally { $stream.Dispose(); $icon.Dispose(); $graphics.Dispose(); $bitmap.Dispose(); [NativeIcon]::DestroyIcon($handle) | Out-Null }
Write-Host "应用图标已生成：$target"
