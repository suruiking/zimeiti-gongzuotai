param([Parameter(Mandatory = $true)][string]$SpaceName)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [Windows.Automation.AutomationElement]::RootElement
$button = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
$noticePrefix = $SpaceName + ', '
$deadline = [DateTime]::UtcNow.AddSeconds(3)

# The handoff notification is the native "open this Space" action in ego lite.
do {
    $egoIds = @(Get-Process -Name ego -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    $matches = @(foreach ($window in $root.FindAll('Children', [Windows.Automation.Condition]::TrueCondition)) {
        if ($window.Current.ProcessId -notin $egoIds -or $window.Current.ClassName -ne 'Chrome_WidgetWin_1') { continue }
        if ($window.Current.Name -eq $SpaceName -and -not $window.Current.IsOffscreen) { exit 0 }
        foreach ($entry in $window.FindAll('Descendants', $button)) {
            if ($entry.Current.IsEnabled -and -not $entry.Current.IsOffscreen -and
                $entry.Current.Name.StartsWith($noticePrefix, [StringComparison]::Ordinal)) {
                $entry
            }
        }
    })
    if ($matches.Count -eq 1) {
        $matches[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
        exit 0
    }
    if ($matches.Count -gt 1) { break }
    Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $deadline)
exit 1
