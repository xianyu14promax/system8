#requires -Version 7.0
<#
System8 本地服务托盘助手（Windows）
- System8 是本地 Web 服务，本身没有 Electron/Tauri 桌面壳；这个脚本用系统托盘图标做轻量启动器。
- 用法：pwsh -File scripts/gateway-tray.ps1
- 功能：启动/重启本地服务、打开本地服务页面、查看健康状态、停止服务、退出托盘（不自动停止服务）。
#>
param(
  [string]$Root = (Split-Path -Parent $PSScriptRoot),
  [int]$Port = 8787,
  [switch]$NoAutoStart
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:Base = "http://127.0.0.1:$Port"
$script:LogOut = Join-Path $env:TEMP 'capcloud-server.out.log'
$script:LogErr = Join-Path $env:TEMP 'capcloud-server.err.log'

function Get-ServiceProcess {
  try {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Select-Object -First 1
    if ($conn) { return Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue }
  } catch { }
  return $null
}

function Test-Health {
  try {
    $res = Invoke-RestMethod -Uri "$($script:Base)/health" -TimeoutSec 2
    return [bool]$res.ok
  } catch { return $false }
}

function Start-ServiceIfNeeded {
  if (Get-ServiceProcess) { return $true }
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { [System.Windows.Forms.MessageBox]::Show('找不到 node，请先安装 Node.js 22+', 'System8 本地服务') | Out-Null; return $false }
  Start-Process -FilePath $node -ArgumentList 'src/server.mjs' -WorkingDirectory $Root -RedirectStandardOutput $script:LogOut -RedirectStandardError $script:LogErr -WindowStyle Hidden | Out-Null
  for ($i = 0; $i -lt 40; $i += 1) {
    Start-Sleep -Milliseconds 250
    if (Test-Health) { return $true }
  }
  return $false
}

function Stop-ServiceProcess {
  $proc = Get-ServiceProcess
  if ($proc) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
}

function Open-Dashboard {
  if (Start-ServiceIfNeeded) {
    Start-Process "$($script:Base)/gateway"
  } else {
    [System.Windows.Forms.MessageBox]::Show("本地服务没有起来。请查看日志：$script:LogErr", 'System8 本地服务') | Out-Null
  }
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$menu = New-Object System.Windows.Forms.ContextMenuStrip

$openItem = $menu.Items.Add('打开本地服务')
$openItem.add_Click({ Open-Dashboard })
$restartItem = $menu.Items.Add('重启本地服务')
$restartItem.add_Click({
  Stop-ServiceProcess
  Start-Sleep -Milliseconds 400
  if (Start-ServiceIfNeeded) { $notify.ShowBalloonTip(1500, 'System8 本地服务', "已启动：$($script:Base)/gateway", 'Info') }
})
$statusItem = $menu.Items.Add('查看健康状态')
$statusItem.add_Click({
  $ok = Test-Health
  $proc = Get-ServiceProcess
  $text = if ($ok) { "运行中 · PID $($proc.Id) · 端口 $Port" } else { '未运行或健康检查失败' }
  $notify.ShowBalloonTip(2000, 'System8 本地服务', $text, 'Info')
})
$stopItem = $menu.Items.Add('停止本地服务')
$stopItem.add_Click({
  Stop-ServiceProcess
  $notify.ShowBalloonTip(1500, 'System8 本地服务', '已停止本地服务', 'Info')
})
$menu.Items.Add('-') | Out-Null
$exitItem = $menu.Items.Add('退出托盘（不停止服务）')
$exitItem.add_Click({
  $notify.Visible = $false
  $notify.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

# 画一个 16x16 的白色/蓝色 S8 图标，避免依赖外部 ico 文件。
$bitmap = New-Object System.Drawing.Bitmap 16, 16
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.Clear([System.Drawing.Color]::FromArgb(36, 99, 214))
$font = New-Object System.Drawing.Font('Segoe UI', 7, [System.Drawing.FontStyle]::Bold)
$graphics.DrawString('S8', $font, [System.Drawing.Brushes]::White, 0, 2)
$graphics.Dispose()

$notify.Icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
$notify.Text = 'System8 本地服务'
$notify.ContextMenuStrip = $menu
$notify.Visible = $true
$notify.add_DoubleClick({ Open-Dashboard })

if (-not $NoAutoStart) {
  if (Start-ServiceIfNeeded) {
    $notify.ShowBalloonTip(1500, 'System8 本地服务', "托盘助手已启动，服务在 $($script:Base)/gateway", 'Info')
  }
}

[System.Windows.Forms.Application]::Run()