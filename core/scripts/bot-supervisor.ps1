# QQ farm bot supervisor (action script of the logon-start scheduled task).
#
# Notes:
# - This file must stay pure ASCII. Windows PowerShell 5.1 reads BOM-less scripts
#   using the ANSI code page, so non-ASCII text can end up garbled or break parsing.
# - When the bot process exits (crash / killed / port conflict), wait 30 seconds and
#   start it again.
# - Before starting, check whether port 3007 is already in use; if so, skip the
#   start so two instances never race for the same port.
# - Logs go to core/data/logs/ so the panel can show them and problems stay diagnosable.
#
# Why not rely on the scheduled task's own "restart on failure": when the process is
# killed externally, Task Scheduler records it as "terminated by the user" instead of
# "failed" and does not restart it. The self-healing has to live in this loop.

$ErrorActionPreference = 'Continue'
$coreDir = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $coreDir 'data\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$supervisorLog = Join-Path $logDir 'supervisor.log'
$botStdoutLog = Join-Path $logDir 'bot-stdout.log'

function Write-SupervisorLog([string]$Message) {
    $line = "{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path $supervisorLog -Value $line -Encoding utf8
}

Write-SupervisorLog 'supervisor started'

while ($true) {
    $busy = Get-NetTCPConnection -LocalPort 3007 -State Listen -ErrorAction SilentlyContinue
    if ($busy) {
        Write-SupervisorLog ("port 3007 already in use by PID {0}, skip start" -f $busy[0].OwningProcess)
        Start-Sleep -Seconds 20
        continue
    }
    Write-SupervisorLog 'starting bot...'
    try {
        Push-Location $coreDir
        cmd.exe /c "node client.js > `"$botStdoutLog`" 2>&1"
        Pop-Location
    } catch {
        Write-SupervisorLog ("launcher error: {0}" -f $_.Exception.Message)
    }
    Write-SupervisorLog 'bot exited, restarting in 30 seconds...'
    Start-Sleep -Seconds 30
}
