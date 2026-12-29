# Keep the Windows system awake while DSH tasks run.
# Protocol on stdin/stdout: hold, release, exit -> ready, held, released.
# ES_SYSTEM_REQUIRED prevents idle sleep/hibernate; ES_DISPLAY_REQUIRED is
# deliberately not set so the display can still turn off on its own timer.
$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Runtime.InteropServices;

public static class DshKeepAwakeNative
{
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SetThreadExecutionState(uint esFlags);

    public static uint Hold()
    {
        return SetThreadExecutionState(0x80000001u);
    }

    public static uint Release()
    {
        return SetThreadExecutionState(0x80000000u);
    }
}
'@

try
{
    Add-Type -TypeDefinition $source
}
catch
{
    [Console]::Out.WriteLine('error ' + $_.Exception.Message)
    [Console]::Out.Flush()
    exit 1
}

try
{
    [Console]::Out.WriteLine('ready')
    [Console]::Out.Flush()
    while ($true)
    {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        $command = $line.Trim().ToLowerInvariant()
        if ($command -eq 'exit') { break }
        if ($command -eq 'hold')
        {
            [void][DshKeepAwakeNative]::Hold()
            [Console]::Out.WriteLine('held')
            [Console]::Out.Flush()
            continue
        }
        if ($command -eq 'release')
        {
            [void][DshKeepAwakeNative]::Release()
            [Console]::Out.WriteLine('released')
            [Console]::Out.Flush()
            continue
        }
        if ($command -ne '')
        {
            [Console]::Out.WriteLine('error unknown command')
            [Console]::Out.Flush()
        }
    }
}
finally
{
    [void][DshKeepAwakeNative]::Release()
}
