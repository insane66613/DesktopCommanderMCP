#Requires -Version 7.0
# Execute a pinned release hardener ONLY from an independently protected root.
# This source checkout is never an eligible production ACL operator.
[CmdletBinding()]
param(
    [ValidateSet('Audit','Apply')][string]$Mode='Audit',
    [string]$EvidenceDirectory,
    [switch]$AcknowledgeOwnerApproval,
    [switch]$FixtureOnly,
    [string]$FixtureDirectory,
    [string]$FixtureExpectedSha256
)
$ErrorActionPreference='Stop'
if (-not $IsWindows) { throw 'Owner-protected ACL operator requires Windows' }
$installedRoot='C:\Program Files\SanityCloud\DesktopCommanderAcl'
$actualScript=[IO.Path]::GetFullPath($MyInvocation.MyCommand.Path)
$expectedScript=Join-Path $installedRoot 'Invoke-DesktopCommanderProtectedAclOperator.ps1'
$source=Join-Path $installedRoot 'Protect-DesktopCommanderReleaseAcl.ps1'
$manifestPath=Join-Path $installedRoot 'release-authority.json'
# Fixed authority principals: never promote the dynamic invoking user.
# The protected installer MUST grant owner/system/admin only. Read-only users
# may execute an authorized audit, but never become trusted writers.
$trusted=@('S-1-5-18','S-1-5-32-544')
function Assert-TrustedObject([string]$path,[bool]$mustBeProtected) {
    $item=Get-Item -LiteralPath $path -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw ('Untrusted operator reparse point: '+$path)
    }
    $acl=Get-Acl -LiteralPath $path -ErrorAction Stop
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
        throw ('Untrusted operator object owner can rewrite DACL: '+$path)
    }
    if ($mustBeProtected -and -not $acl.AreAccessRulesProtected) {
        throw ('Unprotected operator ACL: '+$path)
    }
    $bits=[int][Security.AccessControl.FileSystemRights]::Write -bor
        [int][Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
        [int][Security.AccessControl.FileSystemRights]::Delete -bor
        [int][Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [int][Security.AccessControl.FileSystemRights]::TakeOwnership
    foreach($ace in @($acl.Access)) {
        if ($ace.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        try { $sid=$ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }
        catch { throw ('Unknown operator ACL identity: '+$path) }
        if ($sid -notin $trusted -and (([int]$ace.FileSystemRights -band $bits) -ne 0)) {
            throw ('Mutable operator trust anchor: '+$path)
        }
    }
}
if ($FixtureOnly) {
    if ($Mode -ne 'Audit' -or $AcknowledgeOwnerApproval -or
        [string]::IsNullOrWhiteSpace($FixtureDirectory) -or
        $FixtureExpectedSha256 -cnotmatch '^[A-Fa-f0-9]{64}$') {
        throw 'Fixture mode is read-only and requires exact fixture SHA256'
    }
    $fixture=[IO.Path]::GetFullPath($FixtureDirectory)
    if (-not $fixture.StartsWith('X:\CodeArchives\',[StringComparison]::OrdinalIgnoreCase) -or
        -not $fixture.Contains('\acl-')) { throw 'Untrusted fixture root' }
    Assert-TrustedObject $fixture $false
    $f=Join-Path $fixture 'Protect-DesktopCommanderReleaseAcl.ps1'
    Assert-TrustedObject $f $false
    if ((Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash -ine $FixtureExpectedSha256) {
        throw 'Protected operator hardener digest mismatch BEFORE execution'
    }
    Write-Output 'PINNED_FIXTURE_SOURCE_PASS'
    return
}
if ($actualScript -ine $expectedScript) {
    throw 'Production operator must be launched from independently protected Program Files root'
}
# Protect the parent from DELETE_CHILD/rename attacks against the pinned root.
foreach($p in @((Split-Path $installedRoot -Parent),$installedRoot,$actualScript,$source,$manifestPath)) {
    Assert-TrustedObject $p $true
}
$manifest=Get-Content -LiteralPath $manifestPath -Raw |ConvertFrom-Json
if ($manifest.schema -cne 'desktopcommander-acl-authority-v1' -or
    $manifest.hardener_sha256 -cnotmatch '^[a-fA-F0-9]{64}$' -or
    $manifest.source_commit -cnotmatch '^[a-fA-F0-9]{40}$' -or
    $manifest.release_manifest_sha256 -cnotmatch '^[a-fA-F0-9]{64}$' -or
    $manifest.trust_digest -cnotmatch '^[a-fA-F0-9]{64}$' -or
    $manifest.trust_revision -cnotmatch '^RCP-[A-Za-z0-9-]{12,100}$' -or
    [int]$manifest.compiled_files -lt 1 -or
    [string]$manifest.release_root -cnotmatch '^X:[\\/]MCP[\\/]releases[\\/]desktopcommander-[A-Za-z0-9-]{8,120}$' -or
    $manifest.mode -cne 'owner_existing_operator_only') {
    throw 'Protected operator immutable authority manifest malformed'
}
if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ine $manifest.hardener_sha256) {
    throw 'Protected operator hardener digest mismatch BEFORE execution'
}
if ($Mode -eq 'Apply' -and (-not $AcknowledgeOwnerApproval -or
    [string]::IsNullOrWhiteSpace($EvidenceDirectory))) {
    throw 'Apply requires explicit owner approval and fresh evidence destination'
}
# The protected wrapper is the sole approved production entrypoint.
# No other source directory, arbitrary script path, or caller-provided hash.
$parameters=@{
    Mode=$Mode
    AcknowledgeOwnerApproval=[bool]$AcknowledgeOwnerApproval
}
if ($Mode -eq 'Apply') {
    # Hardener independently reloads and pins the owner manifest. Supplying
    # any trust parameter directly would violate its no-caller-pins gate.
    $parameters.EvidenceDirectory=$EvidenceDirectory
} else {
    $parameters.ExpectedCommit=[string]$manifest.source_commit
    $parameters.ExpectedManifestSha256=[string]$manifest.release_manifest_sha256
    $parameters.ExpectedCompiledFiles=[int]$manifest.compiled_files
    $parameters.ExpectedTrustRevision=[string]$manifest.trust_revision
    $parameters.ExpectedTrustDigest=[string]$manifest.trust_digest
    $parameters.ReleaseRoot=[string]$manifest.release_root
}
& $source @parameters
if (-not $?) { throw 'Protected hardener rejected the requested operation' }
