#Requires -Version 7.0
[CmdletBinding()]
param([string]$EvidenceBase = 'X:\CodeArchives\2026-12-12\dc-pr96-postrelease-hardening-b01')
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or -not (Test-Path $EvidenceBase -PathType Container)) { throw 'Authorized Windows evidence root required' }
$guard = Join-Path (Split-Path $PSScriptRoot -Parent) 'scripts/Protect-DesktopCommanderReleaseAcl.ps1'
$icacls = Join-Path $env:SystemRoot 'System32/icacls.exe'
$tag = [guid]::NewGuid().ToString('N').Substring(0,12)
$positive = Join-Path $EvidenceBase ('acl-positive-' + $tag)
$negative = Join-Path $EvidenceBase ('acl-negative-' + $tag)
$posHistory = Join-Path $positive '.claude-server-commander'
New-Item -ItemType Directory -Path $posHistory | Out-Null
Set-Content -LiteralPath (Join-Path $posHistory 'tool-history.jsonl') -Value '{"fixture":"nonsecret"}'
& $guard -Mode Apply -FixtureRoot $positive -IncludeFixtureHistory -AcknowledgeOwnerApproval `
    -EvidenceDirectory (Join-Path $EvidenceBase ('acl-positive-evidence-' + $tag)) | Out-Null
if (-not (Get-Acl $positive).AreAccessRulesProtected -or -not (Get-Acl $posHistory).AreAccessRulesProtected) {
    throw 'Positive fixture did not protect both roots'
}
# An otherwise approved root can still contain an explicitly writable child.
# Audit must reject it WITHOUT changing either object's security descriptor.
$auditChild = Join-Path $positive 'audit-explicit-write.js'
Set-Content -LiteralPath $auditChild -Value 'nonsecret audit fixture'
& $icacls $auditChild /grant '*S-1-5-11:(M)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Audit fixture setup failed' }
$rootBefore = (Get-Acl $positive).Sddl
$childBefore = (Get-Acl $auditChild).Sddl
$auditError = ''
try { & $guard -Mode Audit -FixtureRoot $positive -IncludeFixtureHistory | Out-Null }
catch { $auditError = $_.Exception.Message }
if ($auditError -notmatch 'audit-explicit-write.js' -or
    (Get-Acl $positive).Sddl -ne $rootBefore -or (Get-Acl $auditChild).Sddl -ne $childBefore) {
    throw ('Read-only descendant ACL audit failed: '+$auditError)
}
Remove-Item -LiteralPath $auditChild -Force
New-Item -ItemType Directory -Path $negative | Out-Null
$payload = Join-Path $negative 'child-explicit-modify.js'
Set-Content -LiteralPath $payload -Value 'nonsecret test fixture'
& $icacls $payload /grant '*S-1-5-11:(M)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Adversarial fixture ACE setup failed' }
$errorMessage = ''
try {
    & $guard -Mode Apply -FixtureRoot $negative -AcknowledgeOwnerApproval `
        -EvidenceDirectory (Join-Path $EvidenceBase ('acl-negative-evidence-' + $tag)) | Out-Null
} catch { $errorMessage = $_.Exception.Message }
if ($errorMessage -notmatch 'descendant write capability') {
    throw ('Untrusted child Modify was not rejected: ' + $errorMessage)
}
if ((Get-Acl $negative).AreAccessRulesProtected) {
    throw 'Negative fixture did not restore original inherited parent ACL'
}
$stillBad = @((Get-Acl $payload).Access | Where-Object {
    $_.IdentityReference.Value -match 'Authenticated Users' -and $_.FileSystemRights -match 'Modify'
})
if (-not $stillBad.Count) { throw 'Adversarial child ACE was not retained for rollback evidence' }
[pscustomobject]@{Status='PASS';PositiveProtected=$true;NegativeRejected=$true;
    OriginalParentRestored=$true;EvidenceToken=$tag} | ConvertTo-Json -Compress
