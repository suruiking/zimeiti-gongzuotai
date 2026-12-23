$ErrorActionPreference = 'Stop'

try {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
    $registeredProfile = [Environment]::ExpandEnvironmentVariables(
        (Get-ItemProperty -LiteralPath $profileKey -Name ProfileImagePath).ProfileImagePath
    )
    if ($registeredProfile -ne $env:USERPROFILE) {
        Write-Host 'Open Open-Workbench.cmd from your Windows desktop account.'
        exit 1
    }

    $listeners = Get-NetTCPConnection -State Listen |
        Where-Object { $_.LocalPort -eq 8000 -and $_.LocalAddress -in '127.0.0.1', '0.0.0.0', '::' }
    foreach ($listener in $listeners) {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $sid) {
            Write-Host 'Port 8000 is held by another Windows account. Close that service before starting Workbench.'
            exit 1
        }
    }
} catch {
    Write-Host 'Cannot verify the Windows account for Workbench. Open Open-Workbench.cmd from your Windows desktop.'
    exit 1
}
