# Package the unmodified runtime sources from this checkout. No installs, network or approvals.
param(
  [Parameter(Mandatory=$true)][string] $ReleaseDirectory,
  [string] $OrcaExe = $env:ORCA_CLI_COMMAND
)
$ErrorActionPreference = 'Stop'
if (!$OrcaExe) { $OrcaExe = 'orca' }
$repo = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $repo 'orca-plugin.json') -Encoding UTF8 -Raw | ConvertFrom-Json
$name = "Fleet-Monitor-v$($manifest.version)-zh-CN-Agent-Speed"
$output = [IO.Path]::GetFullPath($ReleaseDirectory)
$folder = Join-Path $output $name
$archive = "$folder.zip"
if ((Test-Path -LiteralPath $folder) -or (Test-Path -LiteralPath $archive)) { throw 'Choose a fresh release directory.' }
$files = @('orca-plugin.json','LICENSE','THIRD_PARTY_NOTICES',$manifest.icon,$manifest.cover.path)
$files += $manifest.screenshots.path
$files += git -C $repo ls-files -- 'src/*.ts' 'panel/*.mjs' 'panel/*.css' 'panel/*.html'
if ($LASTEXITCODE -ne 0) { throw 'Cannot list tracked plugin sources.' }
$files = $files | Sort-Object -Unique
Add-Type -AssemblyName System.IO.Compression.FileSystem
[void][IO.Directory]::CreateDirectory($folder)
$zip = [IO.Compression.ZipFile]::Open($archive, 'Create')
try {
  foreach ($file in $files) {
    if ($file -notmatch '^(orca-plugin\.json|LICENSE|THIRD_PARTY_NOTICES|media/[\w-]+\.png|src/[\w/-]+\.ts|panel/[\w/-]+\.(mjs|html|css))$') {
      throw "Unexpected runtime file $file"
    }
    $target = Join-Path $folder $file
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
    [IO.File]::Copy((Join-Path $repo $file), $target)
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $target, $file, 'Optimal')
  }
} finally { $zip.Dispose() }

$verify = Join-Path (Split-Path -Parent $output) ('verify-' + [guid]::NewGuid().ToString('N'))
[IO.Compression.ZipFile]::ExtractToDirectory($archive, $verify)
foreach ($file in $files) {
  $original = (Get-FileHash -LiteralPath (Join-Path $repo $file) -Algorithm SHA256).Hash
  foreach ($dir in @($folder, $verify)) {
    if ((Get-FileHash -LiteralPath (Join-Path $dir $file) -Algorithm SHA256).Hash -ne $original) {
      throw "Hash mismatch for $file"
    }
  }
}
$hash = $null
foreach ($dir in @($folder, $verify)) {
  foreach ($verb in @('validate','inspect')) {
    $response = & $OrcaExe plugin $verb $dir --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or !$response.ok -or !$response.result.valid) { throw "Orca $verb failed for $dir" }
    $result = $response.result
    if ($result.plugin.pluginKey -ne 'local.fleet-monitor' -or $result.plugin.version -ne $manifest.version) {
      throw 'Wrong plugin key or version.'
    }
    if ($verb -eq 'inspect') {
      if ($result.fileCount -ne $files.Count) { throw "Orca found $($result.fileCount) files, expected $($files.Count)." }
      if ($hash -and $result.contentHash -ne $hash) { throw 'Orca content hash mismatch.' }
      $hash = $result.contentHash
    }
  }
}
[pscustomobject]@{
  Zip=$archive; SHA256=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash; Extracted=$verify
  FileCount=$files.Count; Bytes=$result.totalBytes; OrcaContentHash=$hash; Warnings=$result.warnings
} | ConvertTo-Json
