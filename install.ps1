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

.EXAMPLE
    ./install.ps1
#>
[CmdletBinding()]
param(
    [string]$CopilotHome = $(if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME ".copilot" }),
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$source = Join-Path $PSScriptRoot "model-router"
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
# reported from the same manifest the release workflow bumps.
$manifest = Join-Path $PSScriptRoot "package.json"
$version = "unknown"
if (Test-Path $manifest) {
    $version = (Get-Content $manifest -Raw | ConvertFrom-Json).version
}

Write-Host "Origen : $source (model-router v$version)"
Write-Host "Destino: $target"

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
