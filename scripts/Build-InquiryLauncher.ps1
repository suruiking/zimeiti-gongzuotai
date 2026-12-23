$ErrorActionPreference = 'Stop'
$workbench = Split-Path -Parent $PSScriptRoot
$outputDirectory = Join-Path $workbench '.data/launchers'
$null = New-Item -ItemType Directory -Path $outputDirectory -Force
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (!(Test-Path -LiteralPath $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe'
}
$settings = Join-Path $outputDirectory 'launcher-paths.txt'
[IO.File]::WriteAllText($settings, $workbench)
$exe = Join-Path $outputDirectory 'Start-InquiryWorkbench.exe'
& $compiler /nologo /target:winexe /codepage:65001 /reference:System.Windows.Forms.dll `
    "/out:$exe" "/resource:$settings,LauncherPaths" (Join-Path $PSScriptRoot 'InquiryLauncher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Compiling the desktop launcher failed.' }
Get-Item -LiteralPath $exe
