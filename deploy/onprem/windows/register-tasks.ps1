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
  [switch]$DockerDesktop
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($DockerDesktop) {
  # Docker Desktop starts itself: Settings > General > "Start Docker Desktop when you sign in".
  Write-Host "Docker Desktop: enable 'Start Docker Desktop when you sign in' in its settings."
} else {
  $cmd = "wsl -d $Distro -u root -- service docker start; & '$here\portproxy.ps1' -Distro $Distro"
  $start = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -Command `"$cmd`""
  Register-ScheduledTask -TaskName "Shiftly start" -Action $start -Trigger (New-ScheduledTaskTrigger -AtStartup) `
    -RunLevel Highest -User "SYSTEM" -Force | Out-Null
}

$backup = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d $Distro -u $LinuxUser -- bash $RepoPath/deploy/onprem/scripts/backup.sh"
Register-ScheduledTask -TaskName "Shiftly backup" -Action $backup -Trigger (New-ScheduledTaskTrigger -Daily -At 2:30am) `
  -RunLevel Highest -Force | Out-Null

# The server must not sleep, or employees can't clock in.
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Write-Host "Tasks registered: 'Shiftly start' (at boot), 'Shiftly backup' (02:30 daily). Sleep disabled on AC power."
