[CmdletBinding()]
param(
    [string]$Keyword = '床垫拉扣机',
    [ValidateSet(3, 7, 30)][int]$Days = 30,
    [string]$OutputPath = (Join-Path (Get-Location) 'wechat-leads.json'),
    [string]$InputPath,
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
$datePattern = '^(?:刚刚|今天(?:\s+\d{1,2}:\d{2})?|昨天.*|前天.*|\d+\s*(?:秒|分钟|小时|天|周|个月|月|年)前|(?:\d{4}[-年])?\d{1,2}[-月]\d{1,2}日?(?:\s+\d{1,2}:\d{2})?)$'
$cardPattern = '^\d{1,2}:\d{2}\s+(?:[\d.,万]+\+?\s+)?(?:(?:打开|关闭)声音\s+)?'
$today = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow, 'China Standard Time').Date
$cutoff = $today.AddMonths(-3)
$signals = [ordered]@{
    '多少钱|多少米|什么价|啥价|价格|报价|多少一台|怎么卖|怎么订|怎么买|哪里买|哪[里儿]有卖' = '问价或购买方式'
    '试机|打样|寄样|回.{0,8}试试|交期|多久发货|有现货|想[买订换]|[买来]一[个台部]|求购|需要.{0,8}(机|设备)|联系方式' = '采购、试机或交付'
    '能.{0,10}(?:多厚|多宽|多长|多大|多小)|有没有.{0,8}(?:小|大|自动)|产能|适配|能不能.{0,8}(?:缝|打|做)' = '询问设备规格或适配'
}

function Get-DateOnPage([string]$Label, [datetime]$Reference = $today) {
    if ($Label -match '^(刚刚|今天|\d+\s*(秒|分钟|小时)前)') { return $Reference }
    if ($Label -match '^昨天') { return $Reference.AddDays(-1) }
    if ($Label -match '^前天') { return $Reference.AddDays(-2) }
    if ($Label -match '^(\d+)\s*(天|周|个月|月|年)前$') {
        $number = [int]$Matches[1]
        switch ($Matches[2]) {
            '天' { return $Reference.AddDays(-$number) }
            '周' { return $Reference.AddDays(-7 * $number) }
            '年' { return $Reference.AddYears(-$number) }
            default { return $Reference.AddMonths(-$number) }
        }
    }
    if ($Label -match '^(?:(\d{4})[-年])?(\d{1,2})[-月](\d{1,2})日?(?:\s+\d{1,2}:\d{2})?$') {
        $year = if ($Matches[1]) { [int]$Matches[1] } else { $Reference.Year }
        try {
            $date = [datetime]::new($year, [int]$Matches[2], [int]$Matches[3])
            if (!$Matches[1] -and $date -gt $Reference) { $date = $date.AddYears(-1) }
            if ($date -le $Reference) { return $date }
        } catch [ArgumentOutOfRangeException] {}
    }
}

function Test-OlderCard([string]$Label, [datetime]$Reference = $today) {
    # The site's "3个月前" label can straddle the calendar cutoff.
    if ($Label -match '^3\s*(?:个月|月)前$') { return $false }
    $date = Get-DateOnPage $Label $Reference
    return $null -ne $date -and $date -lt $Reference.AddMonths(-3)
}

function Test-OlderTail($Cards, [datetime]$Reference = $today) {
    # Wait for a full row of clearly older cards. Unknown labels and boundary cards reset the run.
    if ($Cards.Count -lt 3) { return $false }
    return (Test-OlderCard $Cards[-3].date $Reference) -and
        (Test-OlderCard $Cards[-2].date $Reference) -and
        (Test-OlderCard $Cards[-1].date $Reference)
}

