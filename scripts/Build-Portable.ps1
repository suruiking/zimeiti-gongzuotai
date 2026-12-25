param([ValidatePattern('^[a-z0-9-]*$')][string]$PackageSuffix = '')

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Copy-Tree([string]$Source, [string]$Destination, [string[]]$Exclude = @()) {
    $options = @('/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XD', '__pycache__') + $Exclude
    & robocopy.exe $Source $Destination @options | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copy failed: $Source" }
}

Push-Location $root
try {
    & npm.cmd --prefix frontend run build
    if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed' }

    $python = (& '.\.venv\Scripts\python.exe' -X utf8 -c 'import sys; print(sys.base_prefix)').Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Python build environment not found' }
    $pythonTag = (& '.\.venv\Scripts\python.exe' -c 'import sys; print(f"python{sys.version_info.major}{sys.version_info.minor}")').Trim()
    $node = Split-Path (Get-Command node.exe).Source

    $version = (Get-Content 'browser-extension/extension/manifest.json' -Raw | ConvertFrom-Json).version
    $suffix = if ($PackageSuffix) { "-$PackageSuffix" } else { '' }
    $name = "Zolytech-Workbench-$version$suffix-win-x64"
    $stage = Join-Path $root ('.data\portable-stage-' + [guid]::NewGuid().ToString('N'))
    $package = Join-Path $stage $name
    $output = Join-Path $root 'dist'
    New-Item -ItemType Directory -Path $package, $output -Force | Out-Null

    Copy-Tree (Join-Path $root 'backend\app') (Join-Path $package 'backend\app')
    Copy-Tree (Join-Path (Split-Path $root -Parent) 'harness_agent') (Join-Path $package 'backend\harness_agent') @('笔记')
    Copy-Tree (Join-Path $root 'frontend\dist') (Join-Path $package 'frontend\dist')
    Copy-Tree (Join-Path $root 'browser-extension\extension') (Join-Path $package 'browser-extension\extension')
    Copy-Item -LiteralPath 'browser-extension\LICENSE' -Destination (Join-Path $package 'browser-extension\LICENSE')
    New-Item -ItemType Directory -Path (Join-Path $package 'scripts') | Out-Null
    Copy-Item -LiteralPath 'scripts\open-account-ego.mjs', 'scripts\creator-maintenance-ego.mjs', 'scripts\Select-EgoExtensionFolder.ps1', 'scripts\Show-EgoAccountSpace.ps1', 'scripts\start-portable.mjs', 'scripts\Search-WeChatLeads.ps1' -Destination (Join-Path $package 'scripts')
    Copy-Item -LiteralPath 'scripts\Start-Workbench.cmd' -Destination (Join-Path $package '启动工作台.cmd')

    $pythonRuntime = Join-Path $package 'runtime\python'
    New-Item -ItemType Directory -Path $pythonRuntime | Out-Null
    foreach ($file in @('python.exe', 'python3.dll', "$pythonTag.dll", 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt')) {
        Copy-Item -LiteralPath (Join-Path $python $file) -Destination $pythonRuntime
    }
    Copy-Tree (Join-Path $python 'DLLs') (Join-Path $pythonRuntime 'DLLs')
    Copy-Tree (Join-Path $python 'Lib') (Join-Path $pythonRuntime 'Lib') @('site-packages', 'test', 'tests', 'ensurepip', 'idlelib', 'tkinter', 'turtledemo')
    Copy-Tree (Join-Path $root '.venv\Lib\site-packages') (Join-Path $pythonRuntime 'Lib\site-packages') @('pip', 'pip-*.dist-info', 'test', 'tests')
    @('.', 'DLLs', 'Lib', 'Lib\site-packages') | Set-Content -LiteralPath (Join-Path $pythonRuntime "$pythonTag._pth") -Encoding ascii

    $nodeRuntime = Join-Path $package 'runtime\node'
    New-Item -ItemType Directory -Path $nodeRuntime | Out-Null
    Copy-Item -LiteralPath (Join-Path $node 'node.exe'), (Join-Path $node 'LICENSE') -Destination $nodeRuntime

    @'
卓力格多平台发布工作台 · Windows x64

1. 安装并打开 ego lite，完整解压到一个普通文件夹，再双击「启动工作台.cmd」。
2. 在打开的工作台进入「账号管理」，首次使用时登录所需平台的官方后台。
3. 打开「发布工作台」，上传 MP4，选择账号并编辑文案。预览检查后开始同步，在「全部任务」查看各账号进度，再到官方页面核对并发表。

数据库、视频、浏览器配置和运行日志保存在 %LOCALAPPDATA%\ZolytechWorkbench。
如果开过旧版便携包且打开后仍显示旧界面，请重启电脑后再打开新版。
'@ | Set-Content -LiteralPath (Join-Path $package '使用说明.txt') -Encoding utf8

    $archive = Join-Path $output "$name.zip"
    $temporaryArchive = Join-Path $stage "$name.zip"
    & tar.exe -a -cf $temporaryArchive -C $stage $name
    if ($LASTEXITCODE -ne 0) { throw 'ZIP creation failed' }
    Move-Item -LiteralPath $temporaryArchive -Destination $archive -Force
    Get-Item -LiteralPath $archive
} finally {
    Pop-Location
}
