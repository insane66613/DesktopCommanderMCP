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
# A second actual Windows ACL renders the well-known ALL APPLICATION
# PACKAGES SID as NTAccount but cannot reverse-translate its localized name.
$appSid=[Security.Principal.SecurityIdentifier]::new(
 [Security.Principal.WellKnownSidType]::WinBuiltinAnyPackageSid,$null)
if($appSid.Value -cne 'S-1-15-2-1'){throw 'Unexpected built-in application package SID'}
$appCache=Join-Path $root 'archived-app-package-cache.db'
Set-Content $appCache -Value 'synthetic nonsecret Windows cache artifact'
$rawSid=$sid
$sid=$appSid
AddRawSidRule $appCache ([Security.AccessControl.FileSystemRights]'Read, Synchronize')
$sid=$rawSid
$namedAce=@((Get-Acl $appCache).Access|Where-Object{$_.IdentityReference.Value -eq 'APPLICATION PACKAGE AUTHORITY\ALL APPLICATION PACKAGES'})
if($namedAce.Count -ne 1 -or $namedAce[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]'Read, Synchronize'){
 throw 'Known application package ACE fixture is not exact'
}
$unresolvable=$false
try {[void]$namedAce[0].IdentityReference.Translate([Security.Principal.SecurityIdentifier])}
catch {$unresolvable=$true}
if(-not $unresolvable){throw 'Known built-in NTAccount fixture does not reproduce Windows translation failure'}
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
# The recognized well-known package account remains UNTRUSTED even after
# exact SID normalization; broad rights or history reads must still fail.
$sid=$appSid
Assert-FailClosed -target $appCache -rights ([Security.AccessControl.FileSystemRights]::Modify) -needle 'descendant write capability|Unresolvable descendant principal'
Assert-FailClosed -target $log -rights ([Security.AccessControl.FileSystemRights]'Read, Synchronize') -needle 'history access' -PrivateHistory
$sid=$rawSid
# A valid AC read marker cannot launder a SECOND, unrelated raw SID's
# Modify ACE on the SAME object into any form of privileged identity.
Assert-FailClosed -target $appCache -rights ([Security.AccessControl.FileSystemRights]::Modify) -needle 'descendant write capability'
# Reverse ACE insertion order (untrusted Modify first, legitimate AC marker
# second); evaluation must remain bound to the actual raw ACE, not the
# DACL-wide existence of an AC display marker.
$reordered=Join-Path $root 'reordered-ace-cache.db'
Set-Content $reordered -Value 'synthetic nonsecret reordered ACL'
$reorderOriginal=(Get-Acl $reordered).Sddl
$sid=$rawSid
AddRawSidRule $reordered ([Security.AccessControl.FileSystemRights]::Modify)
$sid=$appSid
AddRawSidRule $reordered ([Security.AccessControl.FileSystemRights]'Read, Synchronize')
$reorderedModified=(Get-Acl $reordered).Sddl
$reorderFailure=''
try { & $guard -Mode Audit -FixtureRoot $root|Out-Null }
catch { $reorderFailure=$_.Exception.Message }
if($reorderFailure -notmatch 'descendant write capability' -or
   (Get-Acl $reordered).Sddl -ne $reorderedModified) {
    throw ('Reordered decoy ACE not independently rejected: '+$reorderFailure)
}
$restore=Get-Acl $reordered
$restore.SetSecurityDescriptorSddlForm($reorderOriginal)
Set-Acl $reordered $restore
if((Get-Acl $reordered).Sddl -ne $reorderOriginal){throw 'Reordered ACE restore failed'}
# Both an AC marker and an unrelated raw SID inside private tool history
# are forbidden regardless of their order or whether they are read-only.
$privateOriginal=(Get-Acl $log).Sddl
$sid=$appSid
AddRawSidRule $log ([Security.AccessControl.FileSystemRights]'Read, Synchronize')
$sid=$rawSid
AddRawSidRule $log ([Security.AccessControl.FileSystemRights]'Read, Synchronize')
$privateModified=(Get-Acl $log).Sddl
$privateFailure=''
try { & $guard -Mode Audit -FixtureRoot $root -IncludeFixtureHistory|Out-Null }
catch { $privateFailure=$_.Exception.Message }
if($privateFailure -notmatch 'history access' -or
   (Get-Acl $log).Sddl -ne $privateModified){throw 'Composite private-history DACL not rejected'}
$restore=Get-Acl $log
$restore.SetSecurityDescriptorSddlForm($privateOriginal)
Set-Acl $log $restore
if((Get-Acl $log).Sddl -ne $privateOriginal){throw 'Private composite ACE restore failed'}
& $guard -Mode Audit -FixtureRoot $root -IncludeFixtureHistory|Out-Null
if((Get-Acl $sample).Sddl -ne $original){throw 'Synthetic read-only raw SID rule changed'}
[pscustomobject]@{Status='PASS';ReadOnlyRawSidAccepted=$true;RawSidModifyRejected=$true;
 ReadOnlyWellKnownAppSidAccepted=$true;WellKnownAppSidWriteRejected=$true;
 DecoyMarkerDoesNotBindOtherSid=$true;ReorderedAceInvariant=$true;
 PrivateCompositeSidReadRejected=$true;
 WellKnownAppPrivateHistoryReadRejected=$true;PrivateHistoryReadRejected=$true;
 AuditPreservedSddl=$true;Fixture=$root}|ConvertTo-Json -Compress
