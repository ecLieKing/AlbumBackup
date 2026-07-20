$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$env:npm_config_registry = 'https://registry.npmmirror.com'

npm ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw '从国内镜像安装依赖失败；不会回退到境外源' }

$electron = Join-Path (Split-Path -Parent $PSScriptRoot) 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path -LiteralPath $electron)) {
  node (Join-Path (Split-Path -Parent $PSScriptRoot) 'node_modules\electron\install.js')
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electron)) { throw '从国内镜像下载 Electron 二进制失败' }
}
