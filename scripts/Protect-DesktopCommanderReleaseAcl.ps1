# Windows-only, explicitly approved DACL hardening for DeskCommand production.
# Default mode inspects without mutation. Apply requires exact deployed hashes
# and records original SDDL before modifying any ACEs. No Portal restart.
[CmdletBinding()]
param(
    [ValidateSet('Audit','Apply')][string]$Mode = 'Audit',
    [string]$EvidenceDirectory,
    [string]$FixtureRoot,
    [switch]$IncludeFixtureHistory,
    [switch]$InjectFixtureFailureAfterFirstTarget,
    [string]$InstallRoot = 'X:\Code\DesktopCommanderMCP',
    [string]$ReleaseRoot = 'X:\MCP\releases\desktopcommander-pr96-chunked-5a48185f-20261212-b05',
    [string]$PortalRoot = 'X:\Deployments\SanityCloudPortal',
    [string]$ExpectedCommit = '5a48185f84a4f36d1bc844afad4f8ac575ee040d',
    [string]$ExpectedManifestSha256 = 'EAB214EA87685A29B95FD0E924BBF479D970666BF1FE267D8B6E614E4B21B613',
    [int]$ExpectedCompiledFiles = 318,
    [string]$ExpectedTrustRevision = 'RCP-20261212-DC-BINARY-5A48185F-V12D',
    [string]$ExpectedTrustDigest = '01964C61261B70742AB177027473C3975B1D15B1DEDF52066CFA954248C4A43D',
    [switch]$AcknowledgeOwnerApproval
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Windows filesystem DACL hardening requires Windows' }
if (-not $env:SystemRoot -or -not [IO.Path]::IsPathRooted($env:SystemRoot)) { throw 'Windows system root unavailable' }
$icaclsExe = Join-Path $env:SystemRoot 'System32/icacls.exe'
if (-not (Test-Path -LiteralPath $icaclsExe)) { throw 'System icacls.exe missing' }
$gitExe = 'C:\Program Files\Git\cmd\git.exe'
if (-not (Test-Path -LiteralPath $gitExe)) { throw 'Protected Git executable missing' }
if ($Mode -eq 'Apply' -and -not $AcknowledgeOwnerApproval) { throw 'Explicit owner approval flag required' }
if ($Mode -eq 'Apply' -and -not $FixtureRoot) {
    # A direct invocation is never allowed to substitute caller trust pins.
    # Enforce the fixed, independently protected authority manifest AGAIN
    # inside the hardener. The launcher checks before Send, the hardener
    # checks before ANY target or rollback-evidence mutation.
    $secureRoot='C:\Program Files\SanityCloud\DesktopCommanderAcl'
    $self=[IO.Path]::GetFullPath($MyInvocation.MyCommand.Path)
    $expectedSelf=Join-Path $secureRoot 'Protect-DesktopCommanderReleaseAcl.ps1'
    $authorityPath=Join-Path $secureRoot 'release-authority.json'
    if ($self -ine $expectedSelf) {
        throw 'Production ACL Apply requires a separately protected owner trust root'
    }
    $pinKeys=@('ExpectedCommit','ExpectedManifestSha256','ExpectedCompiledFiles',
        'ExpectedTrustRevision','ExpectedTrustDigest','ReleaseRoot','PortalRoot','InstallRoot')
    if (@($PSBoundParameters.Keys|Where-Object{$_ -in $pinKeys}).Count) {
        throw 'Direct caller-supplied production trust pins are forbidden'
    }
    # Do NOT promote the invoking user into authority. A non-admin principal
    # with an explicit write ACE must be rejected, even when it is the caller.
    $trustedSids=@('S-1-5-18','S-1-5-32-544')
    $writeMask=[int][Security.AccessControl.FileSystemRights]::Write -bor
        [int][Security.AccessControl.FileSystemRights]::Delete -bor
        [int][Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
        [int][Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [int][Security.AccessControl.FileSystemRights]::TakeOwnership
    # The protected root is replaceable if its parent grants DELETE_CHILD.
    # Verify the fixed parent as part of the same authority chain.
    foreach($candidate in @((Split-Path $secureRoot -Parent),$secureRoot,$self,$authorityPath)) {
        $item=Get-Item -LiteralPath $candidate -Force -ErrorAction Stop
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw 'Untrusted production authority reparse point'
        }
        $access=Get-Acl -LiteralPath $candidate -ErrorAction Stop
        if ($access.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trustedSids) {
            throw 'Untrusted production authority object owner can rewrite DACL'
        }
        if (-not $access.AreAccessRulesProtected) {
            throw 'Unprotected production authority ACL'
        }
        foreach($ace in @($access.Access)) {
            if ($ace.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
            $sid=$ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
            if ($sid -notin $trustedSids -and
                (([int]$ace.FileSystemRights -band $writeMask) -ne 0)) {
                throw 'Production authority directory or file is mutable by another principal'
            }
        }
    }
    $authority=Get-Content -LiteralPath $authorityPath -Raw |ConvertFrom-Json
    if ($authority.schema -cne 'desktopcommander-acl-authority-v1' -or
        $authority.mode -cne 'owner_existing_operator_only' -or
        [string]$authority.source_commit -cnotmatch '^[A-Fa-f0-9]{40}$' -or
        [string]$authority.release_manifest_sha256 -cnotmatch '^[A-Fa-f0-9]{64}$' -or
        [string]$authority.hardener_sha256 -cnotmatch '^[A-Fa-f0-9]{64}$' -or
        [string]$authority.trust_digest -cnotmatch '^[A-Fa-f0-9]{64}$' -or
        [string]$authority.trust_revision -cnotmatch '^RCP-[A-Za-z0-9-]{12,100}$' -or
        [int]$authority.compiled_files -lt 1 -or
        [string]$authority.release_root -cnotmatch '^X:[\\/]MCP[\\/]releases[\\/]desktopcommander-[A-Za-z0-9-]{8,120}$') {
        throw 'Protected production authority manifest invalid'
    }
    if ((Get-FileHash -LiteralPath $self -Algorithm SHA256).Hash -ine [string]$authority.hardener_sha256) {
        throw 'Protected production hardener SHA256 mismatch before mutation'
    }
    $ExpectedCommit=[string]$authority.source_commit
    $ExpectedManifestSha256=[string]$authority.release_manifest_sha256
    $ExpectedCompiledFiles=[int]$authority.compiled_files
    $ExpectedTrustRevision=[string]$authority.trust_revision
    $ExpectedTrustDigest=[string]$authority.trust_digest
    $ReleaseRoot=[string]$authority.release_root
}
if ($InjectFixtureFailureAfterFirstTarget -and -not $FixtureRoot) { throw 'Fault injection permitted only for a synthetic fixture' }
if ($Mode -eq 'Apply' -and [string]::IsNullOrWhiteSpace($EvidenceDirectory)) { throw 'EvidenceDirectory required for Apply' }
$ownerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowedSids = @($ownerSid.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-11') | Select-Object -Unique
# Retain read-only access for other existing consumers without granting Modify.
# The artifact spool itself is stricter and does not allow Authenticated Users.
if ($FixtureRoot) {
    $fixture = [IO.Path]::GetFullPath($FixtureRoot).TrimEnd('\')
    if (-not $fixture.StartsWith('X:\CodeArchives\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'FixtureRoot must be under X:\CodeArchives'
    }
    if (-not $fixture.Contains('\acl-')) { throw 'Fixture must be an explicit ACL test directory' }
    $targets = @($fixture)
    if ($IncludeFixtureHistory) {
        $history = Join-Path $fixture '.claude-server-commander'
        if (-not (Test-Path -LiteralPath (Join-Path $history 'tool-history.jsonl'))) {
            throw 'Synthetic history fixture missing'
        }
        $targets += $history
    }
} else {
    $install = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
    $release = [IO.Path]::GetFullPath($ReleaseRoot).TrimEnd('\')
    $portal = [IO.Path]::GetFullPath($PortalRoot).TrimEnd('\')
    if ($install -ine 'X:\Code\DesktopCommanderMCP' -or
        -not $release.StartsWith('X:\MCP\releases\desktopcommander-', [StringComparison]::OrdinalIgnoreCase) -or
        $portal -ine 'X:\Deployments\SanityCloudPortal') {
        throw 'Protected release roots do not match the approved canonical deployment'
    }
    if ((& $gitExe -C $install rev-parse HEAD).Trim() -cne $ExpectedCommit) { throw 'Installed source changed' }
    if ((& $gitExe -C $install status --porcelain)) { throw 'Protected production source is dirty' }
    $manifest = Join-Path $release 'manifest.json'
    if ((Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash -ine $ExpectedManifestSha256) {
        throw 'Release manifest hash mismatch'
    }
    # Pin the current deployed verifier/managed-catalog reader against the
    # independently checked Git-source hashes before executing local scripts.
    # Trust must not depend only on the writable file being verified.
    $attestor = Join-Path $portal 'portal-0e49ad0/scripts/Assert-DesktopCommanderReleaseIntegrity.ps1'
    $reader = Join-Path $portal 'portal-0e49ad0/scripts/Get-PortalManagedCatalog.ps1'
    if ((Get-FileHash -LiteralPath $attestor).Hash -ne 'AB171CEFC86C2DD06132B8EBEF5360BEF416DB399CC62FF130FD82FFA4F46452' -or
        (Get-FileHash -LiteralPath $reader).Hash -ne '6DE6A1E907CE22386151A0202BC3728396F7EB8C2358FBA29452DA6EA3987F5C') {
        throw 'Deployed trust verifier or catalog reader differs from pinned Portal source'
    }
    $catalog = & $reader -Kind trust -DeploymentRoot $portal
    if (-not $catalog.Managed -or $catalog.Revision -cne $ExpectedTrustRevision -or $catalog.Digest -ine $ExpectedTrustDigest) {
        throw 'Active managed trust revision or digest changed'
    }
    # Verify the actual compiled source before protecting its ACLs, not just
    # the Git HEAD or the release manifest (both can lag a replaced file).
    $attestation = & $attestor -InstallDir $install -ReleaseRoot 'X:\MCP\releases'
    if (-not $attestation.Verified -or $attestation.Commit -cne $ExpectedCommit -or $attestation.Files -ne $ExpectedCompiledFiles) {
        throw 'Exact deployed compiled file attestation failed before ACL mutation'
    }
    $history = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.claude-server-commander'
    if (-not (Test-Path -LiteralPath (Join-Path $history 'tool-history.jsonl'))) {
        throw 'Expected running DeskCommand tool-history path missing'
    }
    $targets = @(
        $install,
        $release,
        $history,
        (Join-Path $portal 'catalog-history'),
        (Join-Path $portal '.tool-trust-managed'),
        (Join-Path $portal 'portal-0e49ad0/scripts/Assert-DesktopCommanderReleaseIntegrity.ps1'),
        (Join-Path $portal 'portal-0e49ad0/scripts/Get-PortalManagedCatalog.ps1')
    )
}
function Assert-DescendantAcl([string]$root, [bool]$privateHistory) {
    $trusted = @($ownerSid.Value, 'S-1-5-18', 'S-1-5-32-544')
    $writeBits = [int][Security.AccessControl.FileSystemRights]::Write -bor
        [int][Security.AccessControl.FileSystemRights]::Delete -bor
        [int][Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
        [int][Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [int][Security.AccessControl.FileSystemRights]::TakeOwnership
    # The preexisting Puppeteer Chrome BINARY install has two Windows
    # AppContainer capability read grants needed by Chromium's sandbox. They
    # are not grants on tool-history.jsonl or any other profile/cache path.
    # Pin the exact two SIDs and exact Chrome build subtree. A new build,
    # a different capability or any write-capable ACE must fail closed.
    $chromeBinaryRoot = if ($privateHistory) {
        Join-Path $root 'puppeteer-cache\chrome\win64-154.0.8037.92\chrome-win64'
    } else { $null }
    $chromeReadSids = @(
        'S-1-15-3-1024-2302894289-466761758-1166120688-1039016420-2430351297-4240214049-4028510897-3317428798',
        'S-1-15-3-1024-3424233489-972189580-2057154623-747635277-1604371224-316187997-3786583170-1043257646'
    )
    $chromeExactRead = [Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize'
    # Check the root itself and every descendant. Parent-only ACL reports can
    # otherwise miss dangerous explicit child grants or broad writable roots.
    $nodes = @(Get-Item -LiteralPath $root -Force -ErrorAction Stop)
    if ($nodes[0].PSIsContainer) {
        $nodes += @(Get-ChildItem -LiteralPath $root -Recurse -Force -ErrorAction Stop)
    }
    foreach ($node in $nodes) {
        if (($node.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Reparse-point descendant cannot be attested: $($node.FullName)"
        }
        $nodeAcl = Get-Acl -LiteralPath $node.FullName -ErrorAction Stop
        foreach ($ace in $nodeAcl.Access) {
            if ($ace.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
            # An ACL may contain a legitimate raw (currently unresolvable)
            # Windows SID, e.g. an archived AppContainer capability. The
            # numeric SID itself is authoritative and MUST still be checked
            # against the same private-history / write-capability barriers.
            # Only a named NTAccount that cannot be converted to a SID is
            # unidentifiable and must fail closed.
            if ($ace.IdentityReference -is [Security.Principal.SecurityIdentifier]) {
                $sid = $ace.IdentityReference.Value
            } else {
                try { $sid = $ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }
                catch {
                    # Archived Windows cache security descriptors can expose
                    # the *well-known* ALL APPLICATION PACKAGES SID as an
                    # NTAccount whose reverse translation fails on this host.
                    # Accept only its exact built-in account label, exact
                    # Read/Synchronize ACE and its immutable numeric SID in
                    # the SAME captured Windows SDDL; never treat it as
                    # trusted, and never permit a write or private-history read.
                    $name = $ace.IdentityReference.Value
                    $wellKnown = [Security.Principal.SecurityIdentifier]::new(
                        [Security.Principal.WellKnownSidType]::WinBuiltinAnyPackageSid, $null)
                    if ($name -cne 'APPLICATION PACKAGE AUTHORITY\ALL APPLICATION PACKAGES' -or
                        $wellKnown.Value -cne 'S-1-15-2-1' -or
                        $ace.FileSystemRights -ne [Security.AccessControl.FileSystemRights]'Read, Synchronize' -or
                        $nodeAcl.Sddl -cnotmatch '\(A;;FR;;;AC\)') {
                        throw "Unresolvable descendant principal: $($node.FullName)"
                    }
                    $sid = $wellKnown.Value
                }
            }
            if ($privateHistory -and $sid -notin $trusted) {
                # Path-component boundary prevents a lookalike sibling such as
                # chrome-win64-malicious from qualifying for read-only access.
                $canonical = [IO.Path]::GetFullPath($node.FullName).TrimEnd('\')
                $chromeParent = [IO.Path]::GetFullPath($chromeBinaryRoot).TrimEnd('\')
                $underChromeBinary = $canonical.Equals(
                    $chromeParent, [StringComparison]::OrdinalIgnoreCase) -or
                    $canonical.StartsWith(($chromeParent + '\'),
                        [StringComparison]::OrdinalIgnoreCase)
                $safeChromeRead = $underChromeBinary -and
                    $sid -in $chromeReadSids -and
                    $ace.FileSystemRights -eq $chromeExactRead
                if (-not $safeChromeRead) {
                    throw "Untrusted principal retains history access: $($node.FullName)"
                }
            }
            if ($sid -notin $trusted -and (([int]$ace.FileSystemRights -band $writeBits) -ne 0)) {
                throw "Untrusted principal retains descendant write capability: $($node.FullName)"
            }
        }
    }
}
$prior = [ordered]@{}
foreach ($target in $targets) {
    if (-not (Test-Path -LiteralPath $target)) { throw "Missing protected target: $target" }
    $metadata = Get-Item -LiteralPath $target -Force
    if (($metadata.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Unexpected reparse-point ACL target: $target"
    }
    $prior[$target] = (Get-Acl -LiteralPath $target).Sddl
}
if ($Mode -eq 'Audit') {
    $findings = @()
    foreach ($target in $targets) {
        $acl = Get-Acl -LiteralPath $target
        $aces = @($acl.Access | ForEach-Object {
            [pscustomobject]@{ Principal=$_.IdentityReference.Value; Rights=$_.FileSystemRights.ToString(); IsInherited=$_.IsInherited }
        })
        $issue = $null
        try { Assert-DescendantAcl -root $target -privateHistory ([bool]($history -and $target -ieq $history)) }
        catch { $issue = $_.Exception.Message; $findings += ('['+$target+'] '+$issue) }
        [pscustomobject]@{ Path=$target; Owner=$acl.Owner; Protected=$acl.AreAccessRulesProtected;
            Aces=$aces; Compliance=if($issue){'FAIL'}else{'PASS'}; Finding=$issue }
    }
    if ($findings.Count) { throw ('ACL audit HOLD (no changes): '+($findings -join '; ')) }
    return
}
$evidence = [IO.Path]::GetFullPath($EvidenceDirectory)
if (-not $evidence.StartsWith('X:\CodeArchives\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Evidence must be under X:\CodeArchives' }
if (Test-Path -LiteralPath $evidence) { throw 'Evidence path already exists; no overwrite' }
$parent = Split-Path -Parent $evidence
if (-not (Test-Path -LiteralPath $parent)) { throw 'Evidence parent missing' }
[void](New-Item -ItemType Directory -Path $evidence)
# Original access descriptors are security-sensitive rollback evidence. Never
# place them in a directory inherited writable by Authenticated Users.
& $icaclsExe $evidence /inheritance:r | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Cannot protect ACL rollback evidence' }
& $icaclsExe $evidence /grant:r ('*' + $ownerSid.Value + ':(OI)(CI)(F)') '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Cannot grant owner access to ACL evidence' }
$securedEvidence = (Get-Acl -LiteralPath $evidence)
if (-not $securedEvidence.AreAccessRulesProtected -or @($securedEvidence.Access).Count -ne 3) { throw 'Evidence ACL readback failed' }
$receipt = Join-Path $evidence 'previous-sddl.json'
@{ source = $ExpectedCommit; targets = $prior; utc = [DateTimeOffset]::UtcNow.ToString('o') } |
    ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $receipt -Encoding utf8 -NoNewline
$changed = @()
try {
    foreach ($target in $targets) {
        $existing = Get-Acl -LiteralPath $target
        $existing.SetAccessRuleProtection($true, $false)
        foreach ($oldRule in @($existing.Access)) { [void]$existing.RemoveAccessRuleSpecific($oldRule) }
        $isDir = (Get-Item -LiteralPath $target).PSIsContainer
        $flags = if ($isDir) { [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
        $targetAllowedSids = if ($history -and $target -ieq $history) {
            @($allowedSids | Where-Object { $_ -ne 'S-1-5-11' })
        } else { $allowedSids }
        foreach ($sid in $targetAllowedSids) {
            $identity = [Security.Principal.SecurityIdentifier]::new($sid)
            $rights = if ($sid -eq 'S-1-5-11') {
                [Security.AccessControl.FileSystemRights]::ReadAndExecute
            } else { [Security.AccessControl.FileSystemRights]::FullControl }
            $rule = [Security.AccessControl.FileSystemAccessRule]::new(
                $identity, $rights,
                $flags, [Security.AccessControl.PropagationFlags]::None,
                [Security.AccessControl.AccessControlType]::Allow)
            $existing.AddAccessRule($rule)
        }
        Set-Acl -LiteralPath $target -AclObject $existing
        $changed += $target
        if ($InjectFixtureFailureAfterFirstTarget -and $changed.Count -eq 1) { throw 'Injected synthetic ACL failure' }
        $readback = Get-Acl -LiteralPath $target
        if (-not $readback.AreAccessRulesProtected) { throw "Inherited ACEs persisted: $target" }
        $identities = @($readback.Access | ForEach-Object {
            $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        } | Select-Object -Unique)
        if ($identities.Count -ne @($targetAllowedSids).Count) { throw "Unexpected principal count: $target" }
        foreach ($identity in $identities) {
            if ($identity -notin $targetAllowedSids) { throw "Unexpected principal $identity on $target" }
        }
        foreach ($rule in $readback.Access) {
            if ($rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-11') {
                $unsafe = [int]$rule.FileSystemRights -band [int]([Security.AccessControl.FileSystemRights]::Modify)
                if ($unsafe -eq [int]([Security.AccessControl.FileSystemRights]::Modify)) {
                    throw "Authenticated Users retain Modify on $target"
                }
            }
        }
    }
    if (-not $FixtureRoot) {
        # Parent-directory DACL success is insufficient if existing descendants
        # retain separately explicit broad Modify rights. Probe actual code,
        # dependency, manifest and trust-history children after propagation.
        $probes = @(
            (Join-Path $install 'dist/index.js'),
            (Join-Path $install 'node_modules/cross-spawn/package.json'),
            (Join-Path $history 'tool-history.jsonl'),
            (Join-Path $release 'dist-stage/index.js'),
            (Join-Path $release 'manifest.json'),
            (Join-Path $portal 'catalog-history/trust-RCP-20261212-DC-BINARY-5A48185F-V12D.json')
        )
        foreach ($probe in $probes) {
            if (-not (Test-Path -LiteralPath $probe)) { throw "Missing descendant ACL proof: $probe" }
            foreach ($ace in (Get-Acl -LiteralPath $probe).Access) {
                if ($ace.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
                $who = $ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
                if ($probe -ieq (Join-Path $history 'tool-history.jsonl')) {
                    if ($who -notin @($ownerSid.Value, 'S-1-5-18', 'S-1-5-32-544')) {
                        throw "Untrusted principal can read tool history: $probe"
                    }
                    continue
                }
                if ($who -ne 'S-1-5-11') { continue }
                $unsafe = [int]$ace.FileSystemRights -band [int][Security.AccessControl.FileSystemRights]::Modify
                if ($unsafe -eq [int][Security.AccessControl.FileSystemRights]::Modify) {
                    throw "Authenticated Users retain descendant Modify permission: $probe"
                }
            }
        }
        $attestationAfter = & (Join-Path $portal 'portal-0e49ad0/scripts/Assert-DesktopCommanderReleaseIntegrity.ps1') -InstallDir $install -ReleaseRoot 'X:\MCP\releases'
        if (-not $attestationAfter.Verified -or $attestationAfter.Commit -cne $ExpectedCommit -or $attestationAfter.Files -ne $ExpectedCompiledFiles) {
            throw 'Compiled files failed verification after ACL hardening'
        }
    }
    # Exact root ACLs do not erase separately explicit descendant ACEs.
    # Fail and restore on any retained non-owner write, not just the six probes.
    foreach ($target in $targets) {
        Assert-DescendantAcl -root $target -privateHistory ([bool]($history -and $target -ieq $history))
    }
} catch {
    $originalError = $_
    foreach ($target in $changed) {
        try { $restore = Get-Acl -LiteralPath $target; $restore.SetSecurityDescriptorSddlForm($prior[$target]); Set-Acl -LiteralPath $target -AclObject $restore }
        catch { Write-Warning "ACL rollback unsuccessful for $target" }
    }
    throw $originalError
}
$after = [ordered]@{}
foreach ($target in $targets) { $after[$target] = (Get-Acl -LiteralPath $target).Sddl }
$result = [ordered]@{ Source=$ExpectedCommit; Targets=$targets; RestorableOriginalSddlSha256=(Get-FileHash -LiteralPath $receipt).Hash; SecureAclReadback=$true; Before=$prior; After=$after; Utc=[DateTimeOffset]::UtcNow.ToString('o') }
$result | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $evidence 'acl-harden-result.json') -Encoding utf8 -NoNewline
$result | Select-Object Source,Targets,RestorableOriginalSddlSha256,SecureAclReadback,Utc
