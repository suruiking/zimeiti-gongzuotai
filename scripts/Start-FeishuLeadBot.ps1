param(
    [switch]$DiscoverOpenId,
    [ValidateSet('bot', 'agent')][string]$Profile = 'bot'
)

$ErrorActionPreference = 'Stop'
$workbench = Split-Path -Parent $PSScriptRoot
$credentialPath = Join-Path $workbench ".data/feishu-$Profile-credentials.json"
$allowlistPath = Join-Path $workbench ".data/feishu-$Profile-open-ids.txt"
$groupAllowlistPath = Join-Path $workbench ".data/feishu-$Profile-group-ids.txt"
if ($Profile -eq 'agent') {
    if (!(Test-Path -LiteralPath $credentialPath)) { throw 'Feishu agent credentials are missing.' }
    $env:FEISHU_BOT_OPEN_ID = $null
    $env:FEISHU_ALLOWED_OPEN_IDS = $null
    $env:FEISHU_ALLOWED_GROUP_IDS = $null
    $env:FEISHU_GROUP_MEMBER_ACCESS = '1'
    $env:FEISHU_GROUP_THREAD_REPLIES = '1'
}

if (Test-Path -LiteralPath $credentialPath) {
    $configuration = Get-Content -Raw -LiteralPath $credentialPath | ConvertFrom-Json
    $env:FEISHU_APP_ID = $configuration.app_id
    $secure = ConvertTo-SecureString -String $configuration.app_secret
    $env:FEISHU_APP_SECRET = [System.Net.NetworkCredential]::new('', $secure).Password
    if ($configuration.bot_open_id) { $env:FEISHU_BOT_OPEN_ID = $configuration.bot_open_id }
}
if (Test-Path -LiteralPath $groupAllowlistPath) {
    $env:FEISHU_ALLOWED_GROUP_IDS = (Get-Content -LiteralPath $groupAllowlistPath) -join ','
}
if (Test-Path -LiteralPath $allowlistPath) {
    $env:FEISHU_ALLOWED_OPEN_IDS = (Get-Content -LiteralPath $allowlistPath) -join ','
}
if (!$env:DEEPSEEK_API_KEY) {
    $env:DEEPSEEK_API_KEY = [Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'User')
}
$env:PYTHONPATH = (Resolve-Path (Join-Path $workbench '../python-harness-v1.8')).Path
$env:PYTHONUTF8 = '1'
$arguments = @((Join-Path $PSScriptRoot 'feishu_lead_bot.py'))
if ($DiscoverOpenId) { $arguments += '--discover-open-id' }
& (Join-Path $workbench '.venv/Scripts/python.exe') @arguments
exit $LASTEXITCODE
