#Requires -Version 7.0
[CmdletBinding()]
param([string]$EvidenceBase='X:\CodeArchives\2026-12-12\dc-pr96-postrelease-hardening-b01')
$ErrorActionPreference='Stop'
$repo=Split-Path $PSScriptRoot -Parent
$launcher=Join-Path $repo 'scripts/Invoke-DesktopCommanderProtectedAclOperator.ps1'
$source=Join-Path $repo 'scripts/Protect-DesktopCommanderReleaseAcl.ps1'
$tag=[guid]::NewGuid().ToString('N').Substring(0,12)
$fixture=Join-Path $EvidenceBase ('acl-operator-'+$tag)
if(Test-Path $fixture){throw 'Refusing fixture replay'}
New-Item -ItemType Directory $fixture|Out-Null
# Test the real protected-root contract, never weaken the fixture check.
$icacls=Join-Path $env:SystemRoot 'System32/icacls.exe'
$operatorSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& $icacls $fixture /inheritance:r |Out-Null
if($LASTEXITCODE -ne 0){throw 'Fixture root DACL protection failed'}
& $icacls $fixture /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' |Out-Null
if($LASTEXITCODE -ne 0){throw 'Fixture root trusted DACL failed'}
& $icacls $fixture /setowner '*S-1-5-32-544' |Out-Null
if($LASTEXITCODE -ne 0){throw 'Fixture root owner must be Administrators'}
$copy=Join-Path $fixture 'Protect-DesktopCommanderReleaseAcl.ps1'
Copy-Item -LiteralPath $source -Destination $copy
& $icacls $copy /inheritance:r |Out-Null
& $icacls $copy /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' |Out-Null
if($LASTEXITCODE -ne 0){throw 'Fixture hardener DACL failed'}
& $icacls $copy /setowner '*S-1-5-32-544'|Out-Null
if($LASTEXITCODE -ne 0){throw 'Fixture hardener owner must be Administrators'}
$pin=(Get-FileHash $copy -Algorithm SHA256).Hash
$good=& $launcher -FixtureOnly -Mode Audit -FixtureDirectory $fixture -FixtureExpectedSha256 $pin
if($good -ne 'PINNED_FIXTURE_SOURCE_PASS'){throw 'Pinned protected operator positive fixture failed'}
# The calling user is NOT automatically a trusted authority writer.
# Even when the root is owned by Administrators, a separate explicit
# current-user Write ACE must cause rejection, before hardener execution.
$rootBeforeCaller=(Get-Acl $fixture).Sddl
$aclCaller=Get-Acl $fixture
$callerIdentity=[Security.Principal.SecurityIdentifier]::new($operatorSid)
$callerWrite=[Security.AccessControl.FileSystemAccessRule]::new(
    $callerIdentity,[Security.AccessControl.FileSystemRights]::Write,
    [Security.AccessControl.InheritanceFlags]::None,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow)
[void]$aclCaller.AddAccessRule($callerWrite)
Set-Acl -LiteralPath $fixture -AclObject $aclCaller
$callerReason=''
try { & $launcher -FixtureOnly -Mode Audit -FixtureDirectory $fixture -FixtureExpectedSha256 $pin|Out-Null }
catch{$callerReason=$_.Exception.Message}
$restoreCaller=Get-Acl $fixture
$restoreCaller.SetSecurityDescriptorSddlForm($rootBeforeCaller)
Set-Acl -LiteralPath $fixture -AclObject $restoreCaller
if($callerReason -notmatch 'Mutable operator trust anchor') {
    throw ('The invoking SID was accidentally trusted: '+$callerReason)
}
# A directory's DELETE_CHILD permission can replace protected children even
# when the child itself has no direct untrusted Write/Modify ACE.
$originalRootSddl=(Get-Acl $fixture).Sddl
$rootAcl=Get-Acl $fixture
$usersSid=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
$deleteChild=[Security.AccessControl.FileSystemAccessRule]::new(
    $usersSid,[Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles,
    [Security.AccessControl.InheritanceFlags]::None,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow)
[void]$rootAcl.AddAccessRule($deleteChild)
Set-Acl -LiteralPath $fixture -AclObject $rootAcl
$untrustedReason=''
try { & $launcher -FixtureOnly -Mode Audit -FixtureDirectory $fixture -FixtureExpectedSha256 $pin|Out-Null }
catch { $untrustedReason=$_.Exception.Message }
$restore=Get-Acl $fixture
$restore.SetSecurityDescriptorSddlForm($originalRootSddl)
Set-Acl -LiteralPath $fixture -AclObject $restore
if($untrustedReason -notmatch 'Mutable operator trust anchor') {
    throw ('Untrusted DELETE_CHILD root ACE not rejected: '+$untrustedReason)
}
Add-Content -LiteralPath $copy -Value '# synthetic tamper'
$before=(Get-FileHash $copy -Algorithm SHA256).Hash
$reason=''
try { & $launcher -FixtureOnly -Mode Audit -FixtureDirectory $fixture -FixtureExpectedSha256 $pin|Out-Null }
catch{$reason=$_.Exception.Message}
if($reason -notmatch 'digest mismatch' -or (Get-FileHash $copy -Algorithm SHA256).Hash -ne $before) {
    throw ('Tampered operator was executed or not rejected: '+$reason)
}
$liveDenied=''
try { & $launcher -Mode Apply -AcknowledgeOwnerApproval -EvidenceDirectory (Join-Path $EvidenceBase ('acl-nonlive-'+$tag))|Out-Null }
catch{$liveDenied=$_.Exception.Message}
if($liveDenied -notmatch 'independently protected Program Files root') {
    throw ('Unprotected checkout permitted production Apply: '+$liveDenied)
}
[pscustomobject]@{Status='PASS';ExactHashGuard=$true;TamperRejected=$true;
 ProductionCheckoutApplyDenied=$true;FixtureTag=$tag}|ConvertTo-Json -Compress
