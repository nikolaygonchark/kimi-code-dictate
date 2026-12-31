param(
    [int]$Port = 9333,
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'

if ($Port -lt 1 -or $Port -gt 65535) {
    throw "Port must be between 1 and 65535."
}

$envFlag = 'KIMI_CODE_EXPERIMENTAL_UI_PLUGINS'
$envPort = 'KD_CDP_PORT'

if ($Remove) {
    [Environment]::SetEnvironmentVariable($envFlag, $null, 'User')
    [Environment]::SetEnvironmentVariable($envPort, $null, 'User')
    Write-Output "Removed user environment variables $envFlag and $envPort."
} else {
    [Environment]::SetEnvironmentVariable($envFlag, '1', 'User')
    [Environment]::SetEnvironmentVariable($envPort, [string]$Port, 'User')
    Write-Output "Set user environment variables: $envFlag=1, $envPort=$Port"
}

$ws = New-Object -ComObject WScript.Shell
$dirs = @(
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('CommonDesktopDirectory'),
    [Environment]::GetFolderPath('StartMenu'),
    [Environment]::GetFolderPath('CommonStartMenu'),
    "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

$seen = @{}
$updated = 0
$failed = 0

foreach ($d in $dirs) {
    Get-ChildItem -Path $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
        if ($seen[$_.FullName]) { return }
        $seen[$_.FullName] = $true
        try {
            $sc = $ws.CreateShortcut($_.FullName)
            if ($sc.TargetPath -and ($sc.TargetPath -like '*Kimi Code.exe')) {
                $clean = ($sc.Arguments -replace '--remote-debugging-port(=|\s+)\d+', '') -replace '\s{2,}', ' '
                $clean = $clean.Trim()
                if (-not $Remove) {
                    $clean = ($clean + " --remote-debugging-port=$Port").Trim()
                }
                $sc.Arguments = $clean
                $sc.Save()
                $updated++
                Write-Output ("Shortcut updated: {0} -> args: {1}" -f $_.FullName, $(if ($clean) { $clean } else { '(empty)' }))
            }
        } catch {
            $failed++
            Write-Warning ("Could not update shortcut (may require admin): {0}" -f $_.FullName)
        }
    }
}

if (-not ('KimiDictateNative' -as [type])) {
    Add-Type -Namespace KimiDictateNative -Name Win32 -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
"@
}
$broadcast = [IntPtr]0xffff
$msgSettingChange = 0x001A
$result = [UIntPtr]::Zero
[void][KimiDictateNative.Win32]::SendMessageTimeout($broadcast, $msgSettingChange, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$result)

Write-Output ""
if ($Remove) {
    Write-Output "Cleanup done. Shortcuts processed: $updated, failed: $failed."
    Write-Output "Restart Kimi Code for environment changes to take effect. You can now disable/uninstall the plugin in Settings -> Plugins."
} else {
    Write-Output "Setup complete. Shortcuts updated: $updated, failed: $failed."
    Write-Output "Next steps:"
    Write-Output "  1. Make sure the plugin 'Kimi Dictate' is installed and enabled in Settings -> Plugins."
    Write-Output "  2. Completely quit and restart Kimi Code (from an updated shortcut)."
    Write-Output "To revert these system-level settings, run: .\scripts\setup.ps1 -Remove"
}
