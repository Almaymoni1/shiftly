# Creates two Windows scheduled tasks for Shiftly. Run once as Administrator.
#   1. "Shiftly start"  — at boot: starts WSL + Docker (and the port forwarding when using Docker
#                         Engine in WSL). Vault stays SEALED after a reboot: someone must run
#                         scripts/unseal.sh with 2 of the 3 keys — by design, see README.
#   2. "Shiftly backup" — every night at 02:30: encrypted backup into BACKUP_DIR.
#Requires -RunAsAdministrator
param(
  [string]$Distro = "Ubuntu-24.04",
  [string]$LinuxUser = $(Read-Host "Ubuntu user name"),
  [string]$RepoPath = "/home/$LinuxUser/shiftly",
  [switch]$DockerDesktop,
  [switch]$Funnel          # Tailscale Funnel mode: no port forwarding needed
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($DockerDesktop) {
  # Docker Desktop starts itself: Settings > General > "Start Docker Desktop when you sign in".
  Write-Host "Docker Desktop: enable 'Start Docker Desktop when you sign in' in its settings."
} else {
  # WSL shuts a distro down when no wsl.exe session is attached, even with Docker running inside.
  # "Shiftly start" starts Docker (+ Tailscale if installed) and keeps one session open for good.
  $inner = "service docker start; (service tailscaled start 2>/dev/null || true); exec sleep infinity"
  $keep = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d $Distro -u root -- sh -c `"$inner`""
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName "Shiftly start" -Action $keep -Trigger (New-ScheduledTaskTrigger -AtStartup) `
    -Settings $settings -RunLevel Highest -User "SYSTEM" -Force | Out-Null
  if (-not $Funnel) {
    $pp = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -Command `"Start-Sleep 30; & '$here\portproxy.ps1' -Distro $Distro`""
    Register-ScheduledTask -TaskName "Shiftly ports" -Action $pp -Trigger (New-ScheduledTaskTrigger -AtStartup) `
      -RunLevel Highest -User "SYSTEM" -Force | Out-Null
  }
}

$backup = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d $Distro -u $LinuxUser -- bash $RepoPath/deploy/onprem/scripts/backup.sh"
Register-ScheduledTask -TaskName "Shiftly backup" -Action $backup -Trigger (New-ScheduledTaskTrigger -Daily -At 2:30am) `
  -RunLevel Highest -Force | Out-Null

# The server must not sleep, or employees can't clock in.
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Write-Host "Tasks registered: 'Shiftly start' (at boot), 'Shiftly backup' (02:30 daily). Sleep disabled on AC power."
