# ============================================================
# Re-link the repo's scripts/ folder into the DSH web frontend
# dist, so the harness's own server (port 3080) serves the
# userscripts at:
#   http://127.0.0.1:3080/userscripts/<name>.user.js
#
# Run this whenever dsh is reinstalled/updated (npm wipes
# node_modules, which removes the junction). Idempotent:
# safe to run any time.
# ============================================================
$ErrorActionPreference = 'Stop'

$dist = 'C:\Users\ashsu\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-web-frontend\dist'
$link = Join-Path $dist 'userscripts'
$target = 'D:\code\site-utils\scripts'

if (-not (Test-Path $dist)) {
    Write-Host "ERROR: dsh dist not found at:`n  $dist" -ForegroundColor Red
    Write-Host 'Is dsh installed? (npm i -g @deepseek-ai/dsh)'
    exit 1
}
if (-not (Test-Path $target)) {
    Write-Host "ERROR: scripts folder not found at:`n  $target" -ForegroundColor Red
    exit 1
}

# remove existing link (file, junction or directory) if present
if (Test-Path $link) {
    $item = Get-Item $link -Force
    if ($item.LinkType -eq 'Junction') {
        (Get-Item $link).Delete()   # deletes the junction only, never the target
    } else {
        Remove-Item $link -Recurse -Force
    }
    Write-Host "Removed previous entry: $link"
}

New-Item -ItemType Junction -Path $link -Target $target | Out-Null
Write-Host "Junction created: $link" -ForegroundColor Green
Write-Host "  -> $target"
Write-Host ''
Write-Host 'Verifying via the running harness (port 3080)...'
try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3080/userscripts/goofish-bought-collector.user.js' -UseBasicParsing -TimeoutSec 5
    Write-Host "  OK: $($r.StatusCode) $($r.Headers['Content-Type']) ($($r.Content.Length) bytes)" -ForegroundColor Green
} catch {
    Write-Host "  Note: harness not reachable right now. The junction is in place; it will serve once 'dsh web' is running." -ForegroundColor Yellow
}
