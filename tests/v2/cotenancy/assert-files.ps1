# TEST ONLY — bounded filesystem/identity consequence, not CP-int-003 closure.
param([Alias('Home')][string]$Root,[string]$Snapshot)
$ErrorActionPreference='Stop'
try {
  $markerPath=Join-Path $Root 'isc-cotenancy-seed.json'
  if(-not(Test-Path -LiteralPath $markerPath -PathType Leaf)){exit 1}
  $marker=[IO.File]::ReadAllText($markerPath)|ConvertFrom-Json
  $isc=Join-Path $Root 'isc-root'
  if(-not(Test-Path -LiteralPath $isc -PathType Container)){'false';exit 0}
  $items=@(Get-ChildItem -LiteralPath $isc -Recurse -Force)
  $locks=@($items|Where-Object{-not $_.PSIsContainer -and $_.Name -eq '.lock'})
  $parts=@($items|Where-Object{-not $_.PSIsContainer -and $_.Name -like '*.tar.gz.part'})
  $both=@(foreach($p in Get-ChildItem -LiteralPath $isc -Directory -Force){foreach($j in Get-ChildItem -LiteralPath $p.FullName -Directory -Force){if($j.Name -ne '_archive' -and (Test-Path -LiteralPath (Join-Path $p.FullName "_archive\$($j.Name).tar.gz"))){$j.FullName}}})
  $archive=Join-Path $isc 'cotenancy\_archive\fixture.tar.gz'
  $archived=(Test-Path -LiteralPath $archive -PathType Leaf) -and -not(Test-Path -LiteralPath (Join-Path $isc 'cotenancy\fixture'))
  $same=$false
  if($archived){
    $tar=Join-Path $env:SystemRoot 'System32\tar.exe'
    $members=@(& $tar -tzf $archive|ForEach-Object{$_ -replace '\\','/'});if($LASTEXITCODE){exit 1}
    $lines=@(& $tar -xOzf $archive 'fixture/events.jsonl');if($LASTEXITCODE){exit 1}
    $text=($lines|ForEach-Object{"$_`n"}) -join ''
    $hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($text))).ToLowerInvariant()
    $same=($members -contains 'fixture/events.jsonl') -and ($members -contains 'fixture/plan.md') -and -not($members -match '(^|/)\.lock$') -and ($hash -ceq $marker.events_sha256)
  }
  if(-not $locks.Count -and -not $parts.Count -and -not $both.Count -and $archived -and $same){'true'}else{'false'}
}catch{exit 1}