function Test-Related([string]$Text, [string]$Term) {
    if ($Term -match '拉扣|打[纽钮扭钉]|纽扣') {
        return $Text -match '床垫.{0,16}(拉扣|打[纽钮扭]|[钉压]扣|穿扣)|(?:拉扣|打[纽钮扭]|[钉压]扣|穿扣).{0,28}床垫|mattress\s+tufting\s+machine'
    }
    if ($Term -match '拉手' -and $Term -match '床垫|拉手机') {
        return $Text -match '床垫拉手|拉手.{0,8}(缝制|固缝|缝纫|固定)|mattress\s+handle'
    }
    return $Text.IndexOf($Term, [StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Get-PanelData($Nodes) {
    $header = -1
    for ($i = 0; $i -lt $Nodes.Count; $i++) {
        if ($Nodes[$i].Kind -eq 'Text' -and $Nodes[$i].Text -match '^评论(?:\s+\S+)?$') { $header = $i; break }
    }
    if ($header -lt 0) { return }
    $author = ''
    $published = ''
    $authorAt = -1
    for ($i = $header + 1; $i -lt $Nodes.Count; $i++) {
        if ($Nodes[$i].Kind -eq 'Text' -and $Nodes[$i].Text -eq '作者') {
            $authorAt = $i
            $author = $Nodes[$i - 1].Text
            break
        }
    }
    if ($authorAt -lt 0) { return }
    for ($i = $authorAt + 1; $i -lt [Math]::Min($authorAt + 5, $Nodes.Count); $i++) {
        if ($Nodes[$i].Kind -eq 'Text' -and $Nodes[$i].Text -match $datePattern) { $published = $Nodes[$i].Text; break }
    }
    $empty = $false
    $rows = [Collections.Generic.List[object]]::new()
    $segment = $authorAt + 1
    for ($i = $segment; $i -lt $Nodes.Count; $i++) {
        $node = $Nodes[$i]
        if ($node.Text -eq '暂无评论') { $empty = $true; break }
        if ($node.Kind -ne 'Button' -or $node.Text -ne '回复') { continue }
        $nicknameAt = -1
        for ($j = $segment; $j -lt $i - 1; $j++) {
            if ($Nodes[$j].Kind -eq 'Image' -and $Nodes[$j + 1].Kind -eq 'Text' -and
                $Nodes[$j].Text -eq $Nodes[$j + 1].Text) {
                $nicknameAt = $j + 1
                break
            }
        }
        $segment = $i + 1
        if ($nicknameAt -lt 0) { continue }
        $timeAt = -1
        for ($j = $nicknameAt + 1; $j -lt $i; $j++) {
            if ($Nodes[$j].Kind -eq 'Text' -and $Nodes[$j].Text -match $datePattern) { $timeAt = $j; break }
        }
        if ($timeAt -lt 0) { continue }
        $content = @()
        for ($j = $timeAt + 1; $j -lt $i; $j++) {
            if ($Nodes[$j].Kind -eq 'Button' -and $Nodes[$j].Text -match '^喜欢') { break }
            if ($Nodes[$j].Kind -eq 'Text') { $content += $Nodes[$j].Text }
        }
        if ($content.Count) {
            $rows.Add([pscustomobject]@{ commenter = $Nodes[$nicknameAt].Text; time = $Nodes[$timeAt].Text; comment = $content -join "`n" })
        }
    }
    $label = $Nodes[$header].Text
    $count = if ($label -match '^评论\s+(\d+)$') { [int]$Matches[1] }
        elseif ($header + 1 -lt $Nodes.Count -and $Nodes[$header + 1].Kind -eq 'Text' -and
            $Nodes[$header + 1].Text -match '^\d+$') { [int]$Nodes[$header + 1].Text }
        elseif ($empty) { 0 }
    return [pscustomobject]@{ publisher = $author; published = $published; empty = $empty; rows = $rows; displayed = $count }
}

if ($SelfTest) {
    $sample = @('Text:评论', 'Text:1', 'Image:厂家', 'Text:厂家', 'Text:作者', 'Text:8月28日',
        'Text:床垫拉扣机', 'Image:买家', 'Text:买家', 'Text:广东', 'Text:昨天', 'Text:多少钱',
        'Button:喜欢', 'Image:喜欢', 'Button:回复') | ForEach-Object {
        $parts = $_ -split ':', 2
        [pscustomobject]@{ Kind = $parts[0]; Text = $parts[1] }
    }
    $result = Get-PanelData $sample
    $reference = [datetime]::new(2026, 11, 28)
    if ($result.rows.Count -ne 1 -or $result.rows[0].comment -ne '多少钱' -or $result.displayed -ne 1 -or
        (Get-DateOnPage $result.published $reference) -ne $reference.AddMonths(-3) -or
        (Get-DateOnPage $result.rows[0].time $reference) -ne $reference.AddDays(-1) -or
        !(Test-Related '源田床垫自动打钮机' '床垫拉扣机') -or (Test-Related '床垫拉手缝制' '床垫拉扣机')) {
        throw '评论或设备解析自检失败。'
    }
    $makeCards = { param($labels) $labels | ForEach-Object { [pscustomobject]@{ date = $_ } } }
    if ((Test-OlderCard '3 个月前' $reference) -or (Test-OlderCard '8月28日' $reference) -or
        !(Test-OlderCard '8月27日' $reference) -or
        !(Test-OlderTail @(& $makeCards @('3个月前', '4个月前', '4个月前', '5个月前')) $reference) -or
        (Test-OlderTail @(& $makeCards @('4个月前', '', '4个月前')) $reference) -or
        (Test-OlderTail @(& $makeCards @('4个月前', '4个月前', '3个月前')) $reference) -or
        (Test-OlderTail @(& $makeCards @('4个月前', '4个月前', '2个月前')) $reference)) {
        throw '作品日期提前停止自检失败。'
    }
    '评论解析、日期边界、设备筛选和提前停止自检通过。'
    return
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Drawing, System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WeChatLeadDesktop {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X, Y; }
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out Rect bounds, int size);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();

    public static Point? NavigationPoint(IntPtr handle, int horizontal, int vertical) {
        Rect bounds;
        if (DwmGetWindowAttribute(handle, 9, out bounds, Marshal.SizeOf(typeof(Rect))) != 0) return null;
        double scale = GetDpiForWindow(handle) / 96.0;
        if (scale <= 0 || bounds.Right - bounds.Left < 640 * scale || bounds.Bottom - bounds.Top < 360 * scale) return null;
        var point = new Point { X = bounds.Left + (int)Math.Round(horizontal * scale),
                                Y = bounds.Top + (int)Math.Round(vertical * scale) };
        return GetAncestor(WindowFromPoint(point), 2) == handle ? point : (Point?)null;
    }

    public static bool ClickNavigation(IntPtr handle, int horizontal, int vertical) {
        var target = NavigationPoint(handle, horizontal, vertical);
        if (!target.HasValue) return false;
        var point = target.Value;
        if (!SetCursorPos(point.X, point.Y)) return false;
        if (GetAncestor(WindowFromPoint(point), 2) != handle) return false;
        mouse_event(2, 0, 0, 0, UIntPtr.Zero);
        mouse_event(4, 0, 0, 0, UIntPtr.Zero);
        return true;
    }
}
'@
$ae = [System.Windows.Automation.AutomationElement]
$pc = [System.Windows.Automation.PropertyCondition]
$type = [System.Windows.Automation.ControlType]
$descendants = [System.Windows.Automation.TreeScope]::Descendants
$children = [System.Windows.Automation.TreeScope]::Children
$all = [System.Windows.Automation.Condition]::TrueCondition
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$invoke = [System.Windows.Automation.InvokePattern]::Pattern
$value = [System.Windows.Automation.ValuePattern]::Pattern
$scroll = [System.Windows.Automation.ScrollPattern]::Pattern
$scrollItem = [System.Windows.Automation.ScrollItemPattern]::Pattern
$expandCollapse = [System.Windows.Automation.ExpandCollapsePattern]::Pattern

function Find-Type($Root, $Type) {
    $Root.FindAll($descendants, $pc::new($ae::ControlTypeProperty, $Type))
}

function Find-Name($Root, [string]$Name) {
    $Root.FindFirst($descendants, $pc::new($ae::NameProperty, $Name))
}

function Invoke-Control($Element) {
    if (!$Element) { throw '微信页面未提供所需的控件。' }
    $Element.GetCurrentPattern($invoke).Invoke()
}

function Get-Document([switch]$Player) {
    $documents = @(Find-Type $window $type::Document)
    if (!$Player) {
        return $documents | Where-Object { $_.Current.Name -like '*搜一搜*' -and !$_.Current.IsOffscreen } | Select-Object -Last 1
    }
    foreach ($document in $documents) {
        if ($document.Current.Name -ne '视频号' -or $document.Current.IsOffscreen) { continue }
        $pattern = $null
        if (!$document.TryGetCurrentPattern($value, [ref]$pattern)) { continue }
        if ($pattern.Current.Value -match '^https://liteapp\.weixin\.qq\.com/.+/pages/lite/feed\?[^#]*\beid=([^&]+)') {
            [pscustomobject]@{ element = $document; id = [Uri]::UnescapeDataString($Matches[1]) }
        }
    }
}

function Wait-For($Check, [int]$Seconds = 8) {
    $until = [datetime]::UtcNow.AddSeconds($Seconds)
    do {
        try { $result = & $Check; if ($result) { return $result } }
        catch [System.Windows.Automation.ElementNotAvailableException] {}
        Start-Sleep -Milliseconds 300
    } while ([datetime]::UtcNow -lt $until)
}

function Get-VideoTabs {
    $condition = $pc::new($ae::ClassNameProperty, 'Tab')
    foreach ($tab in $window.FindAll($descendants, $condition)) {
        try {
            $parent = $walker.GetParent($tab)
            if ($parent -and $parent.Current.ClassName -eq 'FlueTabContainer') {
                [pscustomobject]@{ id = $tab.GetRuntimeId() -join '-'; element = $tab }
            }
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
}

function Get-NewVideoTabId([string[]]$Before) {
    $tabs = @(Get-VideoTabs)
    if ($tabs.Count -ne $Before.Count + 1) { return }
    $currentIds = @($tabs | ForEach-Object id)
    if (@($Before | Where-Object { $_ -notin $currentIds }).Count) { return }
    $newTab = $tabs | Where-Object { $_.id -notin $Before }
    if ($newTab) { return $newTab.id }
}

function Close-ScriptVideoTab([string]$TabId) {
    if (!$TabId) { return }
    try {
        $tab = Get-VideoTabs | Where-Object id -CEQ $TabId | Select-Object -First 1
        if (!$tab) { return }
        $close = @(Find-Type $tab.element $type::Button | Where-Object {
            $_.Current.Name -eq '关闭' -and $_.Current.ClassName -eq 'ImageButton' -and !$_.Current.IsOffscreen
        })
        if ($close.Count -ne 1) { return }
        Invoke-Control $close[0]
        $closed = Wait-For { !(Get-VideoTabs | Where-Object id -CEQ $TabId) } 2
        if ($closed) { Write-Verbose '已关闭脚本打开的视频标签页。' }
    } catch {
        Write-Verbose '暂未关闭本轮视频标签页，已保留读取结果。'
    }
}

function Get-Cards($Document) {
    foreach ($item in (Find-Type $Document $type::ListItem)) {
        $name = $item.Current.Name
        if ($name -notmatch $cardPattern) { continue }
        $body = ($name -replace $cardPattern, '').Trim()
        $match = [regex]::Match($body, '(?:\d+\s*(?:小时|天|周|个月|年)前|昨天|今天|\d{1,2}月\d{1,2}日)$')
        $date = if ($match.Success) { $match.Value } else { '' }
        $key = if ($date) { $body.Substring(0, $match.Index).Trim() } else { $body }
        [pscustomobject]@{ element = $item; key = $key; date = $date }
    }
}

function Get-ScrollPattern($Document, $Near) {
    $node = $Near
    for ($i = 0; $node -and $i -lt 10; $i++) {
        $pattern = $null
        if ($node.TryGetCurrentPattern($scroll, [ref]$pattern) -and $pattern.Current.VerticallyScrollable) { return $pattern }
        if ($node.Equals($Document)) { break }
        $node = $walker.GetParent($node)
    }
}

function Move-Down($Document, $Last) {
    $pattern = Get-ScrollPattern $Document $Last
    if ($pattern -and $pattern.Current.VerticalScrollPercent -lt 100) {
        $pattern.SetScrollPercent(-1, 100)
        return
    }
    if ($Last) {
        $item = $null
        if ($Last.TryGetCurrentPattern($scrollItem, [ref]$item)) { $item.ScrollIntoView() }
    }
}

function Test-ResultsEnd($Document, $Last) {
    if (!$Last -or [WeChatLeadDesktop]::GetForegroundWindow() -ne [IntPtr]$window.Current.NativeWindowHandle) { return $false }
    $viewport = $Document.Current.BoundingRectangle
    $edge = $Last.Current.BoundingRectangle.Bottom
    $top = [int][Math]::Max($viewport.Top, $edge + 5)
    $height = [int][Math]::Min(76, $viewport.Bottom - $top - 2)
    if ($height -lt 5 -or $viewport.Width -lt 150) { return $false }
    $left = [int]($viewport.Left + $viewport.Width / 2 - 44)
    $sample = [Drawing.Bitmap]::new(89, $height)
    $graphics = [Drawing.Graphics]::FromImage($sample)
    try {
        $graphics.CopyFromScreen($left, $top, 0, 0, $sample.Size)
        for ($y = 0; $y -lt $height; $y++) {
            $background = [Math]::Min($sample.GetPixel(0, $y).G, $sample.GetPixel(88, $y).G)
            if ($background -lt 175 -or $background - $sample.GetPixel(44, $y).G -lt 8) { continue }
            $runs = @(0, 0)
            for ($x = 9; $x -lt 35; $x++) {
                if ($background - $sample.GetPixel($x, $y).G -ge 7) { $runs[0]++ }
                if ($background - $sample.GetPixel(88 - $x, $y).G -ge 7) { $runs[1]++ }
            }
            if ($runs[0] -ge 14 -and $runs[1] -ge 14 -and [Math]::Abs($runs[0] - $runs[1]) -le 5) {
                return $true
            }
        }
    } catch [ComponentModel.Win32Exception] {
        return $false
    } finally {
        $graphics.Dispose()
        $sample.Dispose()
    }
    return $false
}

function Get-Panel($Player) {
    $nodes = @($Player.element.FindAll($descendants, $all) | ForEach-Object {
        if ($_.Current.Name) {
            [pscustomobject]@{ Kind = $_.Current.ControlType.ProgrammaticName.Substring(12); Text = $_.Current.Name }
        }
    })
    Get-PanelData $nodes
}

function Find-CommentButton($Player) {
    Find-Type $Player.element $type::Button |
        Where-Object { $_.Current.Name -match '^评论(?:[，,\s]+.*)?$' -and !$_.Current.IsOffscreen } |
        Select-Object -First 1
}

function Copy-ClipboardSnapshot($ClipboardData) {
    if (!$ClipboardData) { return }
    $formats = @($ClipboardData.GetFormats($false))
    if (!$formats.Count) { return }
    $snapshot = [Windows.Forms.DataObject]::new()
    $supported = @('UnicodeText', 'Text', 'OEMText', 'HTML Format', 'Rich Text Format', 'Csv', 'FileDrop',
        'Bitmap', 'DeviceIndependentBitmap', 'PNG', 'Locale', 'Preferred DropEffect',
        'Chromium internal source RFH token', 'Chromium internal source URL')
    foreach ($format in $formats) {
        if ($format -notin $supported) { throw 'Clipboard format cannot be preserved.' }
        $data = $ClipboardData.GetData($format, $false)
        if ($data -is [IO.MemoryStream]) { $data = [IO.MemoryStream]::new($data.ToArray()) }
        elseif ($data -is [Drawing.Bitmap]) { $data = $data.Clone() }
        elseif ($data -isnot [string] -and $data -isnot [string[]]) { throw 'Clipboard data cannot be preserved.' }
        $snapshot.SetData($format, $false, $data)
    }
    return $snapshot
}

function Get-WeChatShareUrl($Player) {
    $clipboard = [Windows.Forms.Clipboard]
    $sequence = [WeChatLeadDesktop]::GetClipboardSequenceNumber()
    $copiedSequence = $null
    try {
        $previousClipboard = Copy-ClipboardSnapshot ($clipboard::GetDataObject())
        $activePlayer = Get-Document -Player | Select-Object -Last 1
        if (!$activePlayer -or $activePlayer.id -cne $Player.id) { return }
        $heading = Find-Type $activePlayer.element $type::Text | Where-Object {
            !$_.Current.IsOffscreen -and $_.Current.Name -match '^评论(?:\s+\S+)?$'
        } | Select-Object -First 1
        if ($heading) {
            $area = $walker.GetParent($heading)
            for ($level = 0; $area -and $level -lt 2; $level++) {
                $close = @(Find-Type $area $type::Button | Where-Object {
                    !$_.Current.IsOffscreen -and $_.Current.Name -eq '关闭'
                })
                if ($close.Count -eq 1) { Invoke-Control $close[0]; break }
                $area = $walker.GetParent($area)
            }
        }
        $share = Wait-For {
            Find-Type $activePlayer.element $type::Button | Where-Object {
                !$_.Current.IsOffscreen -and $_.Current.Name -match '^分享(?:[，,\s]+.*)?$'
            } | Select-Object -First 1
        } 2
        if (!$share) { Write-Verbose '这条作品未找到分享按钮。'; return }
        $expand = $null
        if ($share.TryGetCurrentPattern($expandCollapse, [ref]$expand)) { $expand.Expand() }
        else { Invoke-Control $share }
        $copy = Wait-For {
            $window.FindAll($descendants, $pc::new($ae::NameProperty, '复制链接')) | Where-Object {
                !$_.Current.IsOffscreen -and $_.Current.ControlType -in @($type::Button, $type::MenuItem, $type::Hyperlink)
            } | Select-Object -First 1
        } 2
        if (!$copy) { Write-Verbose '分享菜单未提供复制链接控件。'; return }
        if ([WeChatLeadDesktop]::GetClipboardSequenceNumber() -ne $sequence) { return }
        $current = Get-Document -Player | Select-Object -Last 1
        if (!$current -or $current.id -cne $Player.id) { return }
        Invoke-Control $copy
        $copied = Wait-For {
            $currentSequence = [WeChatLeadDesktop]::GetClipboardSequenceNumber()
            if ($currentSequence -eq $sequence) { return }
            try { $text = $clipboard::GetText() } catch [Runtime.InteropServices.ExternalException] { return }
            if ([WeChatLeadDesktop]::GetClipboardSequenceNumber() -eq $currentSequence -and
                $text -match '(?:^|\s)(https://weixin\.qq\.com/sph/[A-Za-z0-9_-]{1,256})(?=$|[?\s])') {
                [pscustomobject]@{ url = $Matches[1]; sequence = $currentSequence }
            }
        } 2
        if ($copied) {
            $copiedSequence = $copied.sequence
            return $copied.url
        }
        Write-Verbose '剪贴板未返回视频号官方分享链接。'
    } catch {
        Write-Verbose '这条作品的分享链接未能复制，询盘仍会保留。'
    } finally {
        if ($null -ne $copiedSequence -and [WeChatLeadDesktop]::GetClipboardSequenceNumber() -eq $copiedSequence) {
            try {
                if ($previousClipboard) { $clipboard::SetDataObject($previousClipboard, $true, 3, 50) }
                else { $clipboard::Clear() }
            } catch [Runtime.InteropServices.ExternalException] {
                Write-Verbose '系统剪贴板暂不可用。'
            }
        }
    }
}

function Exit-Setup([int]$Code, [string]$Message) {
    if ($InputPath) {
        $failure = @{ setup_error = $Message } | ConvertTo-Json -Compress
        [IO.File]::WriteAllText($OutputPath, $failure)
    }
    Write-Warning $Message
    exit $Code
}

function Test-WeChatLoginWindow($Window) {
    foreach ($label in @('登录', '登录微信', '进入微信', '扫码登录', '请使用手机微信扫码登录')) {
        $control = Find-Name $Window $label
        if ($control -and !$control.Current.IsOffscreen) { return $true }
    }
    return $false
}

function Test-DiscoverMenu {
    $videoIcon = [WeChatLeadDesktop]::NavigationPoint($windowHandle, 86, 151)
    $searchIcon = [WeChatLeadDesktop]::NavigationPoint($windowHandle, 86, 200)
    if (!$videoIcon -or !$searchIcon) { return $false }
    $sample = [Drawing.Bitmap]::new(21, 21)
    $graphics = [Drawing.Graphics]::FromImage($sample)
    try {
        foreach ($icon in @($videoIcon, $searchIcon)) {
            $graphics.CopyFromScreen(($icon.X - 10), ($icon.Y - 10), 0, 0, $sample.Size)
            $matching = 0
            $green = 0
            $white = 0
            for ($x = 0; $x -lt 21; $x++) {
                for ($y = 0; $y -lt 21; $y++) {
                    $color = $sample.GetPixel($x, $y)
                    if ($color.G - $color.R -ge 40 -and $color.G - $color.B -ge 20) { $green++ }
                    if ([Math]::Min($color.R, [Math]::Min($color.G, $color.B)) -ge 215) { $white++ }
                    if ($color.R -lt 175 -or $color.R - $color.B -lt 45) { continue }
                    if (($icon.Y -eq $videoIcon.Y -and $color.G - $color.B -ge 22) -or
                        ($icon.Y -eq $searchIcon.Y -and $color.R - $color.G -ge 46)) { $matching++ }
                }
            }
            $selected = $icon.Y -eq $searchIcon.Y -and $green -ge 160 -and $white -ge 7
            if ($matching -lt 7 -and !$selected) { return $false }
        }
        return $true
    } catch [ComponentModel.Win32Exception] {
        return $false
    } finally {
        $graphics.Dispose()
        $sample.Dispose()
    }
}

function Open-WeChatNavigation([string]$Name, [int]$X, [int]$Y) {
    foreach ($element in $window.FindAll($descendants, $pc::new($ae::NameProperty, $Name))) {
        $pattern = $null
        if (!$element.Current.IsOffscreen -and $element.TryGetCurrentPattern($invoke, [ref]$pattern)) {
            $pattern.Invoke()
            return $true
        }
    }
    # This version of WeChat renders the native navigation rail without accessibility buttons.
    if ($Name -eq '搜一搜' -and !(Test-DiscoverMenu)) { return $false }
    return [WeChatLeadDesktop]::ClickNavigation($windowHandle, $X, $Y)
}

function Find-VideoSearchTab($Document) {
    $tabs = @(Find-Type $Document $type::ListItem | Where-Object {
        !$_.Current.IsOffscreen -and $_.Current.ClassName -match '^unit__item(?:\s|$)'
    })
    $named = $tabs | Where-Object { $_.Current.Name -in ('视频', '视频号') } | Select-Object -First 1
    if ($named) { return $named }
    foreach ($label in @('视频', '视频号')) {
        $control = Find-Name $Document $label
        $pattern = $null
        if ($control -and !$control.Current.IsOffscreen -and $control.TryGetCurrentPattern($invoke, [ref]$pattern)) {
            return $control
        }
    }
    # Unnamed tabs in the current search layout are ordered AI 搜索, 全部, 视频.
    if ($tabs.Count -ge 3 -and $tabs[0].Current.ClassName -match '\bunit__item--ai_first\b' -and
        $tabs[1].Current.ClassName -match '\bselected\b') {
        return $tabs[2]
    }
}

$windows = @($ae::RootElement.FindAll($children, $pc::new($ae::NameProperty, '微信')) | Where-Object {
    (Get-Process -Id $_.Current.ProcessId -ErrorAction SilentlyContinue).Name -in ('Weixin', 'WeChat')
})
if (!$windows.Count) { Exit-Setup 11 '请打开电脑微信并登录，再重新搜索。' }
if ($windows.Count -gt 1) { Exit-Setup 12 '请只保留一个微信主窗口后重试。' }
$window = $windows[0]
$windowHandle = [IntPtr]$window.Current.NativeWindowHandle
if ([WeChatLeadDesktop]::IsIconic($windowHandle) -or $window.Current.BoundingRectangle.IsEmpty) {
    [void][WeChatLeadDesktop]::ShowWindowAsync($windowHandle, 9)
    $restored = Wait-For {
        ![WeChatLeadDesktop]::IsIconic($windowHandle) -and !$window.Current.BoundingRectangle.IsEmpty
    } 4
    if (!$restored) { Exit-Setup 12 '微信窗口未能从最小化恢复。请从任务栏打开微信后重试。' }
}
[void][WeChatLeadDesktop]::SetForegroundWindow($windowHandle)
$search = Get-Document
if (!$search) {
    $rectangle = $window.Current.BoundingRectangle
    if ((Test-WeChatLoginWindow $window) -or (!$rectangle.IsEmpty -and $rectangle.Width -lt 540)) {
        Exit-Setup 10 '请先在电脑微信登录，登录后再重新搜索。'
    }
    if ([WeChatLeadDesktop]::GetForegroundWindow() -ne $windowHandle) {
        [void][WeChatLeadDesktop]::BringWindowToTop($windowHandle)
    }
    $null = Wait-For { [WeChatLeadDesktop]::NavigationPoint($windowHandle, 31, 255) } 2
    if (!(Test-DiscoverMenu)) {
        if (!(Open-WeChatNavigation '发现' 31 255)) {
            Exit-Setup 12 '无法点击微信「发现」。请让电脑微信窗口可见后重试。'
        }
        $null = Wait-For { (Get-Document) -or (Test-DiscoverMenu) }
    }
    $search = Get-Document
    if (!$search -and !(Open-WeChatNavigation '搜一搜' 126 200)) {
        Exit-Setup 12 '无法点击微信「搜一搜」。请让电脑微信窗口可见后重试。'
    }
    if (!$search) { $search = Wait-For { Get-Document } }
    if (!$search) { Exit-Setup 12 '未能进入微信「搜一搜」，请检查电脑微信窗口后重试。' }
    Write-Verbose '已自动打开微信「搜一搜」。'
}
if ($InputPath) {
    $inputData = Get-Content -LiteralPath $InputPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $Keyword = [string]$inputData.keyword
}
$terms = @($Keyword -split '[#＃]' | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique)
if (!$terms.Count -or $terms.Count -gt 5) { throw '请输入 1 到 5 个关键词，用 # 分隔。' }

$keywordReports = [Collections.Generic.List[object]]::new()
$videos = [Collections.Generic.List[object]]::new()
$leads = [Collections.Generic.List[object]]::new()
$seenIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$seenAcrossKeywords = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$relatedCards = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$recentCounts = @{ '3' = 0; '7' = 0; '30' = 0 }
$unknownCommentTimes = 0
foreach ($term in $terms) {
    Write-Host "搜索 $term"
    $search = Get-Document
    $edit = $search.FindFirst($descendants, $pc::new($ae::AutomationIdProperty, 'weixin-search-input'))
    if (!$edit) { $edit = Find-Type $search $type::Edit | Select-Object -First 1 }
    if (!$edit) { throw '搜一搜页面未提供搜索框。' }
    $edit.GetCurrentPattern($value).SetValue($term)
    Invoke-Control (Find-Name $search '搜索')
    $searchTitle = '^' + [regex]::Escape($term) + '(?:\s+-|$)'
    $search = Wait-For { $page = Get-Document; if ($page -and $page.Current.Name -match $searchTitle) { $page } }
    if (!$search) { throw "微信未打开关键词「$term」的结果。" }
    $latest = Find-Name $search '最新'
    if (!$latest) {
        $tab = Wait-For { $page = Get-Document; if ($page) { Find-VideoSearchTab $page } } 4
        if ($tab) { Invoke-Control $tab }
        $latest = Wait-For {
            $page = Get-Document
            if ($page -and $page.Current.Name -match ' - 视频(?:号)? - 搜一搜$') { Find-Name $page '最新' }
        } 5
        if (!$latest) { Exit-Setup 12 '未能切换到微信搜一搜的「视频」分类，请检查微信搜索页后重试。' }
    }
    Invoke-Control $latest
    $scanTime = [Diagnostics.Stopwatch]::StartNew()
    Start-Sleep -Milliseconds 900
    $seenCards = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $found = [ordered]@{}
    $quiet = 0
    $status = '达到翻页上限'
    for ($step = 0; $step -lt 35 -and $quiet -lt 3; $step++) {
        $search = Get-Document
        $cards = @(Get-Cards $search)
        $before = $seenCards.Count
        foreach ($card in $cards) {
            [void]$seenCards.Add($card.key)
            [void]$seenAcrossKeywords.Add($card.key)
            if (Test-OlderCard $card.date) { continue }
            $found[$card.key] = $card
        }
        if ($seenCards.Count -eq $before) { $quiet++ } else { $quiet = 0 }
        if (Test-OlderTail $cards) {
            $status = '达到三个月日期范围'
            break
        }
        if ($quiet -gt 0 -and $cards.Count -and (Test-ResultsEnd $search $cards[-1].element)) {
            $status = '已翻到底'
            break
        }
        if ($cards.Count) { Move-Down $search $cards[-1].element }
        Start-Sleep -Milliseconds 750
    }
    if ($quiet -ge 3 -and $status -ne '已翻到底') {
        $position = if ($cards.Count) { Get-ScrollPattern $search $cards[-1].element }
        $status = if ($position -and $position.Current.VerticalScrollPercent -ge 100) {
            '已到滚动底部，未确认末尾标志'
        } else { '停止加载' }
    }
    $keywordReports.Add([pscustomobject]@{
        keyword = $term; discovered = $seenCards.Count; retained_cards = $found.Count
        status = $status; scan_seconds = [Math]::Round($scanTime.Elapsed.TotalSeconds, 1)
    })
    foreach ($card in $found.Values) {
        if (!(Test-Related $card.key $term)) { continue }
        [void]$relatedCards.Add($card.key)
        $video = [ordered]@{ keyword = $term; title = $card.key; publication = $null; publisher = ''; work_id = $null
            eligible = $null; status = '未打开'; comment_count = 0; displayed = $null }
        $videos.Add([pscustomobject]$video)
        $record = $videos[$videos.Count - 1]
        $ownedTabId = $null
        try {
            $before = @(Get-Document -Player | ForEach-Object { $_.id })
            $fresh = Get-Cards (Get-Document) | Where-Object key -CEQ $card.key | Select-Object -First 1
            if (!$fresh) { continue }
            $beforeTabs = @(Get-VideoTabs | ForEach-Object id)
            Invoke-Control $fresh.element
            $ownedTabId = Get-NewVideoTabId $beforeTabs
            $ready = Wait-For {
                $candidate = Get-Document -Player | Where-Object { $_.id -notin $before } | Select-Object -Last 1
                if ($candidate) {
                    $commentButton = Find-CommentButton $candidate
                    if ($commentButton) { [pscustomobject]@{ player = $candidate; button = $commentButton } }
                }
            }
            if (!$ownedTabId -and $ready) { $ownedTabId = Get-NewVideoTabId $beforeTabs }
            if (!$ready) { $record.status = '作品或评论按钮未加载'; continue }
            $player = $ready.player
            $record.work_id = $player.id
            if (!$seenIds.Add($player.id)) { $record.status = '重复作品'; continue }
            Invoke-Control $ready.button
            $panel = Wait-For {
                $current = Get-Panel $player
                if ($current -and ($current.empty -or $current.rows.Count -or $null -ne $current.displayed)) { $current }
            } 5
            if (!$panel) { $panel = Get-Panel $player }
            if (!$panel) { $record.status = '评论区未加载'; continue }
            $record.publisher = $panel.publisher
            $actual = Get-DateOnPage $panel.published
            if ($panel.published -match '^(?:3\s*个月|\d+年)前$') { $actual = $null }
            if (!$actual) { $record.status = '发布日期待核'; continue }
            $record.publication = $actual.ToString('yyyy-MM-dd')
            $record.eligible = $actual -ge $cutoff
            if (!$record.eligible) { $record.status = '超出作品日期范围'; continue }
            $rows = [ordered]@{}
            for ($pageNumber = 0; $pageNumber -lt 18; $pageNumber++) {
                $previous = $rows.Count
                foreach ($comment in $panel.rows) {
                    $rows[(@($comment.commenter, $comment.time, $comment.comment) -join "`0")] = $comment
                }
                if ($panel.empty -or ($null -ne $panel.displayed -and $rows.Count -ge $panel.displayed) -or
                    ($pageNumber -gt 0 -and $previous -eq $rows.Count)) { break }
                $reply = Find-Type $player.element $type::Button | Where-Object { $_.Current.Name -eq '回复' } | Select-Object -Last 1
                if (!$reply) { break }
                Move-Down $player.element $reply
                Start-Sleep -Milliseconds 800
                $next = Get-Panel $player
                if (!$next) { break }
                $panel = $next
            }
            $record.comment_count = $rows.Count
            $record.displayed = $panel.displayed
            $record.status = if ($panel.empty -or ($null -ne $panel.displayed -and $rows.Count -ge $panel.displayed)) { '已读完' } else { '部分读取' }
            $matched = [Collections.Generic.List[object]]::new()
            foreach ($comment in $rows.Values) {
                $when = Get-DateOnPage $comment.time
                if (!$when) { $unknownCommentTimes++; continue }
                $age = ($today - $when).Days
                foreach ($windowDays in @('3', '7', '30')) {
                    if ($age -lt [int]$windowDays) { $recentCounts[$windowDays]++ }
                }
                if ($age -ge $Days -or $comment.commenter -eq $panel.publisher) { continue }
                $reason = $signals.Keys | Where-Object { $comment.comment -match $_ } | Select-Object -First 1
                if (!$reason) { continue }
                $matched.Add([pscustomobject]@{ platform = 'wechat'; work_id = $record.work_id; keyword = $term; video_url = ''
                    publisher = $panel.publisher; video_title = $card.key; video_date = $record.publication
                    source = if ($panel.publisher -match '卓力格|Zolytech') { 'own' }
                        elseif ($panel.publisher -match '机械|智能装备|自动化|床垫设备|mattress.machine') { 'competitor' }
                        else { 'other' }
                    commenter = $comment.commenter; comment = $comment.comment; comment_time = $comment.time
                    age_days = $age; reason = $signals[$reason] })
            }
            if ($matched.Count) {
                $shareUrl = Get-WeChatShareUrl $player
                foreach ($lead in $matched) {
                    if ($shareUrl) { $lead.video_url = $shareUrl }
                    $leads.Add($lead)
                }
            }
        } catch {
            $record.status = '读取失败'
            Write-Verbose $_.Exception.Message
        } finally {
            Close-ScriptVideoTab $ownedTabId
        }
        Write-Verbose "$($record.status) $($record.publisher) $($record.comment_count)"
    }
}

$output = [pscustomobject]@{
    platform = 'wechat'; keywords = $keywordReports; publication_start = $cutoff.ToString('yyyy-MM-dd')
    publication_end = $today.ToString('yyyy-MM-dd'); comment_days = $Days
    discovered_videos = $seenAcrossKeywords.Count; related_videos = $relatedCards.Count
    recent_counts = $recentCounts; unknown_time_count = $unknownCommentTimes
    eligible_videos = @($videos | Where-Object eligible -EQ $true).Count
    fully_read_videos = @($videos | Where-Object status -EQ '已读完').Count
    comment_count = [int](($videos | Measure-Object comment_count -Sum).Sum)
    videos = $videos; leads = $leads
}
$resultPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
[IO.File]::WriteAllText($resultPath, ($output | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
Write-Host "已输出 $resultPath，共 $($leads.Count) 条疑似询盘。"
