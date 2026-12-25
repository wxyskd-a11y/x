$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell
$exePath = Join-Path $repoRoot 'X-Auto-Echo.exe'
$icoPath = Join-Path $repoRoot 'desktop\app.ico'

$shortcuts = @()

if (Test-Path $exePath) {
  $shortcuts += @{
    Name = 'X-Auto-Echo.lnk'
    Target = $exePath
    Icon = if (Test-Path $icoPath) { "$icoPath,0" } else { "$exePath,0" }
    Desc = 'X-Auto-Echo 原生桌面软件（独立窗口 + 托盘常驻 + 手机账号登录访问）'
  }
}

$shortcuts += @(
  @{
    Name = 'X-Auto-Echo 随手记.lnk'
    Target = Join-Path $repoRoot 'X-Auto-Echo-随手记.cmd'
    Icon = if (Test-Path $icoPath) { "$icoPath,0" } else { '' }
    Desc = '启动 X-Auto-Echo 本机随手记与三版选稿工作台'
  },
  @{
    Name = 'X-Auto-Echo 手机局域网访问.lnk'
    Target = Join-Path $repoRoot 'X-Auto-Echo-手机局域网访问.cmd'
    Icon = if (Test-Path $icoPath) { "$icoPath,0" } else { '' }
    Desc = '启动账号密码登录局域网模式，手机同一 Wi-Fi 可直接访问'
  },
  @{
    Name = 'X-Auto-Echo 外网手机访问.lnk'
    Target = Join-Path $repoRoot 'X-Auto-Echo-外网手机访问.cmd'
    Icon = if (Test-Path $icoPath) { "$icoPath,0" } else { '' }
    Desc = '启动 Cloudflare Tunnel / Tailscale 安全外网访问，手机 5G 也能登录工作台'
  },
  @{
    Name = 'X-Auto-Echo 快速记一条.lnk'
    Target = Join-Path $repoRoot '快速记一条.cmd'
    Icon = if (Test-Path $icoPath) { "$icoPath,0" } else { '' }
    Desc = '终端 3 秒速记一条大白话观点到 ideas.json'
  }
)

foreach ($item in $shortcuts) {
  $lnkPath = Join-Path $desktop $item.Name
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = $item.Target
  $sc.WorkingDirectory = $repoRoot
  $sc.Description = $item.Desc
  if ($item.Icon) {
    $sc.IconLocation = $item.Icon
  }
  $sc.Save()
  Write-Output "已创建桌面快捷方式：$lnkPath"
}
