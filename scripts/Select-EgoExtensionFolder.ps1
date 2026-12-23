$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class EgoExtensionPicker {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr window, StringBuilder name, int size);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam,
        string value, uint flags, uint timeout, out IntPtr result);

}
'@
$root = [Windows.Automation.AutomationElement]::RootElement
$pickerCondition = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ClassNameProperty, '#32770')
$directory = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../browser-extension/extension')).Path
if (-not (Test-Path -LiteralPath (Join-Path $directory 'manifest.json') -PathType Leaf)) {
    throw 'Workbench extension manifest missing'
}

function Get-ExtensionPickers {
    $egoIds = @(Get-Process -Name ego -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    foreach ($window in $root.FindAll('Children', [Windows.Automation.Condition]::TrueCondition)) {
        if ($window.Current.ProcessId -notin $egoIds -or $window.Current.ClassName -ne 'Chrome_WidgetWin_1') { continue }
        foreach ($picker in $window.FindAll('Children', $pickerCondition)) {
            if ($picker.Current.ProcessId -in $egoIds -and
                $picker.Current.Name -match '^(Select (?:the )?extension directory|\u9009\u62e9\u6269\u5c55\u7a0b\u5e8f\u76ee\u5f55)[.\u3002]?$') {
                $picker
            }
        }
    }
}

function Find-Control($picker, $id, $className) {
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::AutomationIdProperty, $id)
    foreach ($control in $picker.FindAll('Descendants', $condition)) {
        $handle = [IntPtr]$control.Current.NativeWindowHandle
        if ($handle -eq [IntPtr]::Zero -or -not $control.Current.IsEnabled) { continue }
        $name = [System.Text.StringBuilder]::new(64)
        [void][EgoExtensionPicker]::GetClassName($handle, $name, $name.Capacity)
        if ($name.ToString() -eq $className) { return $handle }
    }
}

# Ignore any chooser the user already had open. Only handle the one opened
# immediately after the caller receives READY and clicks Load unpacked.
$existing = @(Get-ExtensionPickers | ForEach-Object { $_.Current.NativeWindowHandle })
[Console]::WriteLine('READY')
$deadline = [DateTime]::UtcNow.AddSeconds(7)
do {
    $pickers = @(Get-ExtensionPickers | Where-Object { $_.Current.NativeWindowHandle -notin $existing })
    if ($pickers.Count -gt 1) { throw 'Multiple extension folder choosers appeared' }
    if ($pickers.Count -eq 1) {
        $picker = $pickers[0]
        $field = Find-Control $picker '1152' 'Edit'
        $select = Find-Control $picker '1' 'Button'
        if ($field -and $select) {
            $result = [IntPtr]::Zero
            # WM_SETTEXT on the picker edit, then BM_CLICK on its Select Folder button.
            $sent = [EgoExtensionPicker]::SendMessageTimeout($field, 0x000C, [IntPtr]::Zero,
                $directory, 2, 1000, [ref]$result)
            if ($sent -eq [IntPtr]::Zero -or $result -eq [IntPtr]::Zero -or
                [EgoExtensionPicker]::SendMessageTimeout($select, 0x00F5, [IntPtr]::Zero,
                    $null, 2, 1000, [ref]$result) -eq [IntPtr]::Zero) {
                throw 'Could not select the workbench extension folder'
            }
            exit 0
        }
    }
    Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $deadline)
throw 'No new ego extension folder chooser was found'
