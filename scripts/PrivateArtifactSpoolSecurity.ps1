#Requires -Version 7.0
# Atomic Windows directory creation with a pinned, protected owner-only DACL.
# Existing directories are VERIFY-ONLY: unexpected ACLs fail before staging bytes.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Target)
$ErrorActionPreference='Stop'
if (-not $IsWindows) { throw 'Windows-only artifact spool DACL helper' }
$path=[IO.Path]::GetFullPath($Target)
$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed=@($owner.Value,'S-1-5-18','S-1-5-32-544')|Select-Object -Unique
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$acl.SetOwner($owner)
foreach($sid in $allowed) {
    $identity=[Security.Principal.SecurityIdentifier]::new($sid)
    $r=[Security.AccessControl.FileSystemAccessRule]::new(
        $identity,[Security.AccessControl.FileSystemRights]::FullControl,
        [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
        [Security.AccessControl.PropagationFlags]::None,
        [Security.AccessControl.AccessControlType]::Allow)
    [void]$acl.AddAccessRule($r)
}
$native=@'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class AtomicSpoolDirectory {
    [StructLayout(LayoutKind.Sequential)]
    public struct SecurityAttributes {
        public int Length;
        public IntPtr SecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool InheritHandle;
    }
    [DllImport("kernel32.dll", EntryPoint="CreateDirectoryW", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern bool CreateDirectory(string path, ref SecurityAttributes attributes);
    public static bool Create(string path, byte[] descriptor) {
        var pointer=Marshal.AllocHGlobal(descriptor.Length);
        try {
            Marshal.Copy(descriptor,0,pointer,descriptor.Length);
            var attributes=new SecurityAttributes {Length=Marshal.SizeOf<SecurityAttributes>(),
              SecurityDescriptor=pointer, InheritHandle=false};
            if (CreateDirectory(path, ref attributes)) return true;
            var code=Marshal.GetLastWin32Error();
            if (code==183) return false;
            throw new Win32Exception(code);
        } finally { Marshal.FreeHGlobal(pointer); }
    }
}
'@
Add-Type -TypeDefinition $native -ErrorAction Stop
function Assert-ExactPrivateDacl([string]$target) {
    $item=Get-Item -LiteralPath $target -Force -ErrorAction Stop
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unsafe spool object or reparse point'
    }
    $current=Get-Acl -LiteralPath $target -ErrorAction Stop
    $actualOwner=$current.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($actualOwner -cne $owner.Value -or -not $current.AreAccessRulesProtected) {
        throw 'Spool directory owner or DACL protection mismatch'
    }
    $rules=@($current.Access)
    if ($rules.Count -ne 3) { throw 'Unexpected spool ACE count' }
    $seen=@{}
    foreach($rule in $rules) {
        $sid=$rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        if ($sid -notin $allowed -or $seen.ContainsKey($sid)) { throw 'Unexpected spool SID' }
        $seen[$sid]=$true
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
            $rule.IsInherited -or $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
            $rule.InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' -or
            $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) {
            throw 'Spool ACE rights/flags mismatch'
        }
    }
    if ($seen.Count -ne 3) { throw 'Missing trusted spool SID' }
}
# Never create a private child beneath an untrusted, replaceable parent.
# The live parent is the already owner-protected LocalAppData/SanityCloud.
$parent=[IO.Path]::GetDirectoryName($path)
Assert-ExactPrivateDacl $parent
$created=[AtomicSpoolDirectory]::Create($path,$acl.GetSecurityDescriptorBinaryForm())
try {
    Assert-ExactPrivateDacl $path
    Assert-ExactPrivateDacl $parent
    Write-Output 'PRIVATE_SPOOL_ACL_PASS'
} catch {
    if ($created) {
        # Do not recursively remove an unexpectedly populated directory.
        try { [IO.Directory]::Delete($path,$false) } catch {}
    }
    throw
}
