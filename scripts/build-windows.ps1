#requires -Version 5.1
# Build, check, lint, and test stelframe on Windows x64 (PowerShell 5.1 and 7).
# Downloads and SHA-256-verifies the pinned official Stelc 0.0.29 archive unless
# -StelcBin (or STELC_BIN) is supplied. Keeps STELC_CACHE_DIR and --db strictly
# outside the checkout and never mutates global PATH, registry, or machine state.
[CmdletBinding()]
param(
    [string]$StelcBin = $env:STELC_BIN,
    [string]$StelcZip = '',
    [string]$ToolchainDir = '',
    [string]$CacheDir = $env:STELC_CACHE_DIR,
    [string]$DbDir = $env:STELC_DB,
    [string]$LlvmBin = '',
    [switch]$SkipLint,
    [switch]$SkipTests,
    [switch]$SkipWasm,
    [switch]$SkipJs,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

# Pinned official stelnetxcis-create/stelc v0.0.29 (commit e81cbcb1b714fe58b5f7105029795fb684385674).
$StelcVersion = '0.0.29'
$StelcZipName = "stelc-$StelcVersion-windows-x86_64.zip"
$StelcZipSha256 = 'd171ec135ccffc0ef69a218c25bcb349578775ad614adc26799cbc832d1388bb'
$StelcZipUrl = "https://github.com/stelnetxcis-create/stelc/releases/download/v$StelcVersion/$StelcZipName"

$Root = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
if (-not (Test-Path -LiteralPath (Join-Path $Root 'workspace.stelc') -PathType Leaf)) {
    throw "build-windows: workspace.stelc not found under $Root"
}

function Write-Step([string]$Message) {
    Write-Host "==> $Message"
}

function Test-IsInsideDir([string]$Candidate, [string]$BaseDir) {
    $candFull = [System.IO.Path]::GetFullPath($Candidate).TrimEnd('\', '/')
    $baseFull = [System.IO.Path]::GetFullPath($BaseDir).TrimEnd('\', '/')
    if ($candFull.Equals($baseFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }
    $prefix = $baseFull + [System.IO.Path]::DirectorySeparatorChar
    return $candFull.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
}

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$Exe,
        [string[]]$Arguments = @(),
        [switch]$Capture
    )
    $global:LASTEXITCODE = 0
    $prevEap = $ErrorActionPreference
    $out = @()
    $code = 0
    try {
        $ErrorActionPreference = 'Continue'
        if ($Capture) {
            $out = @(& $Exe @Arguments 2>&1)
        } else {
            & $Exe @Arguments
        }
        if ($null -ne $LASTEXITCODE) {
            $code = [int]$LASTEXITCODE
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($code -ne 0) {
        if ($Capture -and $out.Count -gt 0) {
            foreach ($line in $out) {
                Write-Host ([string]$line)
            }
        }
        $argText = $Arguments -join ' '
        throw "build-windows: command failed (exit $code): $Exe $argText"
    }
    if ($Capture) {
        return @($out | ForEach-Object { [string]$_ })
    }
}

function Get-Sha256Hex([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $hash = $sha.ComputeHash($stream)
        return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

function Assert-Sha256([string]$Path, [string]$Expected) {
    $actual = Get-Sha256Hex $Path
    if ($actual -ne $Expected.ToLowerInvariant()) {
        throw "build-windows: SHA-256 mismatch for $Path (expected $Expected, got $actual)"
    }
}

function Resolve-LlvmBin([string]$Explicit, [bool]$NeedWasm) {
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
        $candidates += $Explicit
    }
    if (-not [string]::IsNullOrWhiteSpace($env:STELC_CC)) {
        $candidates += (Split-Path -Parent $env:STELC_CC)
    }
    $candidates += 'C:\Program Files\LLVM\bin'
    $clangCmd = Get-Command 'clang.exe' -ErrorAction SilentlyContinue
    if ($null -ne $clangCmd -and -not [string]::IsNullOrWhiteSpace($clangCmd.Source)) {
        $candidates += (Split-Path -Parent $clangCmd.Source)
    }

    $required = @('clang.exe', 'lld-link.exe')
    if ($NeedWasm) {
        $required += 'wasm-ld.exe'
    }

    foreach ($dir in $candidates) {
        if ([string]::IsNullOrWhiteSpace($dir)) { continue }
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
        $ok = $true
        foreach ($tool in $required) {
            if (-not (Test-Path -LiteralPath (Join-Path $dir $tool) -PathType Leaf)) {
                $ok = $false
                break
            }
        }
        if ($ok) {
            return [System.IO.Path]::GetFullPath($dir)
        }
    }
    $needList = $required -join ', '
    throw "build-windows: could not find an LLVM bin directory containing: $needList (pass -LlvmBin or set STELC_CC)"
}

function Install-StelcToolchain([string]$BaseDir, [string]$ZipOverride, [bool]$ForceExtract) {
    $installDir = Join-Path $BaseDir "stelc-$StelcVersion"
    $exePath = Join-Path (Join-Path $installDir 'bin') 'stelc.exe'
    $sysrootPath = Join-Path (Join-Path (Join-Path (Join-Path $installDir 'share') 'stelc') 'std-store') 'sysroot.k2'
    $markerPath = Join-Path $installDir '.sha256'
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)

    $alreadyOk = (-not $ForceExtract) -and
        (Test-Path -LiteralPath $exePath -PathType Leaf) -and
        (Test-Path -LiteralPath $sysrootPath -PathType Leaf) -and
        ((Get-Item -LiteralPath $sysrootPath).Length -gt 0) -and
        (Test-Path -LiteralPath $markerPath -PathType Leaf) -and
        (([System.IO.File]::ReadAllText($markerPath, $utf8NoBom)).Trim().ToLowerInvariant() -eq $StelcZipSha256)
    if ($alreadyOk) {
        return $exePath
    }

    New-Item -ItemType Directory -Force -Path $BaseDir | Out-Null

    $zipPath = $ZipOverride
    if ([string]::IsNullOrWhiteSpace($zipPath)) {
        $dlDir = Join-Path $BaseDir 'downloads'
        New-Item -ItemType Directory -Force -Path $dlDir | Out-Null
        $zipPath = Join-Path $dlDir $StelcZipName
        $needDownload = $true
        if (Test-Path -LiteralPath $zipPath -PathType Leaf) {
            if ((Get-Sha256Hex $zipPath) -eq $StelcZipSha256) {
                $needDownload = $false
            } else {
                Remove-Item -LiteralPath $zipPath -Force
            }
        }
        if ($needDownload) {
            Write-Step "Downloading $StelcZipName"
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            $tmpZip = "$zipPath.part.$([guid]::NewGuid().ToString('N'))"
            $prevProgress = $ProgressPreference
            try {
                $ProgressPreference = 'SilentlyContinue'
                Invoke-WebRequest -UseBasicParsing -Uri $StelcZipUrl -OutFile $tmpZip
                Assert-Sha256 $tmpZip $StelcZipSha256
                if (Test-Path -LiteralPath $zipPath) {
                    Remove-Item -LiteralPath $zipPath -Force
                }
                Move-Item -LiteralPath $tmpZip -Destination $zipPath
            } finally {
                $ProgressPreference = $prevProgress
                if (Test-Path -LiteralPath $tmpZip) {
                    Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
                }
            }
        }
    } else {
        if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) {
            throw "build-windows: -StelcZip not found: $zipPath"
        }
        $zipPath = [System.IO.Path]::GetFullPath($zipPath)
    }

    Write-Step "Verifying SHA-256 of $StelcZipName"
    Assert-Sha256 $zipPath $StelcZipSha256

    $tarExe = Join-Path (Join-Path $env:SystemRoot 'System32') 'tar.exe'
    if (-not (Test-Path -LiteralPath $tarExe -PathType Leaf)) {
        throw "build-windows: missing $tarExe"
    }

    $stageDir = Join-Path $BaseDir ".stage-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    try {
        Write-Step "Extracting Stelc $StelcVersion"
        Invoke-Native -Exe $tarExe -Arguments @('-xf', $zipPath, '-C', $stageDir)
        $payload = $stageDir
        $stagedExe = Join-Path (Join-Path $payload 'bin') 'stelc.exe'
        if (-not (Test-Path -LiteralPath $stagedExe -PathType Leaf)) {
            $dirs = @(Get-ChildItem -LiteralPath $stageDir -Directory -Force)
            if ($dirs.Count -eq 1) {
                $payload = $dirs[0].FullName
                $stagedExe = Join-Path (Join-Path $payload 'bin') 'stelc.exe'
            }
        }
        $stagedSysroot = Join-Path (Join-Path (Join-Path (Join-Path $payload 'share') 'stelc') 'std-store') 'sysroot.k2'
        if (-not (Test-Path -LiteralPath $stagedExe -PathType Leaf) -or
            -not (Test-Path -LiteralPath $stagedSysroot -PathType Leaf) -or
            ((Get-Item -LiteralPath $stagedSysroot).Length -le 0)) {
            throw "build-windows: archive missing bin\stelc.exe or share\stelc\std-store\sysroot.k2"
        }
        [System.IO.File]::WriteAllText((Join-Path $payload '.sha256'), "$StelcZipSha256`n", $utf8NoBom)
        if (Test-Path -LiteralPath $installDir) {
            Remove-Item -LiteralPath $installDir -Recurse -Force
        }
        Move-Item -LiteralPath $payload -Destination $installDir
    } finally {
        if (Test-Path -LiteralPath $stageDir) {
            Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    return $exePath
}

$tempBase = Join-Path ([System.IO.Path]::GetTempPath()) 'stelframe-win'
if ([string]::IsNullOrWhiteSpace($ToolchainDir)) {
    $ToolchainDir = Join-Path $tempBase 'toolchain'
}
if ([string]::IsNullOrWhiteSpace($CacheDir)) {
    $CacheDir = Join-Path $tempBase 'cache'
}
if ([string]::IsNullOrWhiteSpace($DbDir)) {
    $DbDir = Join-Path $tempBase 'store'
}

$ToolchainDir = [System.IO.Path]::GetFullPath($ToolchainDir)
$CacheDir = [System.IO.Path]::GetFullPath($CacheDir)
$DbDir = [System.IO.Path]::GetFullPath($DbDir)

if (Test-IsInsideDir $CacheDir $Root) {
    throw "build-windows: STELC_CACHE_DIR must be outside the checkout ($CacheDir)"
}
if (Test-IsInsideDir $DbDir $Root) {
    throw "build-windows: --db directory must be outside the checkout ($DbDir)"
}

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null

$resolvedLlvm = Resolve-LlvmBin -Explicit $LlvmBin -NeedWasm (-not $SkipWasm)
$env:STELC_CC = Join-Path $resolvedLlvm 'clang.exe'
$env:PATH = "$resolvedLlvm;$($env:PATH)"
$env:STELC_CACHE_DIR = $CacheDir
$env:STELC_TOOLCHAIN = 'local'
if ([string]::IsNullOrWhiteSpace($env:SOURCE_DATE_EPOCH)) {
    $env:SOURCE_DATE_EPOCH = '1700000000'
}

if ([string]::IsNullOrWhiteSpace($StelcBin)) {
    $StelcBin = Install-StelcToolchain -BaseDir $ToolchainDir -ZipOverride $StelcZip -ForceExtract ([bool]$Force)
} else {
    if (-not (Test-Path -LiteralPath $StelcBin -PathType Leaf)) {
        throw "build-windows: -StelcBin not found: $StelcBin"
    }
    $StelcBin = [System.IO.Path]::GetFullPath($StelcBin)
}

$clangVer = @(Invoke-Native -Exe $env:STELC_CC -Arguments @('--version') -Capture)
Write-Step "LLVM: $($clangVer | Select-Object -First 1)"
$stelcVer = @(Invoke-Native -Exe $StelcBin -Arguments @('--version') -Capture)
Write-Step "Stelc: $($stelcVer | Select-Object -First 1)"

Push-Location -LiteralPath $Root
try {
    Write-Step 'stelc check --all-errors'
    Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'check', '--all-errors')

    if (-not $SkipLint) {
        Write-Step 'stelc lint'
        Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'lint')
    }

    if (-not $SkipTests) {
        Write-Step 'stelc test --engine native'
        Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'test', '--engine', 'native')
    }

    $targetDir = Join-Path $Root 'target'
    New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

    if (-not $SkipWasm) {
        Write-Step 'Building slots-counter.wasm (wasm32-unknown-unknown)'
        Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'build', 'slots_counter.bw_call', '-o', 'target/slots-counter.wasm', '--emit', 'cdylib', '--target', 'wasm32-unknown-unknown', '--opt', 'z', '--lto', 'full')

        Write-Step 'Building counter.wasm (wasm32-unknown-unknown)'
        Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'build', 'counter.bw_call', '-o', 'target/counter.wasm', '--emit', 'cdylib', '--target', 'wasm32-unknown-unknown', '--opt', 'z', '--lto', 'full')

        Write-Step 'Building todo-mini.wasm (wasm32-unknown-unknown)'
        Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'build', 'todo_mini.bw_call', '-o', 'target/todo-mini.wasm', '--emit', 'cdylib', '--target', 'wasm32-unknown-unknown', '--opt', 'z', '--lto', 'full')

        Write-Step 'Building crud.wasm (wasm32-unknown-unknown)'
        Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'build', 'crud.bw_call', '-o', 'target/crud.wasm', '--emit', 'cdylib', '--target', 'wasm32-unknown-unknown', '--opt', 'z', '--lto', 'full')

        Write-Step 'Building todo.release.wasm (wasm32-unknown-unknown)'
        Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'build', 'todo.wasm.bw_call', '-o', 'target/todo.release.wasm', '--emit', 'cdylib', '--target', 'wasm32-unknown-unknown', '--opt', 'z', '--lto', 'full')
    }

    $landingExe = Join-Path $targetDir 'landing-build.exe'
    Write-Step 'Building landing-build.exe'
    Invoke-Native -Exe $StelcBin -Arguments @('--db', $DbDir, 'build', 'landing.main', '-o', 'target/landing-build.exe')

    if (-not $SkipWasm) {
        Write-Step 'Running landing-build.exe'
        Invoke-Native -Exe $landingExe
    }

    if (-not $SkipJs) {
        if ($SkipWasm) {
            throw 'build-windows: js/test.mjs requires WASM artifacts; omit -SkipWasm or also pass -SkipJs'
        }
        $bunCmd = Get-Command 'bun' -ErrorAction SilentlyContinue
        if ($null -eq $bunCmd) {
            throw 'build-windows: bun not found on PATH (install Bun or pass -SkipJs)'
        }
        Write-Step 'Running bun js/test-v4.mjs'
        Invoke-Native -Exe $bunCmd.Source -Arguments @('js/test-v4.mjs')
        Write-Step 'Running bun js/test-worker.mjs'
        Invoke-Native -Exe $bunCmd.Source -Arguments @('js/test-worker.mjs')
        Write-Step 'Running bun js/test.mjs'
        Invoke-Native -Exe $bunCmd.Source -Arguments @('js/test.mjs')
    }

    Write-Step 'Done'
} finally {
    Pop-Location
}
