#Requires -Version 7.0
# Synthetic raw/unmapped numeric SID read and write ACE regressions only.
[CmdletBinding()]param([string]$EvidenceBase='X:\CodeArchives\2026-12-12\dc-pr96-postrelease-hardening-b01')
$ErrorActionPreference='Stop'
$guard=Join-Path (Split-Path $PSScriptRoot -Parent) 'scripts\Protect-DesktopCommanderReleaseAcl.ps1'
$tag=[Guid]::NewGuid().ToString('N').Substring(0,12)
$root=Join-Path $EvidenceBase ('acl-rawsid-'+$tag)
$evidence=Join-Path $EvidenceBase ('acl-rawsid-evidence-'+$tag)
[void](New-Item -Path $root -ItemType Directory -ErrorAction Stop)
$sample=Join-Path $root 'archived-windows-cache.db'
Set-Content $sample -Value 'synthetic nonsecret archived artifact'
$h=Join-Path $root '.claude-server-commander'
[void](New-Item -ItemType Directory -Path $h -ErrorAction Stop)
$log=Join-Path $h 'tool-history.jsonl'
Set-Content $log -Value '{"fixture":"nonsecret"}'
$sid=[Security.Principal.SecurityIdentifier]::new(
 'S-1-15-3-1024-1502825166-1963708345-2616377461-2562897074-4192028372-3968301570-1997628692-1435953622'
)
function AddRawSidRule([string]$file,[Security.AccessControl.FileSystemRights]$rights){
 $a=Get-Acl $file
 $r=[Security.AccessControl.FileSystemAccessRule]::new($sid,$rights,[Security.AccessControl.InheritanceFlags]::None,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
 [void]$a.AddAccessRule($r)
 Set-Acl $file $a
}
AddRawSidRule $sample ([Security.AccessControl.FileSystemRights]'Read, Synchronize')
# Confirm the test actually exercises an unresolved SecurityIdentifier object,
# not a resolvable known NT account or a mocked access rule.
$numeric=@((Get-Acl $sample).Access|Where-Object {
 $_.IdentityReference -is [Security.Principal.SecurityIdentifier] -and $_.IdentityReference.Value -eq $sid.Value
})
if($numeric.Count -ne 1){throw 'Fixture does not contain the actual Windows raw SID'}
& $guard -Mode Apply -FixtureRoot $root -IncludeFixtureHistory -AcknowledgeOwnerApproval -EvidenceDirectory $evidence|Out-Null
if(-not $?){throw 'Read-only raw SID rejected by positive protected release fixture'}
& $guard -Mode Audit -FixtureRoot $root -IncludeFixtureHistory|Out-Null
$original=(Get-Acl $sample).Sddl
function Assert-FailClosed([string]$target,[Security.AccessControl.FileSystemRights]$rights,[string]$needle,[switch]$PrivateHistory){
 $before=(Get-Acl $target).Sddl
 AddRawSidRule $target $rights
 $modified=(Get-Acl $target).Sddl
 $thrown=''
 try {
   if($PrivateHistory){& $guard -Mode Audit -FixtureRoot $root -IncludeFixtureHistory|Out-Null}
   else{& $guard -Mode Audit -FixtureRoot $root|Out-Null}
 }catch{$thrown=$_.Exception.Message}
 if($thrown -notmatch $needle){throw ('Expected ACL fail-closed error missing: '+$thrown)}
 if((Get-Acl $target).Sddl -ne $modified){throw 'Audit wrote to the target on rejection'}
 $restore=Get-Acl $target
 $restore.SetSecurityDescriptorSddlForm($before)
 Set-Acl $target $restore
 if((Get-Acl $target).Sddl -ne $before){throw 'Raw SID negative fixture restore failed'}
}
Assert-FailClosed -target $sample -rights ([Security.AccessControl.FileSystemRights]::Modify) -needle 'descendant write capability'
# A raw numeric SID must never bypass strict private tool-history protection.
Assert-FailClosed -target $log -rights ([Security.AccessControl.FileSystemRights]'Read, Synchronize') -needle 'history access' -PrivateHistory
& $guard -Mode Audit -FixtureRoot $root|Out-Null
if((Get-Acl $sample).Sddl -ne $original){throw 'Synthetic read-only raw SID rule changed'}
[pscustomobject]@{Status='PASS';ReadOnlyRawSidAccepted=$true;RawSidModifyRejected=$true;
 PrivateHistoryReadRejected=$true;AuditPreservedSddl=$true;Fixture=$root}|ConvertTo-Json -Compress
