# Windows 10 + Docker Engine inside WSL2 only (NOT needed with Docker Desktop).
# WSL2 runs behind NAT with an address that changes at every boot, so Windows must forward the
# public ports 80/443 to it. Run as Administrator; register-tasks.ps1 runs it at every start-up.
#Requires -RunAsAdministrator
param([string]$Distro = "Ubuntu-24.04")
$ErrorActionPreference = "Stop"
$ip = (wsl -d $Distro -- hostname -I).Trim().Split(" ")[0]
if (-not $ip) { throw "WSL distro $Distro is not running" }
foreach ($port in 80, 443) {
  netsh interface portproxy delete v4tov4 listenport=$port listenaddress=0.0.0.0 2>$null | Out-Null
  netsh interface portproxy add v4tov4 listenport=$port listenaddress=0.0.0.0 connectport=$port connectaddress=$ip | Out-Null
}
foreach ($port in 80, 443) {
  $name = "Shiftly HTTPS $port"
  if (-not (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any | Out-Null
  }
}
Write-Host "Forwarding 80/443 -> WSL $ip"
