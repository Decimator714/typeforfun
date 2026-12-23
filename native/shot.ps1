# Starts (or attaches to) the natively running game, optionally sends keys, and saves a screenshot of its window.
param([string]$Out, [int]$Wait = 12, [string]$Keys = "", [switch]$Attach, [string]$Compat = "")
$dir = "C:\Users\LP\typeforfun-web\native\tff"
if ($Attach) { $p = Get-Process TFF32 -ErrorAction SilentlyContinue | Select-Object -First 1 }
else { if ($Compat) { $env:__COMPAT_LAYER = $Compat }; $p = Start-Process "$dir\TFF32.EXE" -WorkingDirectory $dir -PassThru }
if (-not $p) { "NOT RUNNING"; exit }
Start-Sleep $Wait; $p.Refresh(); if ($p.HasExited) { "EXITED code=$($p.ExitCode)"; exit }
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices;
public class Sh { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); public struct RECT { public int L,T,R,B; } }
'@
[Sh]::SetProcessDPIAware() | Out-Null
[Sh]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; Start-Sleep -Milliseconds 700
if ($Keys) { [Windows.Forms.SendKeys]::SendWait($Keys); Start-Sleep 4 }
$h = [Sh]::GetForegroundWindow(); $r = New-Object Sh+RECT; [Sh]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.R - $r.L; $hh = $r.B - $r.T
$p.Refresh(); "pid=$($p.Id) title=[$($p.MainWindowTitle)] ${w}x${hh}"
if ($w -gt 0) { $b = New-Object Drawing.Bitmap $w, $hh; $g = [Drawing.Graphics]::FromImage($b); $g.CopyFromScreen($r.L, $r.T, 0, 0, $b.Size); $b.Save($Out) }
