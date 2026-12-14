[CmdletBinding()]
param(
    [string]$Name = "$env:COMPUTERNAME agent",
    [uri]$Broker = 'https://back-channel.app',
    [switch]$StartAtLogon,
    [switch]$Lists,
    [switch]$Vault,
    [switch]$CheckPrerequisitesOnly,
    # Non-interactive (the AppBridge console's sign-in, same-account access S8): read the worker code from STANDARD
    # INPUT, one line, and ask nothing. Never from the command line, an environment variable or a file. A first install
    # takes it as its code; an existing install re-issues its key with it (rekey). No code on stdin is an error.
    [switch]$CodeFromStdin
)
$ErrorActionPreference = 'Stop'
function Assert-WorkerPathWithoutLinks([string]$Path) {
    $taskCheckedAncestor = [IO.Path]::GetFullPath($Path)
    while ($taskCheckedAncestor) {
        if (Test-Path -LiteralPath $taskCheckedAncestor) {
            if ((Get-Item -LiteralPath $taskCheckedAncestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Install/state/bundle paths must not contain links: $taskCheckedAncestor"
            }
        }
        $taskCheckedAncestor = Split-Path -Parent $taskCheckedAncestor
    }
}
if ($env:OS -ne 'Windows_NT') { throw 'This bootstrap is for Windows. Use the worker CLI on other platforms.' }
if ($Broker.Scheme -ne 'https' -or $Broker.UserInfo -or $Broker.Query -or $Broker.Fragment) { throw 'An HTTPS broker URL without credentials is required.' }
$taskNode = (Get-Command node.exe -ErrorAction Stop).Source
$taskVersion = & $taskNode --version
if ($LASTEXITCODE -ne 0 -or $taskVersion -notmatch '^v(?<major>\d+)\.') { throw 'Could not read the installed Node.js version.' }
if ([int]$Matches.major -lt 22) { throw 'Install Node.js 22 or newer, then rerun this bootstrap.' }
$taskSource = Join-Path $PSScriptRoot 'worker'
Assert-WorkerPathWithoutLinks $taskSource
if (!(Test-Path -LiteralPath (Join-Path $taskSource 'bin/cli.mjs'))) { throw 'Extract the complete worker bundle before running this script.' }
$taskManifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'worker-manifest.json') -Raw | ConvertFrom-Json
foreach ($taskEntry in $taskManifest.files) {
    if ($taskEntry.path -notmatch '^[a-zA-Z0-9_./-]+$' -or $taskEntry.path.Contains('..')) { throw 'Invalid bundle manifest path.' }
    $taskFile = Get-Item -LiteralPath (Join-Path $taskSource $taskEntry.path)
    Assert-WorkerPathWithoutLinks $taskFile.FullName
    if ($taskFile.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Bundle links are not allowed.' }
    if ((Get-FileHash -LiteralPath $taskFile.FullName -Algorithm SHA256).Hash -ne $taskEntry.sha256) { throw "Bundle integrity check failed: $($taskEntry.path)" }
}
$taskRoot = Join-Path $env:LOCALAPPDATA 'BackChannel'
$taskState = Join-Path $taskRoot 'worker'
$taskApplications = Join-Path $taskRoot 'worker-app'
$taskInstall = Join-Path $taskApplications ([guid]::NewGuid().ToString('N'))
$taskLauncher = Join-Path $taskRoot 'run-worker.ps1'
# Check the existing state and application descendants as well as their ancestors
# before copying files or exchanging a credential.
foreach ($taskCheckedPath in @($taskRoot, $taskState, (Join-Path $taskState 'config.json'), $taskApplications, $taskInstall, $taskLauncher)) {
    Assert-WorkerPathWithoutLinks $taskCheckedPath
}
if ($CheckPrerequisitesOnly) {
    Write-Host "Prerequisites passed: Node.js $taskVersion; bundle integrity and local paths verified."
    return
}
New-Item -ItemType Directory -Path $taskRoot -Force | Out-Null
$taskSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$taskAcl = New-Object Security.AccessControl.DirectorySecurity
$taskAcl.SetOwner($taskSid)
$taskAcl.SetAccessRuleProtection($true, $false)
foreach ($taskAllowedSid in @($taskSid, [Security.Principal.SecurityIdentifier]'S-1-5-18')) {
    $taskAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($taskAllowedSid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
}
if ($PSVersionTable.PSEdition -eq 'Core') {
    [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($taskRoot), $taskAcl)
} else {
    [IO.Directory]::SetAccessControl($taskRoot, $taskAcl)
}
New-Item -ItemType Directory -Path $taskInstall -Force | Out-Null
foreach ($taskEntry in $taskManifest.files) {
    $taskDestination = Join-Path $taskInstall $taskEntry.path
    New-Item -ItemType Directory -Path (Split-Path -Parent $taskDestination) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $taskSource $taskEntry.path) -Destination $taskDestination
}
$taskCli = Join-Path $taskInstall 'bin/cli.mjs'
# The task's hidden launcher (launcher/run-hidden.js, run by wscript.exe): no console window flashes at logon.
$taskHiddenLauncher = Join-Path $taskInstall 'launcher/run-hidden.js'
if (!(Test-Path -LiteralPath $taskHiddenLauncher)) { throw 'The worker bundle has no hidden launcher (launcher/run-hidden.js). Use a current bundle.' }
# -CodeFromStdin: the code is one line on standard input, read once, before anything else is asked.
$taskStdinCode = $null
if ($CodeFromStdin) {
    $taskLine = [Console]::In.ReadLine()
    if ($null -eq $taskLine -or $taskLine.Trim() -notmatch '^BCX-[A-Z0-9]{4}-[A-Z0-9]{4}$') { throw 'Expected one worker code (BCX-XXXX-XXXX) on standard input.' }
    $taskStdinCode = New-Object Security.SecureString
    foreach ($taskChar in $taskLine.Trim().ToCharArray()) { $taskStdinCode.AppendChar($taskChar) }
    $taskStdinCode.MakeReadOnly()
    $taskLine = $null
}
# Exchange a worker code for a key; the key is only ever in this process's environment for the one CLI call.
function Invoke-WorkerCodeExchange([Security.SecureString]$Code) {
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Code)
    try {
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        $exchange = Invoke-RestMethod -Uri ([uri]::new($Broker, '/api/auth/exchange')) -Method Post -ContentType 'application/json' -Body (@{code=$plain} | ConvertTo-Json -Compress)
        if (!$exchange.api_key) { throw 'The broker did not return an agent credential.' }
        return $exchange.api_key
    } finally {
        $plain = $null
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}
$taskInitializedNow = $false
if (!(Test-Path -LiteralPath (Join-Path $taskState 'config.json'))) {
    $taskInitializedNow = $true
    if ($taskStdinCode) {
        $taskCode = $taskStdinCode
    } else {
        Write-Host 'Create a code with "Connect a worker on a PC" on the Back Channel dashboard (Devices, Agents). Enter it here, not in an agent chat.'
        $taskCode = Read-Host 'Worker code (BCX-...)' -AsSecureString
    }
    try {
        $env:BC_AGENT_TOKEN = Invoke-WorkerCodeExchange $taskCode
        & $taskNode $taskCli --state $taskState init --broker $Broker.AbsoluteUri.TrimEnd('/') --name $Name
        if ($LASTEXITCODE -ne 0) { throw 'Worker initialization failed.' }
    } finally {
        $env:BC_AGENT_TOKEN = $null
    }
}
$taskTask = Get-ScheduledTask -TaskName 'BackChannel-Worker' -ErrorAction SilentlyContinue
# Running the installer again updates an existing install. Its worker may still be running (stopping the task never
# ended it before --parent-pid): stop it with this bundle's CLI, so enroll can take the state lock, and start the task
# again at the end. stop ends only this state's own worker, and refuses anything else (not_this_worker).
$taskWasRunning = $false
if (Test-Path -LiteralPath (Join-Path $taskState 'config.json')) {
    $taskStopOutput = (& $taskNode $taskCli --state $taskState stop | Out-String)
    $taskStopExit = $LASTEXITCODE
    try { $taskStopResult = $taskStopOutput | ConvertFrom-Json } catch { $taskStopResult = $null }
    if ($taskStopExit -ne 0 -or !$taskStopResult -or $taskStopResult.stopped -ne $true) {
        $taskStopReason = if ($taskStopResult -and $taskStopResult.message) { $taskStopResult.message } else { 'unknown error' }
        throw "Could not stop the running worker: $taskStopReason"
    }
    $taskWasRunning = [bool]$taskStopResult.wasRunning
    if ($taskWasRunning) { Write-Host 'Stopped the running worker to update it.' }
}
# Re-running the installer on a worker set up before worker keys (same-account access S3): its key is a full key, which
# could sign in to the dashboard as you. A "Connect a worker" code swaps in a worker key, and the old key revokes itself.
if (!$taskInitializedNow) {
    if ($taskStdinCode) {
        $taskRekeyCode = $taskStdinCode
    } else {
        Write-Host 'To re-issue this worker''s key, create a code with "Re-issue" (or "Connect a worker on a PC") on the Back Channel dashboard and enter it here. Press Enter to keep the current key.'
        $taskRekeyCode = Read-Host 'Worker code (BCX-..., or Enter to keep)' -AsSecureString
    }
    if ($taskRekeyCode.Length -gt 0) {
        try {
            $env:BC_AGENT_TOKEN = Invoke-WorkerCodeExchange $taskRekeyCode
            & $taskNode $taskCli --state $taskState rekey
            if ($LASTEXITCODE -ne 0) { throw 'Re-issuing the key failed. The worker keeps its current key and has not been started.' }
            Write-Host 'Re-issued: this worker now has a worker key and its old key is revoked. Its agent id is new, so a PC that pinned the old id must trust it again (trust --file).'
        } finally {
            $env:BC_AGENT_TOKEN = $null
        }
    }
}
& $taskNode $taskCli --state $taskState enroll
if ($LASTEXITCODE -ne 0) { throw 'Enrollment failed. The worker has not been started.' }
# The manual launcher (run-worker.ps1) stays for starting the worker by hand; the task no longer runs PowerShell.
# Single-quoted local literals: never interpolate peer content into a shell command.
$taskNodeLiteral = "'" + $taskNode.Replace("'", "''") + "'"
$taskCliLiteral = "'" + $taskCli.Replace("'", "''") + "'"
$taskStateLiteral = "'" + $taskState.Replace("'", "''") + "'"
# -Lists and -Vault add those modes to the worker both launchers run (run --lists / --vault). Running the installer
# again keeps the modes the install already has: in the manual launcher, or in the task's own command line.
$taskOldLauncher = if (Test-Path -LiteralPath $taskLauncher) { [string](Get-Content -LiteralPath $taskLauncher -Raw) } else { '' }
$taskOldAction = if ($taskTask) { [string](@($taskTask.Actions | ForEach-Object { $_.Arguments }) -join ' ') } else { '' }
$taskModes = @()
if ($Lists -or $taskOldLauncher.Contains("'--lists'") -or $taskOldAction.Contains(' --lists')) { $taskModes += '--lists' }
if ($Vault -or $taskOldLauncher.Contains("'--vault'") -or $taskOldAction.Contains(' --vault')) { $taskModes += '--vault' }
$taskModeArgs = ($taskModes | ForEach-Object { ", '$_'" }) -join ''
@"
`$ErrorActionPreference = 'Stop'
`$worker = Start-Process -FilePath $taskNodeLiteral -ArgumentList @('"' + $taskCliLiteral + '"', '--state', '"' + $taskStateLiteral + '"', 'run', '--parent-pid', "`$PID"$taskModeArgs) -WindowStyle Hidden -Wait -PassThru
exit `$worker.ExitCode
"@ | Set-Content -LiteralPath $taskLauncher -Encoding UTF8
# The task runs the hidden launcher with wscript.exe (a windowed program: no console flashes, as powershell.exe did).
# It starts the worker with no window and waits; the worker watches it (--parent-pid parent), so stopping the task
# (which ends the launcher) really stops the worker. Paths never contain a double quote, so quoting each is exact.
foreach ($taskArgPath in @($taskHiddenLauncher, $taskNode, $taskCli, $taskState)) {
    if ($taskArgPath.Contains('"')) { throw "Unexpected quote in a path: $taskArgPath" }
}
$taskWscript = Join-Path ([Environment]::SystemDirectory) 'wscript.exe'
$taskAction = New-ScheduledTaskAction -Execute $taskWscript -Argument ('//B //NoLogo //E:JScript "' + $taskHiddenLauncher + '" "' + $taskNode + '" "' + $taskCli + '" "' + $taskState + '"' + (($taskModes | ForEach-Object { ' ' + $_ }) -join ''))
$taskUpdated = $false
$taskUpdateRefused = $false
if ($taskTask) {
    # An existing install picks up the new action; its trigger, settings and enabled state are kept. A task registered
    # from an elevated PowerShell can't be changed from a normal one: Windows refuses, and the old action keeps working.
    try {
        Set-ScheduledTask -TaskName 'BackChannel-Worker' -Action $taskAction -ErrorAction Stop | Out-Null
        $taskUpdated = $true
    } catch {
        $taskUpdateRefused = $true
    }
} elseif ($StartAtLogon) {
    $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $taskSid.Value
    $taskPrincipal = New-ScheduledTaskPrincipal -UserId $taskSid.Value -LogonType Interactive -RunLevel Limited
    $taskSettings = New-ScheduledTaskSettingsSet -Disable -Hidden -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName 'BackChannel-Worker' -Action $taskAction -Trigger $taskTrigger -Principal $taskPrincipal -Settings $taskSettings -Force | Out-Null
}
Write-Host "Installed at $taskInstall"
Write-Host "Local state: $taskState"
if ($taskModes.Count) { Write-Host ('The worker runs with ' + ($taskModes -join ' ') + ' as well as Dispatch.') } else { Write-Host 'The worker runs Dispatch only: add -Vault to answer vault reads, -Lists to work Lists tasks.' }
Write-Host 'Enrollment does not authorize execution. Pin the other agent and add a local project profile before sending a job.'
Write-Host "Worker CLI: & `"$taskNode`" `"$taskCli`" --state `"$taskState`""
Write-Host 'Complete setup with the CLI trust --file peer.json and profile --name NAME --file profile.json commands.'
if ($taskUpdated) {
    Write-Host 'Updated BackChannel-Worker to the new launcher; its schedule and enabled state are unchanged.'
    if ($taskWasRunning -and (Get-ScheduledTask -TaskName 'BackChannel-Worker').State -ne 'Disabled') {
        Start-ScheduledTask -TaskName 'BackChannel-Worker'
        Write-Host 'Started the worker again.'
    } elseif ($taskWasRunning) {
        Write-Host "The worker was running and is stopped now. Start it again with: Start-ScheduledTask -TaskName 'BackChannel-Worker'"
    }
} elseif ($taskUpdateRefused) {
    # The task still runs the same launcher file, which now starts the new worker, so only the new command line is missing.
    Write-Host 'Kept the BackChannel-Worker task''s existing command: Windows refused to change it (it was probably created from an elevated PowerShell).'
    Write-Host 'It runs the updated worker all the same. If PowerShell scripts are blocked on this PC, run this installer once from an elevated PowerShell.'
    if ($taskModes.Count -and -not $taskOldAction.Contains('run-worker.ps1')) { Write-Host ('Its command may not pass ' + ($taskModes -join ' ') + ' yet: run this installer once from an elevated PowerShell to add them.') }
    if ($taskWasRunning -and (Get-ScheduledTask -TaskName 'BackChannel-Worker').State -ne 'Disabled') {
        Start-ScheduledTask -TaskName 'BackChannel-Worker'
        Write-Host 'Started the worker again.'
    }
} elseif ($StartAtLogon) {
    Write-Host 'Registered BackChannel-Worker disabled; it has not started and will not start at logon yet.'
    Write-Host "After trust/profile setup: Enable-ScheduledTask -TaskName 'BackChannel-Worker'"
    Write-Host "Then start it: Start-ScheduledTask -TaskName 'BackChannel-Worker'"
} else {
    if ($taskWasRunning) { Write-Host 'The worker was running and is stopped now.' }
    Write-Host "After trust/profile setup, start the worker with: powershell -NoProfile -ExecutionPolicy Bypass -File `"$taskLauncher`""
}
