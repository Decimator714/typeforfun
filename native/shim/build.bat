@echo off
call "C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvarsall.bat" x86 >nul
cd /d "%~dp0"
cl /nologo /LD /O1 /GS- wing32.c /Fe:WING32.dll /link /DEF:wing32.def /NODEFAULTLIB /ENTRY:DllMain kernel32.lib gdi32.lib user32.lib
