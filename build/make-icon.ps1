# 生成应用图标：build/icon.png（1024）与 build/icon.ico（多尺寸）
# 用法：pwsh -File build/make-icon.ps1
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root 'build'
New-Item -ItemType Directory -Path $outDir -Force | Out-Null

$size = 1024
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$g.InterpolationMode = 'HighQualityBicubic'
$g.PixelOffsetMode = 'HighQuality'
$g.Clear([System.Drawing.Color]::Transparent)

# ---- 圆角矩形底板（渐变 #1D4ED8 → #2563EB → #3B82F6 对角）----
$r = 232
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$d = $r * 2
$path.AddArc(0, 0, $d, $d, 180, 90)
$path.AddArc($size - $d, 0, $d, $d, 270, 90)
$path.AddArc($size - $d, $size - $d, $d, $d, 0, 90)
$path.AddArc(0, $size - $d, $d, $d, 90, 90)
$path.CloseFigure()

$rect = New-Object System.Drawing.Rectangle(0, 0, $size, $size)
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.Color]::FromArgb(255, 23, 58, 150), [System.Drawing.Color]::FromArgb(255, 59, 130, 246), 45.0)
$g.FillPath($brush, $path)

# ---- 白色 M（用粗描边保证笔画等宽、折角干净）----
$apPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 104
$apPen.StartCap = 'Flat'
$apPen.EndCap = 'Flat'
$apPen.LineJoin = 'Miter'
$apPen.MiterLimit = 4
$mPath = New-Object System.Drawing.Drawing2D.GraphicsPath
$mPath.AddLine(368, 640, 368, 262)
$mPath.AddLine(368, 262, 512, 486)
$mPath.AddLine(512, 486, 656, 262)
$mPath.AddLine(656, 262, 656, 640)
$g.DrawPath($apPen, $mPath)

# ---- 底部向下箭头（暗示「向下读」，与 M 留出清晰间距）----
$arrowPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 38
$arrowPen.StartCap = 'Round'
$arrowPen.EndCap = 'Round'
$arrowPen.LineJoin = 'Round'
$g.DrawLine($arrowPen, 512, 716, 512, 790)
$g.DrawLine($arrowPen, 464, 746, 512, 794)
$g.DrawLine($arrowPen, 560, 746, 512, 794)

$g.Dispose()

$pngPath = Join-Path $outDir 'icon.png'
$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)

# ---- 多尺寸 ICO（PNG 压缩格式）----
$sizes = @(256, 128, 64, 48, 32, 16)
$frames = @()
foreach ($s in $sizes) {
  $small = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $sg = [System.Drawing.Graphics]::FromImage($small)
  $sg.SmoothingMode = 'HighQuality'
  $sg.InterpolationMode = 'HighQualityBicubic'
  $sg.PixelOffsetMode = 'HighQuality'
  $sg.DrawImage($bmp, 0, 0, $s, $s)
  $sg.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $small.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $frames += , @{ size = $s; bytes = $ms.ToArray() }
  $ms.Dispose()
  $small.Dispose()
}
$bmp.Dispose()

$icoPath = Join-Path $outDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)              # reserved
$bw.Write([UInt16]1)              # type = icon
$bw.Write([UInt16]$frames.Count)  # count
$offset = 6 + 16 * $frames.Count
foreach ($f in $frames) {
  $dim = if ($f.size -ge 256) { 0 } else { $f.size }
  $bw.Write([Byte]$dim)
  $bw.Write([Byte]$dim)
  $bw.Write([Byte]0)              # palette
  $bw.Write([Byte]0)              # reserved
  $bw.Write([UInt16]1)            # planes
  $bw.Write([UInt16]32)           # bpp
  $bw.Write([UInt32]$f.bytes.Length)
  $bw.Write([UInt32]$offset)
  $offset += $f.bytes.Length
}
foreach ($f in $frames) { $bw.Write($f.bytes) }
$bw.Flush()
$bw.Dispose()
$fs.Dispose()

"icon.png: " + (Get-Item $pngPath).Length + " B"
"icon.ico: " + (Get-Item $icoPath).Length + " B"

