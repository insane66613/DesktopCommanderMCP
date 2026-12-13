#Requires -Version 7.0
# Pure synthetic regression for the two read-only Chrome AppContainer capability SIDs.
# Zero production ACL changes, zero Portal/service interactions.
[CmdletBinding()]
param([string]$EvidenceBase='X:\CodeArchives\2026-12-12\dc-pr96-postrelease-hardening-b01')
$ErrorActionPreference='Stop'
$repo=Split-Path $PSScriptRoot -Parent
$guard=Join-Path $repo 'scripts\Protect-DesktopCommanderReleaseAcl.ps1'
$tag=[Guid]::NewGuid().ToString('N').Substring(0,12)
$fixture=Join-Path $EvidenceBase ('acl-history-capability-'+$tag)
$history=Join-Path $fixture '.claude-server-commander'
$chrome=Join-Path $history 'puppeteer-cache\chrome\win64-154.0.8037.92\chrome-win64'
New-Item -ItemType Directory -Path $chrome -Force -ErrorAction Stop|Out-Null
$log=Join-Path $history 'tool-history.jsonl'
Set-Content -LiteralPath $log -Value '{"fixture":"private"}'
Set-Content -LiteralPath (Join-Path $chrome 'chrome.dll') -Value 'synthetic chrome executable, no real code'
$sids=@(
'S-1-15-3-1024-2302894289-466761758-1166120688-1039016420-2430351297-4240214049-4028510897-3317428798',
'S-1-15-3-1024-3424233489-972189580-2057154623-747635277-1604371224-316187997-3786583170-1043257646'
)
$read=[Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize'
foreach($sid in $sids){
 $a=Get-Acl $chrome
 $rule=[Security.AccessControl.FileSystemAccessRule]::new(
   [Security.Principal.SecurityIdentifier]::new($sid),$read,
   [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
   [Security.AccessControl.PropagationFlags]::None,
   [Security.AccessControl.AccessControlType]::Allow)
 [void]$a.AddAccessRule($rule)
 Set-Acl -LiteralPath $chrome -AclObject $a
}
$evidence=Join-Path $EvidenceBase ('acl-history-capability-evidence-'+$tag)
& $guard -Mode Apply -FixtureRoot $fixture -IncludeFixtureHistory -AcknowledgeOwnerApproval -EvidenceDirectory $evidence|Out-Null
& $guard -Mode Audit -FixtureRoot $fixture -IncludeFixtureHistory|Out-Null
foreach($p in @($fixture,$history)) {if(-not (Get-Acl $p).AreAccessRulesProtected){throw 'Parent root did not receive protected ACL'}}
$trusted=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
foreach($ace in (Get-Acl $log).Access){if($ace.AccessControlType -ne 'Allow'){continue};$sid=$ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value;if($sid -notin $trusted){throw 'Protected tool history remains readable to unrelated SID'}}
foreach($id in $sids) {
 $found=@((Get-Acl $chrome).Access|Where-Object{$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $id -and $_.FileSystemRights -eq $read})
 if($found.Count -ne 1){throw ('Pinned Chrome capability lost or duplicated: '+$id)}
}
# Every rejected mutation must preserve the target's original SDDL (audit is read-only).
function Assert-DeniedAce([string]$target,[string]$sid,[Security.AccessControl.FileSystemRights]$rights,[string]$reason){
  $prior=(Get-Acl $target).Sddl
  $a=Get-Acl $target
  $rule=[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),$rights,[Security.AccessControl.InheritanceFlags]::None,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
  [void]$a.AddAccessRule($rule);Set-Acl -LiteralPath $target -AclObject $a
  $modified=(Get-Acl $target).Sddl
  $rejected=$false;try{& $guard -Mode Audit -FixtureRoot $fixture -IncludeFixtureHistory|Out-Null}catch{if($_.Exception.Message -match $reason){$rejected=$true}else{throw}}
  if(-not $rejected -or (Get-Acl $target).Sddl -ne $modified){throw ('Audit failed to reject or mutated object: '+$target)}
  $back=Get-Acl $target;$back.SetSecurityDescriptorSddlForm($prior);Set-Acl $target $back
  if((Get-Acl $target).Sddl -ne $prior){throw 'Synthetic ACL restore mismatch'}
}
Assert-DeniedAce -target $log -sid $sids[0] -rights $read -reason 'history access'
Assert-DeniedAce -target $chrome -sid $sids[0] -rights ([Security.AccessControl.FileSystemRights]::Modify) -reason 'history access'
$other=Join-Path $history 'puppeteer-cache\other-version'
New-Item -ItemType Directory -Path $other|Out-Null
Assert-DeniedAce -target $other -sid $sids[0] -rights $read -reason 'history access'
# An unrelated principal is not authorized merely because the path is Chrome.
Assert-DeniedAce -target $chrome -sid 'S-1-5-32-545' -rights $read -reason 'history access'
# Prefix matching without a path-component boundary is an authorization bug.
$lookalike=Join-Path $history 'puppeteer-cache\chrome\win64-154.0.8037.92\chrome-win64-untrusted'
New-Item -ItemType Directory -Path $lookalike|Out-Null
Assert-DeniedAce -target $lookalike -sid $sids[0] -rights $read -reason 'history access'
# Existing exact capability remains confined to the approved binary subtree.
& $guard -Mode Audit -FixtureRoot $fixture -IncludeFixtureHistory|Out-Null
[pscustomobject]@{Status='PASS';CacheReadOnlyExceptionScoped=$true;PrivateToolHistoryProtected=$true;
NonChromeReadDenied=$true;ChromeWriteDenied=$true;AuditNonmutating=$true;Fixture=$fixture}|ConvertTo-Json -Compress
