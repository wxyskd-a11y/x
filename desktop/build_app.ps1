$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$icoPath = Join-Path $PSScriptRoot 'app.ico'
$csPath = Join-Path $PSScriptRoot 'XAutoEchoApp.cs'
$exePath = Join-Path $repoRoot 'X-Auto-Echo.exe'

Write-Output '[1/3] 生成自定义应用图标 desktop\app.ico ...'
node (Join-Path $PSScriptRoot 'generate_icon.js') $icoPath
if ($LASTEXITCODE -ne 0) { throw '图标生成失败' }

$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  $csc = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path $csc)) {
  throw '未找到 Windows 内置 .NET Framework 编译器 csc.exe'
}

Write-Output '[2/3] 编译原生 Windows 桌面软件 X-Auto-Echo.exe（零黑框 winexe）...'
& $csc /nologo /utf8output /target:winexe /optimize+ /win32icon:$icoPath /out:$exePath `
  /reference:System.dll `
  /reference:System.Drawing.dll `
  /reference:System.Windows.Forms.dll `
  $csPath
if ($LASTEXITCODE -ne 0) { throw 'C# 编译 X-Auto-Echo.exe 失败' }

Write-Output "[3/3] 更新桌面快捷方式 -> $exePath ..."
& powershell -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'scripts\create_shortcuts.ps1')
if ($LASTEXITCODE -ne 0) { throw '创建桌面快捷方式失败' }

$sizeKb = [Math]::Round((Get-Item $exePath).Length / 1KB, 1)
Write-Output "`n构建完成：$exePath（${sizeKb} KB）"
