[CmdletBinding()]
param([int]$Port = 8787)

$ErrorActionPreference = 'Stop'
$TaskName = 'OTC-Market-Radar'
$root = Split-Path -Parent $PSScriptRoot

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "已移除计划任务 $TaskName。"
} else {
  Write-Host "未发现计划任务 $TaskName。"
}

$listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($l in $listeners) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)" -ErrorAction SilentlyContinue
  if ($proc -and $proc.CommandLine -and $proc.CommandLine -like '*src\server.mjs*' -and $proc.CommandLine -like "*$root*") {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "已停止本项目服务（PID $($proc.ProcessId)）。"
  } else {
    Write-Host "端口 $Port 上的进程不是本项目启动的服务，未终止。"
  }
}
Write-Host '采集数据、报告和历史快照均保留在 runtime\ 中。'
