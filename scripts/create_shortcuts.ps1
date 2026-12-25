$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell

$shortcuts = @(
  @{
    Name = 'X-Auto-Echo 随手记.lnk'
    Target = Join-Path $repoRoot 'X-Auto-Echo-随手记.cmd'
    Desc = '启动 X-Auto-Echo 本地随手记与三版选稿工作台'
  },
  @{
    Name = 'X-Auto-Echo 快速记一条.lnk'
    Target = Join-Path $repoRoot '快速记一条.cmd'
    Desc = '终端 3 秒速记一条大白话观点到 ideas.json'
  }
)

foreach ($item in $shortcuts) {
  $lnkPath = Join-Path $desktop $item.Name
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = $item.Target
  $sc.WorkingDirectory = $repoRoot
  $sc.Description = $item.Desc
  $sc.Save()
  Write-Output "已创建桌面快捷方式：$lnkPath"
}
