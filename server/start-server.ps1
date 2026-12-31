param(
  [string]$MusicDir = "C:\Users\USER\Desktop\MusicsMuhd",
  [int]$Port = 8787,
  [string]$Token = ""
)

$deno = Get-Command deno -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $deno) {
  $candidate = "C:\Users\USER\AppData\Local\Microsoft\WinGet\Packages\DenoLand.Deno_Microsoft.Winget.Source_8wekyb3d8bbwe\deno.exe"
  if (Test-Path $candidate) { $deno = $candidate }
}
if (-not $deno) {
  Write-Host "Deno not found. Install it with: winget install DenoLand.Deno" -ForegroundColor Red
  exit 1
}

$lanIp = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -notmatch 'Loopback|vEthernet|WSL' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1 -ExpandProperty IPAddress)
$scriptPath = Join-Path $PSScriptRoot "stream.ts"

Write-Host ""
Write-Host "=== DengarLah Local Audio Streamer ===" -ForegroundColor Magenta
Write-Host "Music Folder : $MusicDir"
Write-Host "Local URL    : http://localhost:$Port"
if ($lanIp) {
  Write-Host "Wi-Fi URL    : http://${lanIp}:$Port" -ForegroundColor Cyan
}
Write-Host ""
Write-Host "NOTE: Because GitHub Pages uses HTTPS, mobile browsers require an HTTPS stream URL." -ForegroundColor Yellow
Write-Host "For instant HTTPS from anywhere (even on mobile data), run in a 2nd terminal:" -ForegroundColor Yellow
Write-Host "  cloudflared tunnel --url http://localhost:$Port" -ForegroundColor Green
Write-Host "Then open: https://nightmarecode.github.io/DengarLah/?src=<your-trycloudflare-url>" -ForegroundColor Green
Write-Host ""

$argsList = @("run", "--allow-net", "--allow-read=$MusicDir", $scriptPath, "--dir", $MusicDir, "--port", "$Port")
if ($Token) { $argsList += @("--token", $Token) }
& $deno @argsList
