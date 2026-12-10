<#
.SYNOPSIS
    Instala la extensión model-router en la app de escritorio GitHub Copilot.

.DESCRIPTION
    Copia la carpeta model-router/ dentro de <COPILOT_HOME>\extensions\.
    Si ya existe una instalación previa, se guarda una copia de seguridad
    de su artifacts/routing.json y se restaura después, para no perder la
    configuración de modelos.

.PARAMETER CopilotHome
    Ruta de COPILOT_HOME. Por defecto $env:COPILOT_HOME o ~/.copilot.

.PARAMETER Force
    Sobrescribe sin preguntar.

.PARAMETER FromRelease
    Descarga el zip de la release de GitHub en lugar de instalar desde el
    checkout local. Verifica SHA256SUMS.txt antes de instalar (falla si el
    checksum no coincide, salvo con -SkipChecksum). Issue #945.

.PARAMETER Version
    Versión de la release a instalar (p. ej. v1.0.195). Si se omite con
    -FromRelease, se usa la última release publicada.

.PARAMETER Repo
    Repositorio de GitHub del que descargar. Por defecto
    svg153/copilot-model-router.

.PARAMETER SkipChecksum
    Omite la verificación SHA256 al instalar desde una release. Solo para
    depuración; se instala software sin verificar su integridad.

.EXAMPLE
    ./install.ps1

.EXAMPLE
    ./install.ps1 -FromRelease

.EXAMPLE
    ./install.ps1 -FromRelease -Version v1.0.195
#>
[CmdletBinding()]
param(
    [string]$CopilotHome = $(if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME ".copilot" }),
    [switch]$Force,
    [switch]$FromRelease,
    [string]$Version,
    [string]$Repo = "svg153/copilot-model-router",
    [switch]$SkipChecksum
)

$ErrorActionPreference = "Stop"

# Issue #945: busca el SHA256 de un asset en un fichero sha256sum-style
# ("<64 hex>  <nombre>", tolera 1+ espacios y CRLF). Devuelve $null si no hay entrada.
function Get-ReleaseChecksum {
    param([string]$SumsPath, [string]$AssetName)
    foreach ($line in (Get-Content $SumsPath)) {
        if ($line -match '^\s*([a-fA-F0-9]{64})\s+(.+?)\s*$' -and $Matches[2] -eq $AssetName) {
            return $Matches[1].ToLowerInvariant()
        }
    }
    return $null
}

$source = Join-Path $PSScriptRoot "model-router"
$manifest = Join-Path $PSScriptRoot "package.json"
$downloadTempDir = $null

