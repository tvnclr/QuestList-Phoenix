# Tests the parts of the built app that touch someone's files, without touching any: test.ps1 <QuestListPhoenixRepair.exe>
param([Parameter(Mandatory)][string]$Exe)
$ErrorActionPreference = 'Stop'
$app = [Reflection.Assembly]::LoadFrom((Resolve-Path $Exe).Path)
$any = [Reflection.BindingFlags]'Static,Public,NonPublic'
$failed = 0
function Call($type, $method, [object[]]$with) {
    $with = @($with | ForEach-Object { if ($_ -is [psobject]) { $_.psobject.BaseObject } else { $_ } })
    $app.GetType("QuestListRepair.Core.$type").GetMethod($method, $any).Invoke($null, $with)
}
function Check($name, $actual, $expected) {
    if ("$actual" -ceq "$expected") { "ok      $name" } else { $script:failed++; "FAILED  $name`n  expected $expected`n  actual   $actual" }
}

$key = 'plugins.Questify.enabled'
Check 'settings start with the new value' (Call EquicordSettings Set @('', $key, $true)) '{"plugins.Questify.enabled":true}'
Check 'an empty object gets it without a comma' (Call EquicordSettings Set @('{ }', $key, $true)) '{"plugins.Questify.enabled":true }'
Check 'a value that is there changes in place' (Call EquicordSettings Set @("{`n  `"a`": 1.50,`n  `"$key`": false,`n  `"b`": [true, {`"$key`": false}]`n}", $key, $true)) "{`n  `"a`": 1.50,`n  `"$key`": true,`n  `"b`": [true, {`"$key`": false}]`n}"
Check 'the last value changes too' (Call EquicordSettings Set @("{`"$key`":{`"x`":`"}`"}}", $key, $false)) "{`"$key`":false}"
$odd = '{"text":"a \"quoted\" } , \\","date":"\/Date(1)\/","big":12345678901234567890,"accent":"\u00e9 é"}'
Check 'every other byte stays' (Call EquicordSettings Set @($odd, $key, $false)) ($odd.TrimEnd('}') + ",`"$key`":false}")
foreach ($broken in '{"a":', '{"a":"b', 'nothing') {
    $said = try { Call EquicordSettings Set @($broken, $key, $true) } catch { 'refused' }
    Check "broken settings are refused: $broken" $said 'refused'
}

$published = 'DllAsset', 'InjectorAsset' | ForEach-Object { $app.GetType('QuestListRepair.Core.Paths').GetField($_, $any).GetValue($null) }
function Release($tag, $day, $draft, $digest) {
    @{ tag_name = $tag; published_at = "2026-12-${day}T00:00:00Z"; draft = $draft; prerelease = $true
       assets = @($published + 'QuestList-Phoenix-Setup.exe' | ForEach-Object { @{ name = $_; size = 5; digest = $digest; browser_download_url = "https://example.test/$_" } }) }
}
$json = ConvertTo-Json -Depth 6 @((Release 'old' 27 $false 'sha256:aa'), (Release 'newest' 29 $false 'sha256:bb'), (Release 'draft' 30 $true 'sha256:cc'), (Release 'without-hash' 31 $false $null))
$public = [Reflection.BindingFlags]'Instance,Public,NonPublic'
function Tag($wanted) { $found = Call Releases Pick @($json, $wanted); if ($null -eq $found) { 'none' } else { $found.GetType().GetProperty('Tag', $public).GetValue($found) } }
Check 'the newest release with hashes is taken' (Tag $null) 'newest'
Check 'a release can be asked for' (Tag 'old') 'old'
$lone = Call Releases Pick @((ConvertTo-Json -Depth 6 (Release 'questlist-dev' 29 $false 'sha256:bb')), $null)
Check 'a release without a list is read' $lone.GetType().GetProperty('Tag', $public).GetValue($lone) 'questlist-dev'
$foreign = (ConvertTo-Json -Depth 6 @(, (Release 'other channel' 29 $false 'sha256:bb'))).Replace($published[0], 'other.dll')
Check 'a release of the other channel is not taken' ($null -eq (Call Releases Pick @($foreign, $null))) 'True'
Check 'a draft is not taken' (Tag 'draft') 'none'
Check 'files without a hash are not taken' (Tag 'without-hash') 'none'

$file = [IO.Path]::GetTempFileName(); [IO.File]::WriteAllText($file, 'hello')
$asset = $app.GetType('QuestListRepair.Core.Asset')
function Matches($size, $hash) { $app.GetType('QuestListRepair.Core.Releases').GetMethod('Matches', $any).Invoke($null, @($file, [Activator]::CreateInstance($asset, @('equicord.dll', '', [long]$size, $hash)))) }
$hello = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
Check 'a file with the right hash is taken' (Matches 5 $hello) 'True'
Check 'a changed file is refused' (Matches 5 $hello.Replace('2c', '3c')) 'False'
Check 'a cut off file is refused' (Matches 6 $hello) 'False'
Remove-Item $file

$order = $app.GetType('QuestListRepair.Core.Phoenix').GetNestedType('VersionOrder', 'NonPublic').GetField('Instance', $any).GetValue($null)
$compare = $order.GetType().GetMethod('Compare')
Check '2.0.102170 is newer than 2.0.99999' ([Math]::Sign($compare.Invoke($order, @([uint32[]](2, 0, 102170), [uint32[]](2, 0, 99999))))) 1
Check '2.0.1 is newer than 2.0' ([Math]::Sign($compare.Invoke($order, @([uint32[]](2, 0, 1), [uint32[]](2, 0))))) 1

$choices = [ordered]@{ '' = $false; 'distribution = "app"' = $false; "# distribution = `"phoenix`"" = $false; "[other]`ndistribution = `"phoenix`"" = $false
    'distribution = "phoenix"' = $true; "a = 1`r`ndistribution=`"phoenix`" # chosen`r`n[other]`r`nb = 2`r`n" = $true }
foreach ($settings in $choices.Keys) { Check "the chosen client is read: $($settings -replace '\s+', ' ')" (Call Phoenix ChoosesPhoenix @($settings)) $choices[$settings] }

$paths = $app.GetType('QuestListRepair.Core.Paths')
$names = 'QuestListDir', 'BackupDir', 'LogDir', 'BuildDir' | ForEach-Object { $paths.GetField($_, $any).GetValue($null) }
Check 'no folder is shared with QuestList for the older Discord' (@($names | Where-Object { $_ -match '\\QuestList(\\|$)' }).Count) 0

$strings = $app.GetType('QuestListRepair.Strings').GetMethod('Check', $any).Invoke($null, @())
Check 'both languages have the same texts' ($strings -join ', ') ''
if ($failed) { "$failed failed"; exit 1 }
'all passed'
