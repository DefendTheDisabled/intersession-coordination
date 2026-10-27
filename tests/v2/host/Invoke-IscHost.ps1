#requires -Version 7.4
# CP-int-002 §8.2–8.3 / CP-int-003 T-H12 / CP-int-004 T-H13. TEST ONLY; owned HOUSE-08 lifecycle.
[CmdletBinding()]
param([ValidatePattern('^[a-z0-9-]+$')][string]$Label,
  [string]$Cases='1,2',
  [ValidateSet('none','no-write','no-admission','no-revert','no-cancel','no-boundary','splice','absent','live-owner')][string]$Variant='none',
  [string]$Code='C:\ai-work\DTD\_agent-worktrees\opencode-pr\opencode_main\v2-harness-host\worktree',
  [string]$PacketRepository='')
$ErrorActionPreference='Stop'
$Code=[IO.Path]::GetFullPath($Code)
$launcher='C:\ai-work\DTD\opencode-pr\Artifacts_Agents\oc-migrations\v1-v2\launch\Start-OcV2.ps1'
function LauncherPin(){
  $pins=[regex]::Matches([IO.File]::ReadAllText($launcher),'(?m)^\$OcV2CodePin=''([0-9a-f]{40})''\r?$')
  if($pins.Count -ne 1){throw 'Launcher code pin is not one exact commit'};return $pins[0].Groups[1].Value
}
$pin=LauncherPin
if($pin -cne '8408fe5178787b83a9abb0d1d26c4c2acea2f482'){throw 'Authorised CP-int-004 v2 pin changed; stop rather than follow it'}
$bun='C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
if(-not $PacketRepository){$PacketRepository=$repo};$PacketRepository=[IO.Path]::GetFullPath($PacketRepository)
$packet=Join-Path $PacketRepository 'packet\v2'
$base='C:\ai-work\testing\_test-runs'; $run=Join-Path $base $Label; $out=Join-Path $PSScriptRoot "receipts\$Label"
if (-not $Label -or -not (Test-Path -LiteralPath $base) -or (Test-Path -LiteralPath $run) -or (Test-Path -LiteralPath $out)) {throw 'Missing scratch parent/label or reused label'}
function Pin() { $head=git -C $Code rev-parse HEAD;if($LASTEXITCODE -or $head.Trim() -cne $pin -or (LauncherPin) -cne $pin){throw 'Host/launcher pin drift'}; git -C $Code diff --quiet HEAD --; if($LASTEXITCODE){throw 'Tracked host tree is dirty'};return $head.Trim() }
$codeHead=Pin
git -C $repo diff --quiet HEAD -- tests/v2/host tests/helpers/t15-env-probe.ts tests/helpers/v2-native-env-probe.ts src scripts
if($LASTEXITCODE){throw 'Host fixtures/source/scripts differ from the recorded source HEAD'}
$sourceHead=(git -C $repo rev-parse HEAD).Trim();if($LASTEXITCODE){throw 'Source HEAD unavailable'}
$packetHead=(git -C $PacketRepository rev-parse HEAD).Trim();if($LASTEXITCODE -or $packetHead -cne $sourceHead){throw 'Private packet repository is not the exact source HEAD'}
$check=& $bun --no-env-file run "$PacketRepository\scripts\v2-packet.ts" --check; if($LASTEXITCODE){throw 'HEAD-blob packet check failed'}
$restart=@($Cases.Split(',')|ForEach-Object{[int]$_}) -contains 12
$queueWalk=@($Cases.Split(',')|ForEach-Object{[int]$_}) -contains 13
if(($restart -and $Cases.Split(',')[0] -ne '12') -or ($Variant -eq 'live-owner' -and $Cases -ne '12')){throw 'C12 must run first; live-owner must run alone'}
if($queueWalk -and $Cases -cne '13'){throw 'C13 runs alone with a clean service identity environment'}
foreach($dir in $run,$out,"$run\config\opencode","$run\share\opencode","$run\state","$run\cache","$run\tmp","$run\project-a","$run\project-b"){[void][IO.Directory]::CreateDirectory($dir)}
function Json($Path,$Value){[IO.File]::WriteAllText($Path,($Value|ConvertTo-Json -Depth 64).Replace("`r`n","`n")+"`n")}
Json "$run\test-root-owner.json" @{owner='Partner-GPT@inter-coordination:ses_e880c7c9bffewSEjgOUMm1QSfb';purpose='CP-int-004 credential-free T-H1–13';credentials='none; ephemeral loopback service authentication only';retention='remove only after receipts and owned teardown';created=(Get-Date).ToString('o')}
$result=[ordered]@{label=$Label;variant=$Variant;cases=$Cases;code_path=$Code;code_commit=$codeHead;launcher=$launcher;launcher_pin_read=$pin;launcher_sha256=(Get-FileHash -LiteralPath $launcher).Hash;source_head=$sourceHead;packet_repository=$PacketRepository;packet_head=$packetHead;packet_manifest_sha256=(Get-FileHash -LiteralPath (Join-Path $packet 'MANIFEST')).Hash;packet_check=$check;started=(Get-Date).ToString('o');pass=$false}
$result.bun_sha256=(Get-FileHash -LiteralPath $bun -Algorithm SHA256).Hash
if($result.bun_sha256 -cne '15277C59CCD6C6C20F8DC9716C2B59C1776320D606B6A8658F70BE8799519CA4'){throw 'Pinned Bun bytes changed'}
$root=Join-Path $run 'isc-root'; [void][IO.Directory]::CreateDirectory($root)
Json "$run\config\opencode\isc.jsonc" @{root=$root;notice=@{enabled=$true};archive=@{enabled=$restart}}
if($Variant -notin @('none','absent','live-owner')) {
  Copy-Item -LiteralPath $packet -Destination "$run\candidate" -Recurse; $packet="$run\candidate"
  $file=if($Variant -eq 'no-boundary'){"$packet\src\plugin\stored-notice.ts"}else{"$packet\src\v2\plugin.ts"}
  $text=[IO.File]::ReadAllText($file)
  $old,$new=switch($Variant){
    'no-write' {@('await ctx.session.synthetic({','void({')}
    'no-admission' {@('event.notices.push({ text: notice.text, stored_notice: notice.stored_notice });','void({ text: notice.text, stored_notice: notice.stored_notice });')}
    'no-revert' {@('event.type === "session.revert.committed" || ','')}
    'no-cancel' {@(' || event.type === "session.inbox.cancelled"','')}
    'no-boundary' {@('(boundary ? boundary + "\n" : "")','""')}
    'splice' {@('const notice = await currentNotice(event.sessionID);','(event as any).messages?.splice(0, 1); const notice = await currentNotice(event.sessionID);')}
  }
  if(-not $text.Contains($old)){throw "Mutation target absent: $Variant"}
  $changed=$text.Replace($old,$new); [IO.File]::WriteAllText($file,$changed)
  $result.mutation=@{file=[IO.Path]::GetRelativePath($packet,$file);old=$old;new=$new;sha256=(Get-FileHash -LiteralPath $file).Hash}
}
$listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
function Port(){ $listener.Start();$p=([Net.IPEndPoint]$listener.LocalEndpoint).Port;$listener.Stop();return $p }
$port=Port; $fake=Port; if($port -eq $fake){$fake=Port}
$plugins=@(@{package=(Join-Path $PSScriptRoot 'before')})
if($Variant -ne 'absent'){$plugins+=@{package=$packet}}
$plugins+=@{package=(Join-Path $PSScriptRoot 'after')}
Json "$run\config\opencode\opencode.json" @{plugins=$plugins;providers=@{'acf-fake'=@{package='aisdk:@ai-sdk/openai-compatible';settings=@{baseURL="http://127.0.0.1:$fake"};models=@{fake=@{modelID='fake';name='ISC synthetic'}}}};permissions=@(@{action='*';resource='*';effect='allow'});compaction=@{auto=$false;keep=@{tokens=0}};experimental=@{background_compaction=$false}}
Json "$run\config\opencode\service-local.json" @{port=$port}
$processes=[Collections.Generic.List[object]]::new()
function Invocation([string]$Line,[string[]]$Arguments){
  $words=@($Arguments|ForEach-Object{$w=[regex]::Escape($_);if($_ -match '\s'){'"'+$w+'"'}else{'(?:'+$w+'|"'+$w+'")'}})
  return $Line -and $Line -cmatch ('(?:^|\s)'+($words -join '\s+')+'\s*$')
}
function ChildAlive($Witness){$p=Get-CimInstance Win32_Process -Filter "ProcessId=$($Witness.ProcessId)";return $p -and $p.CreationDate -eq $Witness.CreationDate}
$self=Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
if(-not (ChildAlive $self) -or (ChildAlive @{ProcessId=$PID;CreationDate=$self.CreationDate.AddTicks(-1)})){throw 'Child identity check failed its same-PID opposite cases'}
$result.child_identity_calibrated=$true
$fixtureArgs=@('--cwd',$run,"$code\packages\cli\src\index.ts",'serve','--service')
$fixtureLine='bun.exe '+($fixtureArgs -join ' ')
if(-not(Invocation $fixtureLine $fixtureArgs) -or (Invocation ($fixtureLine+' --another-run') $fixtureArgs) -or
  (Invocation ($fixtureLine.Replace($run,$run+'-other')) $fixtureArgs)){throw 'PID command-tail discrimination failed'}
