$ErrorActionPreference = 'Stop'
# This entry point runs in Windows PowerShell. Use its modules even if the caller runs PowerShell 7.
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$workbench = Split-Path -Parent $PSScriptRoot
$localData = Join-Path $workbench '.data'
$bridgeScript = Join-Path $PSScriptRoot 'Start-FeishuLeadBot.ps1'

function Test-Workbench {
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/api/platforms' -TimeoutSec 2
        return $response.StatusCode -eq 200
    } catch {
        return $false
    }
}

$mutex = [Threading.Mutex]::new($false, 'Local\ZolytechInquiryWorkbenchLauncher')
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { return }

    if (!(Test-Workbench)) {
        $open = Join-Path $workbench 'Open-Workbench.cmd'
        $workbenchProcess = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c call "' + $open + '" server') `
            -WorkingDirectory $workbench -WindowStyle Hidden -PassThru
        if (!$workbenchProcess.WaitForExit(25000) -or $workbenchProcess.ExitCode -ne 0 -or !(Test-Workbench)) {
            throw 'The workbench could not start. Check .data/server.err.log.'
        }
    }

    $egoCommand = Get-Command ego-browser.exe -ErrorAction SilentlyContinue
    $egoCli = if ($egoCommand) { $egoCommand.Source } else {
        Join-Path $env:USERPROFILE '.local/share/ego/active_version_dir/ego-browser.exe'
    }
    if (!(Test-Path -LiteralPath $egoCli)) { throw 'ego lite is not installed.' }
    if (!(Get-Process -Name ego -ErrorAction SilentlyContinue)) {
        $egoApp = Join-Path $env:ProgramFiles 'Citro Labs/ego lite/Application/ego.exe'
        if (!(Test-Path -LiteralPath $egoApp)) { throw 'Please open ego lite once, then retry the launcher.' }
        Start-Process -FilePath $egoApp -WindowStyle Normal
    }
    $env:PYTHONPATH = Join-Path $workbench 'backend'
    & (Join-Path $workbench '.venv/Scripts/python.exe') -c "from app.ego_accounts import open_ego_account; open_ego_account('', 8000, 'http://127.0.0.1:8000/', background=True)"
    if ($LASTEXITCODE -ne 0) { throw 'The workbench synchronization assistant could not connect in ego lite.' }

    $powershellProcesses = Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'"
    $bridge = $powershellProcesses | Where-Object {
        $_.CommandLine -and $_.CommandLine.IndexOf($bridgeScript, [StringComparison]::OrdinalIgnoreCase) -ge 0 `
            -and $_.CommandLine -match '(?:^|\s)-Profile\s+agent(?:\s|$)' `
            -and $_.CommandLine -notmatch '(?:^|\s)-DiscoverOpenId(?:\s|$)'
    } | Select-Object -First 1
    if ($bridge) { return }

    if (!(Test-Path -LiteralPath (Join-Path $localData 'feishu-agent-credentials.json'))) {
        throw 'The Feishu agent credentials have not been configured on this computer.'
    }
    $log = Join-Path $localData 'feishu-agent-live.log'
    $errorLog = Join-Path $localData 'feishu-agent-live.err.log'
    $hostPath = Join-Path $PSHOME 'powershell.exe'
    $service = Start-Process -FilePath $hostPath `
        -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $bridgeScript + '" -Profile agent') `
        -WorkingDirectory $workbench -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $errorLog -PassThru
    $deadline = [datetime]::UtcNow.AddSeconds(25)
    do {
        if ($service.HasExited) { throw 'The Feishu bridge exited. Check .data/feishu-agent-live.err.log.' }
        if ((Get-Content -Raw -Encoding UTF8 -LiteralPath $log) -match '(?m)^\[Lark\].*\[INFO\]') { return }
        Start-Sleep -Milliseconds 500
    } while ([datetime]::UtcNow -lt $deadline)
    throw 'The Feishu bridge did not connect in time. Check .data/feishu-agent-live.log.'
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
