$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:VSCMD_SKIP_SENDTELEMETRY = '1'
# 某些受管终端会同时注入 Path/PATH；MSBuild 的旧 Hashtable 无法处理大小写重复键。
$normalizedPath = $env:Path
Remove-Item Env:Path -ErrorAction SilentlyContinue
Remove-Item Env:PATH -ErrorAction SilentlyContinue
$env:Path = $normalizedPath

$root = Split-Path -Parent $PSScriptRoot
$build = Join-Path $root 'build\native'
$generator = 'Visual Studio 18 2026'

cmake -S (Join-Path $root 'native') -B $build -G $generator -A x64 '-DCMAKE_SYSTEM_VERSION=10.0.26100.0'
if ($LASTEXITCODE -ne 0) { throw 'CMake 配置 WPD 辅助进程失败' }
cmake --build $build --config Release --parallel
if ($LASTEXITCODE -ne 0) { throw '编译 WPD 辅助进程失败' }

$helper = Join-Path $root 'dist\native\wpd-helper.exe'
if (-not (Test-Path -LiteralPath $helper)) { throw "未生成 WPD 辅助进程：$helper" }
Write-Host "WPD 辅助进程已生成：$helper"
