# Download the official ngspice-47 64-bit shared library (DLL) package for Windows from SourceForge
# and unpack it into vendor/ngspice/bin (gitignored):
#   vendor/ngspice/bin/ngspice.dll
#   vendor/ngspice/bin/share/ngspice/scripts/spinit   (SPICE_LIB_DIR = vendor/ngspice/bin/share/ngspice)
#   vendor/ngspice/bin/lib/ngspice/*.cm               (XSPICE code models, loaded by bs-ngspice: spinit names none)
# Usage: powershell -ExecutionPolicy Bypass -File scripts/fetch-ngspice.ps1 [-Force]
param([switch]$Force)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root 'vendor/ngspice/bin'
$version = '47'
$file = "ngspice-${version}_dll_64.7z"
$url = "https://downloads.sourceforge.net/project/ngspice/ng-spice-rework/$version/$file"
$sevenZip = 'C:\Program Files\7-Zip\7z.exe'

# all three DLLs: a run whose second download failed leaves ngspice.dll without sndfile / samplerate, which must not count as installed
$have = @('ngspice.dll', 'sndfile.dll', 'samplerate.dll') | Where-Object { Test-Path (Join-Path $dest $_) }
if (($have.Count -eq 3) -and -not $Force) {
  Write-Host "ngspice.dll, sndfile.dll and samplerate.dll already present in $dest (use -Force to download again)."
  exit 0
}
if (-not (Test-Path $sevenZip)) {
  throw "7-Zip not found at '$sevenZip'. Install 7-Zip (https://www.7-zip.org/) or edit `$sevenZip in scripts/fetch-ngspice.ps1."
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("ngspice-fetch-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $tmp | Out-Null
$archive = Join-Path $tmp $file
try {
  Write-Host "Downloading $url ..."
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $ProgressPreference = 'SilentlyContinue'
  # A non-browser user agent makes SourceForge redirect straight to a mirror instead of the HTML countdown page.
  Invoke-WebRequest -Uri $url -OutFile $archive -UserAgent 'Wget/1.21' -MaximumRedirection 10 -UseBasicParsing
  $len = (Get-Item $archive).Length
  $head = [System.IO.File]::ReadAllBytes($archive)[0..5]
  # 7z signature: 37 7A BC AF 27 1C
  if ($len -lt 1MB -or $head[0] -ne 0x37 -or $head[1] -ne 0x7A) {
    throw "Downloaded $file is not a 7z archive ($len bytes; SourceForge may have returned an HTML page). Download it manually from https://sourceforge.net/projects/ngspice/files/ng-spice-rework/$version/ and put it in $tmp, or retry later."
  }
  Write-Host ("Downloaded {0:N1} MiB, extracting..." -f ($len / 1MB))
  $x = Join-Path $tmp 'x'
  & $sevenZip x $archive "-o$x" -y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "7-Zip failed to extract $archive (exit $LASTEXITCODE)." }

  $dll = Get-ChildItem -Path $x -Recurse -Filter 'ngspice.dll' | Select-Object -First 1
  if (-not $dll) { throw "The archive $file contains no ngspice.dll; the package layout changed. Inspect $x and update this script." }
  # Package root = the folder that holds 'share' (Spice64_dll); the DLL sits in dll-vs/ under it.
  $pkgRoot = $dll.Directory.Parent.FullName
  if (-not (Test-Path (Join-Path $pkgRoot 'share'))) { $pkgRoot = $dll.Directory.FullName }

  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  New-Item -ItemType Directory -Force $dest | Out-Null
  Copy-Item (Join-Path $dll.Directory.FullName '*') $dest -Recurse -Force
  foreach ($d in 'share', 'lib') {
    $p = Join-Path $pkgRoot $d
    if (Test-Path $p) { Copy-Item $p (Join-Path $dest $d) -Recurse -Force }
  }
  # ngspice-47's DLL imports sndfile.dll and samplerate.dll, which only ship in the console package
  # (ngspice-47_64.7z, Spice64/bin). Take any DLL from there that the DLL package lacks.
  $conFile = "ngspice-${version}_64.7z"
  $conUrl = "https://downloads.sourceforge.net/project/ngspice/ng-spice-rework/$version/$conFile"
  $conArchive = Join-Path $tmp $conFile
  Write-Host "Downloading $conUrl (for sndfile.dll / samplerate.dll) ..."
  Invoke-WebRequest -Uri $conUrl -OutFile $conArchive -UserAgent 'Wget/1.21' -MaximumRedirection 10 -UseBasicParsing
  $cx = Join-Path $tmp 'con'
  & $sevenZip x $conArchive "-o$cx" -y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "7-Zip failed to extract the DLLs from $conArchive (exit $LASTEXITCODE)." }
  foreach ($f in Get-ChildItem -Path (Join-Path $cx "Spice64/bin") -Filter "*.dll") {
    if (-not (Test-Path (Join-Path $dest $f.Name))) { Copy-Item $f.FullName $dest; Write-Host "  + $($f.Name)" }
  }
  foreach ($need in 'sndfile.dll', 'samplerate.dll') {
    if (-not (Test-Path (Join-Path $dest $need))) { throw "$need is still missing in $dest; ngspice.dll cannot load without it. Check the contents of $conFile." }
  }

  # The packaged spinit loads code models (.cm) and OSDI models (.osdi) from absolute paths (C:/Spice64/lib/ngspice). Those
  # lines are dropped, as in the Linux and macOS builds: bs-ngspice loads <dest>/lib/ngspice/*.cm itself when spinit names
  # none (codemodel_fallback), so no absolute folder ends up in spinit or in the installer.
  $spinit = Join-Path $dest 'share/ngspice/scripts/spinit'
  if (Test-Path $spinit) {
    $kept = Get-Content $spinit | Where-Object { $_ -notmatch '^\s*(codemodel|osdi)\s' }
    # LF line ends, as in the package
    [IO.File]::WriteAllText($spinit, (($kept -join "`n") + "`n"), [Text.Encoding]::ASCII)
  }
  Set-Content -Path (Join-Path $dest 'VERSION.txt') -Value "ngspice-$version from $url" -Encoding ascii
  Write-Host "ngspice $version installed in $dest"
  Get-ChildItem $dest | Select-Object Name, Length | Format-Table -AutoSize
}
finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