# Issue #958: the whole install flow runs inside try/finally so the %TEMP%
# download directory created by -FromRelease is removed on every exit path
# (success, checksum failure, network error or user cancel), not only on
# success.
try {

    if ($FromRelease) {
        # Issue #945: descarga el zip de la release + SHA256SUMS.txt y verifica la
        # integridad antes de tocar nada (falla cerrado sin -SkipChecksum).
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

        if (-not $Version) {
            Write-Host "Consultando la última release de $Repo ..."
            $latest = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "model-router-installer" }
            $Version = $latest.tag_name
        }
        if (-not $Version -or $Version -notmatch '^v') {
            throw "No se pudo determinar la versión de la release (indica -Version vX.Y.Z)."
        }

        $zipName = "model-router-$Version.zip"
        $sumsName = "SHA256SUMS.txt"
        $downloadTempDir = Join-Path ([IO.Path]::GetTempPath()) ("model-router-install-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $downloadTempDir -Force | Out-Null

        $zipPath = Join-Path $downloadTempDir $zipName
        $sumsPath = Join-Path $downloadTempDir $sumsName
        Write-Host "Descargando $zipName ($Version) ..."
        Invoke-WebRequest -Uri "https://github.com/$Repo/releases/download/$Version/$zipName" -OutFile $zipPath -UseBasicParsing
        try {
            Invoke-WebRequest -Uri "https://github.com/$Repo/releases/download/$Version/$sumsName" -OutFile $sumsPath -UseBasicParsing -ErrorAction Stop
        }
        catch {
            $sumsPath = $null
            Write-Warning "La release $Version no incluye $sumsName; no se puede verificar la integridad."
        }

        if (-not $SkipChecksum) {
            if (-not $sumsPath) {
                throw "Faltan los checksums de la release $Version y no se permite omitir la verificación (usa -SkipChecksum para continuar)."
            }
            $expected = Get-ReleaseChecksum -SumsPath $sumsPath -AssetName $zipName
            if (-not $expected) {
                throw "SHA256SUMS.txt no contiene una entrada para $zipName (usa -SkipChecksum para continuar)."
            }
            $actual = (Get-FileHash -Algorithm SHA256 -Path $zipPath).Hash.ToLowerInvariant()
            if ($actual -ne $expected) {
                throw "Checksum SHA256 no coincide para $zipName. Esperado: $expected. Obtenido: $actual. No se instala nada."
            }
            Write-Host "Checksum SHA256 verificado para $zipName."
        }
        else {
            Write-Warning "-SkipChecksum activo: se omite la verificación de integridad."
        }

        $extractDir = Join-Path $downloadTempDir "extract"
        Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
        $source = Join-Path $extractDir "model-router"
        $manifest = Join-Path $extractDir "package.json"
    }

    if (-not (Test-Path $source)) {
        throw "No se encuentra la carpeta de la extensión: $source"
    }

    $extensionsDir = Join-Path $CopilotHome "extensions"
    $target = Join-Path $extensionsDir "model-router"

    # artifacts/ lives inside the installed extension. The join is done in two
    # segments on purpose: a literal "artifacts\routing.json" child path would be a
    # single file name on Linux pwsh (backslash is not a separator there), which
    # would silently disable the backup/restore below on that platform.
    $artifactsDir = Join-Path $target "artifacts"

    # Release zips ship package.json at their root, so the installed version is
    # reported from the same manifest the release workflow bumps. (En modo
    # -FromRelease $manifest ya apunta al package.json extraído del zip.)
    $version = "unknown"
    if (Test-Path $manifest) {
        $version = (Get-Content $manifest -Raw | ConvertFrom-Json).version
    }

    Write-Host "Origen : $source (model-router v$version)"
    Write-Host "Destino: $target"
    if (-not $FromRelease) {
        Write-Host "Nota   : instalación desde el checkout local; no aplica verificación SHA256 (issue #945)."
    }

    if (Test-Path $target) {
        if (-not $Force) {
            $answer = Read-Host "Ya existe una instalación. ¿Sobrescribir? (s/N)"
            if ($answer -notmatch '^[sSyY]') {
                Write-Host "Cancelado."
                exit 0
            }
        }

        $savedRouting = $null
        $existingRouting = Join-Path $artifactsDir "routing.json"
        if (Test-Path $existingRouting) {
            $savedRouting = Get-Content $existingRouting -Raw
            Write-Host "Se conservará tu routing.json actual."
        }

        Remove-Item -Recurse -Force $target
    }

    New-Item -ItemType Directory -Path $target -Force | Out-Null
    Copy-Item (Join-Path $source "*.mjs") $target

    # data/, vendor/ y renderer/ son necesarios en runtime (benchmarks, pestaña 3D
    # y el HTML que server.mjs importa desde ./renderer/index.mjs); test/ permite
    # ejecutar la suite sobre la instalación.
    foreach ($dir in @("data", "vendor", "test", "renderer")) {
        $srcDir = Join-Path $source $dir
        if (Test-Path $srcDir) {
            Copy-Item $srcDir $target -Recurse -Force
        }
        else {
            Write-Warning "No existe $srcDir en el origen; se omite."
        }
    }

    # artifacts/ contiene solo configuración del usuario (routing.json), no forma
    # parte del repo: se crea vacía y nunca se copia nada del origen.
    New-Item -ItemType Directory -Path $artifactsDir -Force | Out-Null

    if ($savedRouting) {
        Set-Content -Path (Join-Path $artifactsDir "routing.json") -Value $savedRouting -NoNewline
    }

    Write-Host ""
    Write-Host "Instalada en $target (model-router v$version)" -ForegroundColor Green
    Write-Host "Recarga las extensiones desde la app (o reiníciala) para que se active."

}
finally {
    # Only the directory this script created is removed — never %TEMP% itself
    # nor anything outside $downloadTempDir.
    if ($downloadTempDir -and (Test-Path -LiteralPath $downloadTempDir)) {
        Remove-Item -Recurse -Force -LiteralPath $downloadTempDir -ErrorAction SilentlyContinue
    }
}
