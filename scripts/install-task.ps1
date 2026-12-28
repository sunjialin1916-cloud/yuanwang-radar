[CmdletBinding()]
param([ValidateRange(1, 65535)][int]$Port = 8787, [switch]$NoStart, [string]$TaskName = 'OTC-Market-Radar', [switch]$Force)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($TaskName)) { throw 'TaskName 不能为空。' }
$root = Split-Path -Parent $PSScriptRoot
$server = Join-Path $root 'src\server.mjs'
$runner = Join-Path $root 'scripts\run-server.ps1'
if (-not (Test-Path -LiteralPath $server)) { throw "未找到 $server，请在项目目录中运行。" }
if (-not (Test-Path -LiteralPath $runner)) { throw "未找到 $runner。" }

$runtime = Join-Path $root 'runtime'
$vbs = Join-Path $runtime 'launch-server.vbs'

# 判断命令行是否指向本仓库的 src\server.mjs：先归一化斜杠，再按绝对路径边界精确匹配（大小写不敏感），
# 避免原来的 "*$root*" 子串匹配被短路径前缀（如 ...\otc 与 ...\otc-market-radar）误伤。
function Test-OtcServerCommandLine([string]$CommandLine) {
  if (-not $CommandLine) { return $false }
  $cmd = $CommandLine.Replace('/', '\')
  if ($cmd -notlike '*src\server.mjs*') { return $false }
  $pattern = '(?i)(?:^|[\s"])' + [regex]::Escape($server) + '(?=[\s"]|$)'
  return [regex]::IsMatch($cmd, $pattern)
}

# 同名任务冲突保护：Register-ScheduledTask -Force 会覆盖同名任务。
# 注册前先检查同名任务：若它已存在且 Action 参数不包含当前仓库的 $vbs 路径，说明它属于另一个安装实例，
# 未显式传入 -Force 时直接中止并给出清晰提示，绝不静默覆盖；只有显式 -Force 才允许覆盖。
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
  $existingArgs = (@($existing.Actions) | ForEach-Object { [string]$_.Arguments }) -join ' '
  $sameInstall = $existingArgs.Replace('/', '\').IndexOf($vbs.Replace('/', '\'), [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  if (-not $sameInstall) {
    if (-not $Force) {
      throw "计划任务 $TaskName 已存在，但未指向当前仓库（期望 Action 参数包含 $vbs）。为避免覆盖其他安装实例，已中止。请改用 -TaskName 指定其他名称，或先手动处理旧任务（例如：pwsh -NoProfile -File scripts\uninstall-task.ps1 -TaskName '$TaskName'）；确认要覆盖时再加 -Force。"
    }
    Write-Warning "计划任务 $TaskName 已存在且指向其他安装路径，已按 -Force 覆盖：$existingArgs"
  }
}

$node = (Get-Command node -ErrorAction Stop).Source
New-Item -ItemType Directory -Path $runtime -Force | Out-Null
Set-Content -LiteralPath (Join-Path $runtime 'node-path.txt') -Value $node -Encoding UTF8

# 生成只供本任务使用的隐藏启动器；路径含中文，因此 VBS 使用 Unicode 保存。
function Esc-Vbs([string]$s) { return $s.Replace('"', '""') }
$lines = @(
  'Option Explicit',
  'Dim sh',
  'Set sh = CreateObject("WScript.Shell")',
  ('sh.CurrentDirectory = "' + (Esc-Vbs $root) + '"'),
  # 把 -Port 透传给 run-server.ps1（由它设置 MARKET_PORT），确保计划任务实际监听所选端口；默认 8787 不变。
  ('sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + (Esc-Vbs $runner) + '"" -Port ' + $Port + '", 0, False')
)
Set-Content -LiteralPath $vbs -Value $lines -Encoding Unicode

$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument "//B //Nologo `"$vbs`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -Hidden
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

# 上面的同名冲突检测已保证：只有指向当前仓库 $vbs 的既有任务、或用户显式加了 -Force，才会执行这里的覆盖注册。
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description '全天外围市场监控与A股盘中主题验证（本地服务）' -Force | Out-Null

function Get-OtcHealth {
  try { return Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2 } catch { return $null }
}
function Stop-OtcListener {
  $listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  foreach ($l in $listeners) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)" -ErrorAction SilentlyContinue
    if ($proc -and (Test-OtcServerCommandLine $proc.CommandLine)) {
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
