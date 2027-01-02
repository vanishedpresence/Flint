@echo off
setlocal enabledelayedexpansion
title Flint Desktop App Builder
cd /d "%~dp0"

set "LOGFILE=%~dp0build.log"
> "%LOGFILE%" echo Flint Build Log - %DATE% %TIME%

echo ============================================================
echo   Flint - Windows Desktop App Builder (Tauri v2)
echo ============================================================
echo.

where node >nul 2>nul
if !errorlevel! neq 0 (
  echo [!] Node.js not found. Attempting install via winget...
  winget install OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
  if !errorlevel! neq 0 (
    echo [ERROR] Please install Node.js LTS from https://nodejs.org/ and re-run this script.
    pause
    exit /b 1
  )
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
)

where cargo >nul 2>nul
if !errorlevel! neq 0 (
  if exist "%USERPROFILE%\.cargo\bin\cargo.exe" (
    set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
  ) else (
    echo [!] Rust toolchain not found. Attempting install via winget...
    winget install Rustlang.Rustup --silent --accept-package-agreements --accept-source-agreements
    if !errorlevel! neq 0 (
      echo [ERROR] Please install Rust from https://rustup.rs/ and re-run this script.
      pause
      exit /b 1
    )
    set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
  )
)

where rustup >nul 2>nul
if !errorlevel! equ 0 (
  rustup show active-toolchain >nul 2>nul
  if !errorlevel! neq 0 (
    echo [!] Configuring default Rust MSVC toolchain...
    call rustup toolchain install stable-x86_64-pc-windows-msvc >> "%LOGFILE%" 2>&1
    call rustup default stable-x86_64-pc-windows-msvc >> "%LOGFILE%" 2>&1
  )
)

set "HAS_MSVC=0"
where cl >nul 2>nul && set "HAS_MSVC=1"
if "!HAS_MSVC!"=="0" (
  set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
  if exist "!VSWHERE!" (
    for /f "usebackq delims=" %%i in (`"!VSWHERE!" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do (
      if not "%%i"=="" set "HAS_MSVC=1"
    )
  )
)
if "!HAS_MSVC!"=="0" (
  echo [!] Microsoft C++ Build Tools ^(MSVC + Windows SDK^) not detected.
  echo [!] Installing Visual Studio 2022 Build Tools ^(Desktop development with C++^)...
  echo     This is required to compile native Rust SQLite/TLS/D3D11 binaries.
  winget install Microsoft.VisualStudio.2022.BuildTools --silent --accept-package-agreements --accept-source-agreements --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended" >> "%LOGFILE%" 2>&1
  if !errorlevel! neq 0 (
    echo [ERROR] Could not automatically install C++ Build Tools.
    echo Install "Desktop development with C++" from:
    echo https://visualstudio.microsoft.com/visual-cpp-build-tools/
    echo See build.log for details.
    pause
    exit /b 1
  )
)

echo [1/6] Installing desktop dependencies...
call npm install --no-audit --no-fund
if !errorlevel! neq 0 (
  echo [ERROR] npm install failed.
  pause
  exit /b 1
)

echo [2/6] Building frontend bundle ^(dist/^)...
call npm run build
if !errorlevel! neq 0 (
  echo [ERROR] Frontend build failed.
  pause
  exit /b 1
)

echo [3/6] Building the Flint engine ^(engine\^)...
where uv >nul 2>nul
if !errorlevel! neq 0 (
  winget install astral-sh.uv --silent --accept-package-agreements --accept-source-agreements
  set "PATH=%LOCALAPPDATA%\Microsoft\WinGet\Links;!PATH!"
)
if exist "engine\dist\flint-engine.exe" del /f /q "engine\dist\flint-engine.exe"
pushd engine
uv run build
set "ENGINE_ERR=!errorlevel!"
popd
if not "!ENGINE_ERR!"=="0" (
  echo [ERROR] Engine build failed. Scroll up for the first error.
  pause
  exit /b 1
)
if not exist "engine\dist\flint-engine.exe" (
  echo [ERROR] Engine build produced no flint-engine.exe.
  pause
  exit /b 1
)

start "" /wait "engine\dist\flint-engine.exe" --check
if !errorlevel! neq 0 (
  echo [ERROR] The engine cannot start. See %LOCALAPPDATA%\Flint\engine\crash.log
  pause
  exit /b 1
)

echo [4/6] Syncing initial profile assets...
if exist "profile\rivals_profile.json" (
  if not exist "%LOCALAPPDATA%\Flint\profile" mkdir "%LOCALAPPDATA%\Flint\profile"
  xcopy /E /I /Y "profile\*" "%LOCALAPPDATA%\Flint\profile\" >nul
)

set /a "HALF_CORES=%NUMBER_OF_PROCESSORS%/2" 2>nul
if not defined HALF_CORES set "HALF_CORES=2"
if !HALF_CORES! lss 2 set "HALF_CORES=2"
if !HALF_CORES! gtr 4 set "HALF_CORES=4"
if not defined CARGO_BUILD_JOBS set "CARGO_BUILD_JOBS=!HALF_CORES!"
if not defined RAYON_NUM_THREADS set "RAYON_NUM_THREADS=!HALF_CORES!"

echo [5/6] Compiling native Flint.exe ^(low-load mode: !CARGO_BUILD_JOBS! jobs, below-normal priority^)...
start "" /wait /belownormal /b cmd /c "call npm run tauri:build"
if !errorlevel! neq 0 (
  echo [!] Tauri CLI build returned an error; checking direct Cargo release build...
  if exist "src-tauri\target\release\flint.exe" del /f /q "src-tauri\target\release\flint.exe" >nul 2>&1
  start "" /wait /belownormal /b cmd /c "cargo build --release --manifest-path src-tauri\Cargo.toml"
  if !errorlevel! neq 0 (
    echo [!] Capturing compiler diagnostics to build.log...
    call cargo check --manifest-path "src-tauri\Cargo.toml" >> "%LOGFILE%" 2>&1
    echo.
    echo [ERROR] Native Rust build failed! See build.log for details.
    echo Ensure Microsoft C++ Build Tools ^(Desktop development with C++^) and WebView2 are installed:
    echo https://visualstudio.microsoft.com/visual-cpp-build-tools/
    pause
    exit /b 1
  )
)

set "BUILT_EXE="
if exist "src-tauri\target\release\Flint.exe" set "BUILT_EXE=src-tauri\target\release\Flint.exe"
if not defined BUILT_EXE if exist "src-tauri\target\release\flint.exe" set "BUILT_EXE=src-tauri\target\release\flint.exe"

if not defined BUILT_EXE (
  echo [ERROR] Build finished without producing an .exe in src-tauri\target\release\.
  pause
  exit /b 1
)

if /i not "!BUILT_EXE!"=="src-tauri\target\release\Flint.exe" (
  copy /Y "!BUILT_EXE!" "src-tauri\target\release\Flint.exe" >nul
)
copy /Y "!BUILT_EXE!" "Flint.exe" >nul

echo.
echo [6/6] Build complete!
echo   - Root folder:   %~dp0Flint.exe
echo   - Release dir:   %~dp0src-tauri\target\release\Flint.exe
echo Launching Flint.exe...
start "" "Flint.exe"
pause