function Launch([string[]]$Arguments,[string]$Name,[hashtable]$Extra=@{}){
  $p=[Diagnostics.ProcessStartInfo]::new($bun);$p.UseShellExecute=$false;$p.WorkingDirectory=$run;$p.Environment.Clear()
  foreach($k in 'SystemRoot','WINDIR','COMSPEC','PATHEXT','SystemDrive','OS'){if([Environment]::GetEnvironmentVariable($k)){$p.Environment[$k]=[Environment]::GetEnvironmentVariable($k)}}
  $envs=@{HOME=$run;USERPROFILE=$run;APPDATA=$run;LOCALAPPDATA=$run;ProgramData=$run;TEMP="$run\tmp";TMP="$run\tmp";TMPDIR="$run\tmp";XDG_CONFIG_HOME="$run\config";XDG_STATE_HOME="$run\state";XDG_DATA_HOME="$run\share";XDG_CACHE_HOME="$run\cache";OPENCODE_DB="$run\share\opencode\opencode-v2.db";OPENCODE_CONFIG_DIR="$run\config\opencode";OPENCODE_DISABLE_MODELS_FETCH='1';OPENCODE_DISABLE_AUTOUPDATE='1';PATH='C:\ai-work\testing\runtime\bun-1.4.2;C:\Program Files\Git\cmd;C:\Program Files\Git\usr\bin;C:\Windows\System32';SHELL='C:\Program Files\Git\bin\bash.exe';HTTP_PROXY='http://127.0.0.1:9';HTTPS_PROXY='http://127.0.0.1:9';ALL_PROXY='http://127.0.0.1:9';NO_PROXY='127.0.0.1,localhost';BUN_OPTIONS='--no-env-file --no-install --conditions=browser';ISC_SESSION='ses_isc_v1_launcher';ISC_HOST_ROOT=$root;ISC_HOST_PACKET=$packet;ISC_HOST_OUT=$out;ISC_HOST_VARIANT=$Variant;ISC_HOST_RESTART=$(if($restart){'1'}else{'0'})}
  if($queueWalk){foreach($k in 'ISC_HOST_PID','ISC_SESSION','OPENCODE_SESSION_ID'){$envs.Remove($k)}} # PTYs inherit the service; native shells alone acquire an acting identity/PID.
  if($Name -eq 'service'){$envs.BUN_OPTIONS+=" --preload=$code\packages\tui\node_modules\@opentui\solid\scripts\preload.js"}
  foreach($k in $Extra.Keys){$envs[$k]=$Extra[$k]};foreach($k in $envs.Keys){$p.Environment[$k]=$envs[$k]};foreach($a in $Arguments){$p.ArgumentList.Add($a)}
  $p.RedirectStandardOutput=$true;$p.RedirectStandardError=$true;$child=[Diagnostics.Process]::Start($p)
  $r=@{process=$child;created=$child.StartTime;stdout=$child.StandardOutput.ReadToEndAsync();stderr=$child.StandardError.ReadToEndAsync();name=$Name;args=$Arguments};$processes.Add($r)
  Json "$out\processes.json" @($processes|ForEach-Object{@{pid=$_.process.Id;created=$_.created.ToString('o');name=$_.name;args=$_.args}});return $r
}
function Until($Label,[scriptblock]$Check){$end=(Get-Date).AddSeconds(60);do{$v=& $Check;if($v){return $v};Start-Sleep -Milliseconds 100}while((Get-Date)-lt $end);throw "Timeout: $Label"}
try {
  $null=Launch @('--no-env-file',"$PSScriptRoot\fake-provider.ts","$fake","$out\provider") 'provider'
  $service=Launch @('--cwd',$run,"$code\packages\cli\src\index.ts",'serve','--service') 'service'
  $registration=Until 'private service registration' {if(Test-Path -LiteralPath "$run\state\opencode\service-local.json"){[IO.File]::ReadAllText("$run\state\opencode\service-local.json")|ConvertFrom-Json}}
  if($registration.pid -ne $service.process.Id){throw 'Private service registration PID mismatch'}
  $result.service=@{pid=$service.process.Id;created=$service.created.ToString('o');url="http://127.0.0.1:$port"}
  $driver=Launch @('--no-env-file',"$PSScriptRoot\walk.ts",$run,$out,$Cases) 'driver' @{ISC_HOST_URL="http://127.0.0.1:$port";ISC_HOST_PROVIDER="http://127.0.0.1:$fake";ISC_HOST_PASSWORD=$registration.password;ISC_HOST_SERVICE_PID=[string]$service.process.Id}
  if(-not $driver.process.WaitForExit(150000)){throw 'Host walk exceeded 150 seconds'}
  $result.driver_exit=$driver.process.ExitCode
  $walk=[IO.File]::ReadAllText("$out\walk.json")|ConvertFrom-Json
  $result.pass=$walk.pass -and $driver.process.ExitCode -eq 0
  $result.end_code_commit=Pin; $result.end_pin_clean=$true
}catch{$result.error=$_.Exception.Message;$result.at=$_.InvocationInfo.PositionMessage}
finally{
  try{
    $children=@()
    if($service -and -not $service.process.HasExited){
      $children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($service.process.Id)" | Where-Object {$_.CreationDate -ge $service.created})
      $result.children_before_shutdown=@($children|ForEach-Object{@{pid=$_.ProcessId;created=$_.CreationDate.ToString('o');name=$_.Name}})
    }
    $stops=@($processes.ToArray());[array]::Reverse($stops)
    foreach($r in $stops){
      $p=Get-CimInstance Win32_Process -Filter "ProcessId=$($r.process.Id)" -ErrorAction SilentlyContinue
      if($p){if((Get-Process -Id $p.ProcessId).StartTime -ne $r.created -or -not (Invocation $p.CommandLine $r.args)){throw "Ownership changed for $($r.process.Id); refusing kill"};$r.process.Kill();$r.process.WaitForExit()}
      [IO.File]::WriteAllText("$out\$($r.name).stdout.txt",$r.stdout.Result);[IO.File]::WriteAllText("$out\$($r.name).stderr.txt",$r.stderr.Result)
    }
    # An exited PTY can retain its console host until the owned service closes. Never kill a child; require its exact incarnation gone afterwards.
    try{$null=Until 'recorded service children after owned shutdown' {if(-not @($children|Where-Object{ChildAlive $_}).Count){$true}}}
    catch{$result.cleanup_error='Unsettled service children after owned shutdown: scratch retained, no child kill';$result.children=@($children|Where-Object{ChildAlive $_}|ForEach-Object ProcessId)}
    $result.children_settled=-not [bool]$result.cleanup_error
    $result.child_kills=0
    if($restart -and (Test-Path -LiteralPath "$out\c12-seeded.json")){
      $facts=[IO.File]::ReadAllText("$out\c12-seeded.json")|ConvertFrom-Json
      $lines=[IO.File]::ReadAllLines("$out\service.stderr.txt")
      $breaks=@($lines|Where-Object{$_.Contains('isc: breaking append lock ')});$stopsLogged=@($lines|Where-Object{$_.Contains('isc: archive pass stopped at ')})
      $perJob=@($facts.fixtures|ForEach-Object{$fixture=$_;$needle="isc: breaking append lock $($fixture.lock); owner pid $($fixture.owner) does not exist";@{lock=$fixture.lock;break_count=@($lines|Where-Object{$_ -ceq $needle}).Count}})
      $failed=@($lines|Where-Object{$_.Contains('isc: initialization archive pass failed:')})
      $disabled=@($lines|Where-Object{$_.Contains('isc: disabled for this invocation:')})
      $expectedStop="isc: archive pass stopped at $($facts.fixtures[0].dir): append lock is held: $($facts.fixtures[0].lock) (owner pid $($facts.owner))"
      $capture=@('project-a','project-b'|ForEach-Object{$needle="ISC_HOST_C12_STDERR $(Join-Path $run $_)";@{directory=$_;hits=@($lines|Where-Object{$_ -ceq $needle}).Count}})
      $capturePass=@($capture|Where-Object{$_.hits -ne 1}).Count -eq 0
      $logsPass=$capturePass -and $disabled.Count -eq 0 -and $failed.Count -eq 0 -and $(if($facts.alive){$breaks.Count -eq 0 -and $stopsLogged.Count -eq 2 -and @($stopsLogged|Where-Object{$_ -cne $expectedStop}).Count -eq 0}else{$breaks.Count -eq 2 -and @($perJob|Where-Object{$_.break_count -ne 1}).Count -eq 0 -and $stopsLogged.Count -eq 0})
      Json "$out\c12-log-check.json" @{pass=$logsPass;alive=$facts.alive;capture_pass=$capturePass;capture_markers=$capture;per_job=$perJob;breaks=$breaks;stops=$stopsLogged;disabled=$disabled;failures=$failed;raw_lines=$lines}
      if(-not $logsPass){$result.pass=$false;$result.error='C12 service stderr does not prove the expected archive/lock behavior'}
      if(-not (Test-Path -LiteralPath "$out\c12-final.json")){$result.pass=$false;if(-not $result.error){$result.error='C12 final facts are absent'}}
    }elseif($restart){$result.pass=$false;if(-not $result.error){$result.error='C12 seeded facts are absent'}}
    if(-not $result.cleanup_error){Remove-Item -LiteralPath $run -Recurse -Force};$result.home_removed=-not(Test-Path -LiteralPath $run)
  }catch{$result.cleanup_error=$_.Exception.Message;$result.home_removed=$false}
  try{$result.end_code_commit=Pin;$result.end_pin_clean=$true;$result.end_launcher_pin_read=LauncherPin}catch{$result.end_pin_clean=$false;$result.error=$_.Exception.Message}
  $result.finished=(Get-Date).ToString('o');Json "$out\result.json" $result
}
$result|ConvertTo-Json -Depth 8
if(-not $result.pass -or $result.error -or $result.cleanup_error){exit 1}
