<#
.SYNOPSIS
Generates the Agent Control Center icon files.

.DESCRIPTION
Draws a rounded square with a diagonal indigo-to-violet gradient (#4F46E5 to #7C3AED) and a white ">_"
prompt glyph using System.Drawing, then writes:
  desktop/AgentControlCenter.Desktop/app.ico  (16, 24, 32, 48, 64, 128 and 256 px, PNG-encoded frames)
  desktop/assets/icon-256.png
Works in Windows PowerShell 5.1 and in PowerShell 7 on Windows. If System.Drawing fails to load in pwsh, run:
  powershell.exe -NoProfile -File desktop/tools/make-icon.ps1
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$desktopDir = Split-Path -Parent $PSScriptRoot
$icoPath = Join-Path $desktopDir 'AgentControlCenter.Desktop\app.ico'
$pngPath = Join-Path $desktopDir 'assets\icon-256.png'
$sizes = @(16, 24, 32, 48, 64, 128, 256)

function New-RoundedRectanglePath([System.Drawing.RectangleF]$Rect, [single]$Radius) {
    $d = $Radius * 2
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc($Rect.X, $Rect.Y, $d, $d, 180, 90)
    $path.AddArc($Rect.Right - $d, $Rect.Y, $d, $d, 270, 90)
    $path.AddArc($Rect.Right - $d, $Rect.Bottom - $d, $d, $d, 0, 90)
    $path.AddArc($Rect.X, $Rect.Bottom - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function New-IconBitmap([int]$Size) {
    $bitmap = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $g.Clear([System.Drawing.Color]::Transparent)

        # Rounded square; larger sizes get a small inset so the anti-aliased edge is not clipped.
        $inset = [single][Math]::Floor($Size / 32)
        $side = [single]($Size - 2 * $inset)
        $rect = New-Object System.Drawing.RectangleF($inset, $inset, $side, $side)
        $path = New-RoundedRectanglePath $rect ([single]($side * 0.22))
        $from = [System.Drawing.ColorTranslator]::FromHtml('#4F46E5')
        $to = [System.Drawing.ColorTranslator]::FromHtml('#7C3AED')
        $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $from, $to, [single]45)
        $brush.WrapMode = [System.Drawing.Drawing2D.WrapMode]::TileFlipXY
        $g.FillPath($brush, $path)
        $brush.Dispose()
        $path.Dispose()

        # ">_" drawn as strokes: chevron left of center, underscore on its baseline, so the glyph leans left.
        $stroke = if ($Size -le 24) { $side * 0.13 } else { $side * 0.095 }
        $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, [single]$stroke)
        $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
        $x = { param([double]$f) [single]($inset + $f * $side) }
        $chevron = [System.Drawing.PointF[]]@(
            (New-Object System.Drawing.PointF((& $x 0.23), (& $x 0.31))),
            (New-Object System.Drawing.PointF((& $x 0.43), (& $x 0.50))),
            (New-Object System.Drawing.PointF((& $x 0.23), (& $x 0.69)))
        )
        $g.DrawLines($pen, $chevron)
        $g.DrawLine($pen, (& $x 0.51), (& $x 0.69), (& $x 0.73), (& $x 0.69))
        $pen.Dispose()
    }
    finally {
        $g.Dispose()
    }
    return $bitmap
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $pngPath) | Out-Null

$frames = New-Object System.Collections.Generic.List[object]
foreach ($size in $sizes) {
    $bitmap = New-IconBitmap $size
    try {
        $stream = New-Object System.IO.MemoryStream
        $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
        $frames.Add([pscustomobject]@{ Size = $size; Bytes = $stream.ToArray() })
        if ($size -eq 256) {
            $bitmap.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
        }
    }
    finally {
        $bitmap.Dispose()
    }
}

# ICO layout: ICONDIR header, one 16-byte ICONDIRENTRY per frame, then the PNG payloads.
$ico = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter($ico)
$writer.Write([UInt16]0)                 # reserved
$writer.Write([UInt16]1)                 # resource type: icon
$writer.Write([UInt16]$frames.Count)
$offset = 6 + 16 * $frames.Count
foreach ($frame in $frames) {
    $dimension = if ($frame.Size -ge 256) { 0 } else { $frame.Size }  # 0 encodes 256
    $writer.Write([byte]$dimension)      # width
    $writer.Write([byte]$dimension)      # height
    $writer.Write([byte]0)               # palette colors
    $writer.Write([byte]0)               # reserved
    $writer.Write([UInt16]1)             # color planes
    $writer.Write([UInt16]32)            # bits per pixel
    $writer.Write([UInt32]$frame.Bytes.Length)
    $writer.Write([UInt32]$offset)
    $offset += $frame.Bytes.Length
}
foreach ($frame in $frames) {
    $writer.Write([byte[]]$frame.Bytes)
}
$writer.Flush()
[System.IO.File]::WriteAllBytes($icoPath, $ico.ToArray())
$writer.Dispose()

Write-Host "Wrote $icoPath"
Write-Host "Wrote $pngPath"
