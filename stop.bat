@echo off
setlocal
echo Stopping Sindri...
rem Stops only what runs from THIS folder: the dev Electron (its exe is under
rem node_modules here) and an unpacked build (dist\win-unpacked\Sindri.exe).
rem The folder is this script's own (%%~dp0, with its trailing backslash, so a
rem sibling such as Sindri2 is not matched) and reaches PowerShell as an
rem environment variable, so a space, quote or bracket in the path cannot
rem change the filter. An installed Sindri is left alone and named: quit that
rem one from its tray icon. Killing the Electron main process closes the Job
rem Object handle, which takes every llama-server child with it.
set "SINDRI_DIR=%~dp0"
powershell -NoProfile -Command "$d = $env:SINDRI_DIR; $all = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'electron.exe' -or $_.Name -eq 'Sindri.exe' }); $mine = @($all | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.IndexOf($d, [StringComparison]::OrdinalIgnoreCase) -ge 0) }); foreach ($p in $mine) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }; Write-Host ('  stopped ' + $mine.Count + ' process(es) running from ' + $d); $ids = @($mine | ForEach-Object { $_.ProcessId }); $other = @($all | Where-Object { $_.Name -eq 'Sindri.exe' -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ExecutablePath } | Sort-Object -Unique); if ($other.Count) { Write-Host ('  left running, not from this folder: ' + ($other -join ', ') + ' (quit it from its tray icon)') }"
echo Done.
endlocal
