@echo off
rem Runs the original Type for Fun! directly on Windows (no emulator).
rem WING32.dll in native\tff is a small replacement for the library modern Windows dropped;
rem 256COLOR is Windows' own compatibility mode giving the game the 256-colour screen it expects.
set __COMPAT_LAYER=256COLOR
start "" /d "%~dp0native\tff" "%~dp0native\tff\TFF32.EXE"
