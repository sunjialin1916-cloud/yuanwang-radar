[CmdletBinding()]
param([int]$Port = 8787, [switch]$NoStart)

$ErrorActionPreference = 'Stop'
$TaskName = 'OTC-Market-Radar'
$root = Split-Path -Parent $PSScriptRoot
$server = Join-Path $root 'src\server.mjs'
$runner = Join-Path $root 'scripts\run-server.ps1'
if (-not (Test-Path -LiteralPath $server)) { throw "未找到 $server，请在项目目录中运行。" }
if (-not (Test-Path -LiteralPath $runner)) { throw "未找到 $runner。" }

$node = (Get-Command node -ErrorAction Stop).Source
$runtime = Join-Path $root 'runtime'
New-Item -ItemType Directory -Path $runtime -Force | Out-Null
Set-Content -LiteralPath (Join-Path $runtime 'node-path.txt') -Value $node -Encoding UTF8

# 生成只供本任务使用的隐藏启动器；路径含中文，因此 VBS 使用 Unicode 保存。
function Esc-Vbs([string]$s) { return $s.Replace('"', '""') }
$vbs = Join-Path $runtime 'launch-server.vbs'
$lines = @(
  'Option Explicit',
  'Dim sh',
  'Set sh = CreateObject("WScript.Shell")',
  ('sh.CurrentDirectory = "' + (Esc-Vbs $root) + '"'),
  ('sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + (Esc-Vbs $runner) + '""", 0, False')
)
Set-Content -LiteralPath $vbs -Value $lines -Encoding Unicode

$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument "//B //Nologo `"$vbs`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -Hidden
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description '全天外围市场监控与A股盘中主题验证（本地服务）' -Force | Out-Null

function Get-OtcHealth {
  try { return Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2 } catch { return $null }
}
function Stop-OtcListener {
  $listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  foreach ($l in $listeners) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)" -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -and $proc.CommandLine -like '*src\server.mjs*' -and $proc.CommandLine -like "*$root*") {
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    } else {
      throw "端口 $Port 已被其他程序占用（PID $($l.OwningProcess)），未终止该进程。请先释放端口或换端口安装。"
    }
  }
  for ($i = 0; $i -lt 20; $i++) {
    if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { return }
    Start-Sleep -Milliseconds 250
  }
  throw "旧服务未在端口 $Port 及时退出。"
}

if (-not $NoStart) {
  if (Get-OtcHealth) { Stop-OtcListener }
  Start-ScheduledTask -TaskName $TaskName
  $health = $null
  for ($i = 0; $i -lt 60; $i++) {
    $health = Get-OtcHealth
    if ($health -and $health.ok) { break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $health -or -not $health.ok) {
    throw "计划任务已登记，但服务未在 30 秒内就绪。请查看 $runtime\server.log。"
  }
  Write-Host "$TaskName 已安装并启动：http://127.0.0.1:$Port （PID $($health.pid)）"
} else {
  Write-Host "$TaskName 已安装（未启动；可使用 Start-ScheduledTask -TaskName $TaskName）。"
}
Write-Host "登录 Windows 后自动启动；日志：$runtime\server.log"
