param([Parameter(Mandatory=$true)][ValidateSet('install','uninstall')][string]$Action)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'NYFlow-ACR122U-' + $identity.User.Value
$exe = Join-Path $PSScriptRoot 'Acr122uBridge.exe'
$ini = Join-Path $PSScriptRoot 'bridge.ini'
$task = Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $name
if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $exe)) {
    throw 'Another folder owns this task. Uninstall from the original folder first.'
}
function Stop-LocalBridge {
    if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
    Get-Process -Name Acr122uBridge -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $exe -and $_.SessionId -eq (Get-Process -Id $PID).SessionId } |
        ForEach-Object { if (!$_.HasExited) { $_.Kill(); $_.WaitForExit(5000) | Out-Null } }
}
if ($Action -eq 'uninstall') {
    Stop-LocalBridge
    if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
    Write-Host 'Stopped. Settings and logs retained.'
    exit 0
}
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (!(Test-Path -LiteralPath $csc)) { throw 'Missing .NET Framework compiler.' }
$temp = Join-Path $PSScriptRoot ('build-' + [guid]::NewGuid().ToString() + '.exe')
try {
    & $csc /nologo /codepage:65001 /target:winexe /platform:anycpu /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll "/out:$temp" (Join-Path $PSScriptRoot 'Acr122uBridge.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Compilation failed.' }
    if (!(Test-Path -LiteralPath $ini)) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'bridge.ini.example') -Destination $ini }
    function Test-Config {
        return (Start-Process -FilePath $temp -ArgumentList '--validate' -Wait -PassThru).ExitCode -eq 0
    }
    if (!(Test-Config)) {
        Write-Host 'Fill in SERVER_URL, WORKSTATION_ID and BRIDGE_TOKEN. Save and close Notepad.'
        Start-Process -FilePath "$env:WINDIR\System32\notepad.exe" -ArgumentList ('"' + $ini + '"') -Wait
        if (!(Test-Config)) { throw 'Incomplete bridge.ini. Save it and run install again.' }
    }
    $run = New-ScheduledTaskAction -Execute $exe -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Stop-LocalBridge
    Move-Item -LiteralPath $temp -Destination $exe -Force
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $run -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $name -TaskPath '\'
    Start-Sleep -Seconds 3
    if ((Get-ScheduledTask -TaskName $name -TaskPath '\').State -ne 'Running') { throw 'Bridge not running. Check Task Scheduler.' }
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
}
