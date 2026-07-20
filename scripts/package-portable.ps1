$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$env:npm_config_registry = 'https://registry.npmmirror.com'

$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw '项目构建失败' }
  $release = Join-Path $root 'release'
  $resolvedRoot = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
  $resolvedRelease = [IO.Path]::GetFullPath($release)
  if (-not $resolvedRelease.StartsWith($resolvedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw '发布目录超出工作区，拒绝清理' }
  if (Test-Path -LiteralPath $release) { Remove-Item -LiteralPath $release -Recurse -Force }
  New-Item -ItemType Directory -Path $release | Out-Null
  $icon = Join-Path $root 'assets\app.ico'
  npx electron-packager . '本地相册备份' --platform=win32 --arch=x64 --out=$release --overwrite --prune=true --icon=$icon --ignore='^/(build|release|native|scripts|src|call-word\.md)($|/)' --extra-resource='dist/native'
  if ($LASTEXITCODE -ne 0) { throw '生成便携目录失败' }
  $packageDir = Get-ChildItem -LiteralPath $release -Directory | Select-Object -First 1
  if (-not $packageDir) { throw '未找到便携目录' }
  $zip = Join-Path $release '本地相册备份-win32-x64.zip'
  Compress-Archive -Path (Join-Path $packageDir.FullName '*') -DestinationPath $zip -CompressionLevel Optimal
  Write-Host "便携包已生成：$zip"
} finally { Pop-Location }
