#requires -Version 5.1
<#
    把 src/ 打包成可分发的 .xpi（Zotero 插件就是改了扩展名的 zip）。

    用法：
        powershell -ExecutionPolicy Bypass -File .\build.ps1
        powershell -ExecutionPolicy Bypass -File .\build.ps1 -OutDir "D:\somewhere"

    不写死文件清单：src/ 下有什么就打包什么，但会校验根目录存在 manifest.json。
    注意：本文件保存为 UTF-8 with BOM，否则 Windows PowerShell 5.1 会按 ANSI
    解码中文注释并报 "Missing closing '}'"。
#>
[CmdletBinding()]
param(
    [string]$OutDir
)

$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$src = Join-Path $root 'src'
if (-not (Test-Path -LiteralPath $src)) { throw "找不到源码目录：$src" }
if (-not $OutDir) { $OutDir = Join-Path $root 'dist' }

$manifestPath = Join-Path $src 'manifest.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $manifest.version
if (-not $version) { throw 'manifest.json 里没有 version 字段' }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$outFile = Join-Path $OutDir ("fulltext-translate-{0}.xpi" -f $version)
if (Test-Path -LiteralPath $outFile) { Remove-Item -LiteralPath $outFile -Force }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# 逐条写 entry，保证 zip 内路径是正斜杠：Compress-Archive 与
# ZipFile::CreateFromDirectory 在部分 .NET 版本下会写成反斜杠，Zotero 会装不上。
$zip = [System.IO.Compression.ZipFile]::Open($outFile, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    $files = Get-ChildItem -LiteralPath $src -Recurse -File | Sort-Object FullName
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($src.Length + 1).Replace('\', '/')
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip,
            $file.FullName,
            $relative,
            [System.IO.Compression.CompressionLevel]::Optimal
        )
    }
}
finally {
    $zip.Dispose()
}

# 装包后自检：能重新打开，且根目录有 manifest.json
$archive = [System.IO.Compression.ZipFile]::OpenRead($outFile)
try {
    $names = @($archive.Entries | ForEach-Object { $_.FullName })
}
finally {
    $archive.Dispose()
}
if ($names -notcontains 'manifest.json') { throw '打包结果里根目录缺少 manifest.json' }

$size = (Get-Item -LiteralPath $outFile).Length
Write-Host ("built  {0}" -f $outFile)
Write-Host ("       version {0}, {1:N0} bytes, {2} entries" -f $version, $size, $names.Count)
foreach ($name in $names) { Write-Host ("       - {0}" -f $name) }