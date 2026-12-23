@echo off
rem Type for Fun! in the browser (translated program, no emulator). Private use only.
rem This PC:        http://localhost:8766/
rem Home network:   https://<this PC address>:8767/  (shown in the server window; accept the certificate warning once)
start "Type for Fun server" /min python "%~dp0port\serve.py" --lan
timeout /t 3 /nobreak >nul
start "" http://localhost:8766/
