[CmdletBinding()]
param([ValidateRange(1, 65535)][int]$Port = 8787, [string]$TaskName = 'OTC-Market-Radar', [switch]$Force)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($TaskName)) { throw 'TaskName 不能为空。' }
$root = Split-Path -Parent $PSScriptRoot
$server = Join-Path $root 'src\server.mjs'

# 判断命令行是否指向本仓库的 src\server.mjs：先归一化斜杠，再按绝对路径边界精确匹配（大小写不敏感），
# 避免原来的 "*$root*" 子串匹配被短路径前缀（如 ...\otc 与 ...\otc-market-radar）误伤。
function Test-OtcServerCommandLine([string]$CommandLine) {
  if (-not $CommandLine) { return $false }
  $cmd = $CommandLine.Replace('/', '\')
  if ($cmd -notlike '*src\server.mjs*') { return $false }
  $pattern = '(?i)(?:^|[\s"])' + [regex]::Escape($server) + '(?=[\s"]|$)'
  return [regex]::IsMatch($cmd, $pattern)
}

function Get-NormalizedPath([string]$Path) {
  if (-not $Path) { return $null }
  try { return [System.IO.Path]::GetFullPath($Path).TrimEnd('\') } catch { return $null }
}

# 从目标计划任务的 Action 参数找到它使用的 launch-server.vbs，反推：
#   - 该任务对应的安装根目录（<root>\runtime\launch-server.vbs -> <root>）
#   - VBS 里写入的 -Port（旧版 VBS 可能没有，此时 Port 为 $null）
function Get-TaskInstallInfo($Task) {
  $info = @{ Root = $null; Port = $null; Vbs = $null }
  if (-not $Task) { return $info }
  $argsText = (@($Task.Actions) | ForEach-Object { [string]$_.Arguments }) -join ' '
  if (-not $argsText) { return $info }
  $normalizedArgs = $argsText.Replace('/', '\')
  $m = [regex]::Match($normalizedArgs, '(?i)([A-Za-z]:\\[^"]*?launch-server\.vbs)')
  if (-not $m.Success) { return $info }
  $vbs = $m.Groups[1].Value
  $info.Vbs = $vbs
  $info.Root = Split-Path -Parent (Split-Path -Parent $vbs)
  try {
    $vbsText = Get-Content -LiteralPath $vbs -Raw -ErrorAction Stop
    $pm = [regex]::Match([string]$vbsText, '-Port\s+(\d+)')
    if ($pm.Success) { $info.Port = [int]$pm.Groups[1].Value }
  } catch {
    # VBS 已被删除或不可读：保留 Root，Port 为 $null，由调用方回退。
  }
  if ($null -eq $info.Port) {
    $pm2 = [regex]::Match($argsText, '-Port\s+(\d+)')
    if ($pm2.Success) { $info.Port = [int]$pm2.Groups[1].Value }
  }
  return $info
}

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$taskInfo = Get-TaskInstallInfo $task
if ($task) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "已移除计划任务 $TaskName。"
} else {
  Write-Host "未发现计划任务 $TaskName。"
}

# 端口监听进程清理的安全规则（防止默认 8787 误杀生产实例或其他任务实例）：
#   1. 永远只终止命令行精确指向“当前脚本所在仓库”的 src\server.mjs 绝对路径的进程
#      （Test-OtcServerCommandLine），绝不按进程名批量结束，也不碰其他仓库/旧路径启动的服务。
#   2. 任务存在时：仅当任务 Action 指向当前仓库（$taskRootMatches），或用户显式传了 -Force，
#      才清理监听进程；端口优先取显式 -Port，否则取该任务 VBS 中记录的 -Port，解析不到才回退默认值。
#      若任务属于其他安装目录（如迁移前的旧任务），只移除任务本身，不动任何端口上的进程。
#   3. 任务记录的端口与显式 -Port 不一致时，未加 -Force 不清理，避免误停该任务实际端口上的实例。
#   4. 任务不存在时：只有显式传了 -Port 或 -Force 才清理对应端口，避免用默认 8787 误杀仍在运行的生产实例。
$portExplicit = $PSBoundParameters.ContainsKey('Port')
$taskRoot = Get-NormalizedPath $taskInfo.Root
$ownRoot = Get-NormalizedPath $root
$taskRootMatches = ($null -ne $taskRoot) -and ($null -ne $ownRoot) -and ($taskRoot -ieq $ownRoot)

$cleanupPort = $null
if ($task) {
  if ($portExplicit -and ($null -ne $taskInfo.Port) -and ($Port -ne $taskInfo.Port) -and (-not $Force)) {
    Write-Host "显式 -Port $Port 与计划任务 $TaskName 记录的端口 $($taskInfo.Port) 不一致；为避免误停其他实例，已跳过端口监听进程清理。确认要清理端口 $Port 上属于本仓库的进程时请加 -Force。"
  } elseif ($taskRootMatches -or $Force) {
    if ($portExplicit) { $cleanupPort = $Port }
    elseif ($null -ne $taskInfo.Port) { $cleanupPort = [int]$taskInfo.Port }
    else { $cleanupPort = $Port }
  } else {
    Write-Host "计划任务 $TaskName 的启动路径属于其他安装目录（$($taskInfo.Root)），不是当前仓库（$root）；已跳过端口监听进程清理，未终止任何进程。"
    if ($portExplicit) { Write-Host "如已确认端口 $Port 上的进程就是本仓库服务，可加 -Force 执行清理。" }
  }
} elseif ($portExplicit -or $Force) {
  $cleanupPort = $Port
} else {
  Write-Host '未发现计划任务且未显式指定 -Port；为避免误停其他实例（如 8787 上的生产服务），跳过端口监听进程清理。如需清理请显式传 -Port <端口>。'
}

if ($null -ne $cleanupPort) {
  $listeners = Get-NetTCPConnection -LocalPort $cleanupPort -State Listen -ErrorAction SilentlyContinue
  foreach ($l in $listeners) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)" -ErrorAction SilentlyContinue
    if ($proc -and (Test-OtcServerCommandLine $proc.CommandLine)) {
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
      Write-Host "已停止本项目服务（PID $($proc.ProcessId)，端口 $cleanupPort）。"
    } else {
      Write-Host "端口 $cleanupPort 上的进程不是本项目启动的服务，未终止。"
    }
  }
}
Write-Host '采集数据、报告和历史快照均保留在 runtime\ 中。'
