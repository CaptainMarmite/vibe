# Deploie une nouvelle version de Vibe sans reinstaller.
#
# - Lit la version dans desktop/src-tauri/tauri.conf.json et en tire un numero N
#   (3.4.1 -> 30401). Refuse de redeployer un N deja deploye.
# - Compile (pnpm exec tauri build --no-bundle), puis copie vibe.exe, vibe-server.exe
#   et ffmpeg.exe dans un NOUVEAU dossier <Destination>\vibe-app-N. Un dossier existant
#   n'est jamais ecrase. Pendant la copie, deploiement-en-cours.txt marque le dossier
#   comme incomplet : le lanceur l'ignore.
# - Ecrit le lanceur "Lancer Vibe.cmd" a la racine (il ouvre toujours le plus grand N),
#   et les raccourcis "Vibe" dans la racine et sur le Bureau.
# - Garde les 2 versions les plus recentes, sans jamais supprimer une version ouverte.

param(
    [string]$Destination = (Join-Path $env:USERPROFILE 'VIBE'),
    # Ne recompile pas : reprend ce qui est deja dans target\release.
    [switch]$SansCompiler,
    # Nombre de versions gardees.
    [int]$Garder = 2
)

$ErrorActionPreference = 'Stop'
$depot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$desktop = Join-Path $depot 'desktop'
$conf = Join-Path $desktop 'src-tauri\tauri.conf.json'
$triple = 'x86_64-pc-windows-msvc'

function Stop-Erreur([string]$message) {
    Write-Host ''
    Write-Host "ERREUR : $message" -ForegroundColor Red
    exit 1
}

function Get-Numero([string]$version) {
    # 3.4.1 -> 30401. Un suffixe (-beta.1) est ignore.
    $base = ($version -split '[-+]')[0]
    $parts = $base.Split('.')
    if ($parts.Count -ne 3) { Stop-Erreur "version illisible dans tauri.conf.json : '$version'" }
    $nums = $parts | ForEach-Object { [int]$_ }
    if ($nums[1] -gt 99 -or $nums[2] -gt 99) { Stop-Erreur "version '$version' : mineur et correctif doivent rester sous 100" }
    return $nums[0] * 10000 + $nums[1] * 100 + $nums[2]
}

function Get-Versions([string]$racine) {
    # Les dossiers vibe-app-N complets, du plus recent au plus ancien.
    if (-not (Test-Path $racine)) { return @() }
    Get-ChildItem -Path $racine -Directory -Filter 'vibe-app-*' |
        ForEach-Object {
            if ($_.Name -match '^vibe-app-(\d+)$') { [pscustomobject]@{ N = [int]$Matches[1]; Dossier = $_.FullName } }
        } |
        Sort-Object N -Descending
}

function Get-DossiersOuverts {
    # Les dossiers d'ou tourne un vibe.exe ou un vibe-server.exe.
    Get-Process -Name 'vibe', 'vibe-server' -ErrorAction SilentlyContinue |
        Where-Object { $_.Path } |
        ForEach-Object { Split-Path $_.Path -Parent }
}

function New-Raccourci([string]$chemin, [string]$cible, [string]$icone, [string]$dossierTravail) {
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($chemin)
    $lnk.TargetPath = $cible
    $lnk.WorkingDirectory = $dossierTravail
    $lnk.IconLocation = $icone
    $lnk.WindowStyle = 7 # reduit : la fenetre du lanceur ne se voit pas
    $lnk.Description = 'Vibe (derniere version deployee)'
    $lnk.Save()
}

# 1. Version
if (-not (Test-Path $conf)) { Stop-Erreur "introuvable : $conf" }
$version = (Get-Content $conf -Raw -Encoding UTF8 | ConvertFrom-Json).version
$n = Get-Numero $version
$cibleDossier = Join-Path $Destination "vibe-app-$n"
$marqueur = Join-Path $cibleDossier 'deploiement-en-cours.txt'

Write-Host "Version $version -> dossier vibe-app-$n"
Write-Host "Destination : $Destination"

if (Test-Path $cibleDossier) {
    if (Test-Path $marqueur) {
        Write-Host "Un deploiement precedent de vibe-app-$n s'est arrete en cours de route : on le refait."
        Remove-Item $cibleDossier -Recurse -Force
    } else {
        Stop-Erreur ("la version $version (vibe-app-$n) est deja deployee. " +
            "Monte la version dans desktop\src-tauri\tauri.conf.json (par exemple 3.4.0 -> 3.4.1) puis relance.")
    }
}

# 2. L'appli ne doit pas tourner depuis la destination
$ouverts = @(Get-DossiersOuverts | Where-Object { $_ -like "$Destination*" })
if ($ouverts.Count -gt 0) { Stop-Erreur 'Vibe est ouvert. Ferme-le (y compris dans la barre des taches, pres de l''horloge) puis relance.' }

# 3. Compilation
if (-not $SansCompiler) {
    $serveur = Join-Path $desktop "src-tauri\binaries\vibe-server-$triple.exe"
    $ffmpeg = Join-Path $desktop "src-tauri\binaries\ffmpeg-$triple.exe"
    if (-not (Test-Path $serveur) -or -not (Test-Path $ffmpeg)) {
        Stop-Erreur "vibe-server ou ffmpeg manquent dans desktop\src-tauri\binaries. Lance d'abord 'chore setup' a la racine du depot."
    }
    Write-Host ''
    Write-Host 'Compilation (plusieurs minutes la premiere fois)...' -ForegroundColor Cyan
    Push-Location $desktop
    try {
        & pnpm exec tauri build --no-bundle
        if ($LASTEXITCODE -ne 0) { Stop-Erreur "la compilation a echoue (code $LASTEXITCODE). Rien n'a ete deploye." }
    } finally {
        Pop-Location
    }
}

# 4. Fichiers a copier : tauri les pose dans target\release ; les binaires d'origine servent de secours
$release = Join-Path $depot 'target\release'
$fichiers = [ordered]@{
    'vibe.exe'        = @(Join-Path $release 'vibe.exe')
    'vibe-server.exe' = @((Join-Path $release 'vibe-server.exe'), (Join-Path $desktop "src-tauri\binaries\vibe-server-$triple.exe"))
    'ffmpeg.exe'      = @((Join-Path $release 'ffmpeg.exe'), (Join-Path $desktop "src-tauri\binaries\ffmpeg-$triple.exe"))
}
$sources = [ordered]@{}
foreach ($nom in $fichiers.Keys) {
    $trouve = $fichiers[$nom] | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $trouve) { Stop-Erreur "introuvable : $nom (cherche dans $($fichiers[$nom] -join ', '))" }
    $sources[$nom] = $trouve
}

# 5. Copie dans le nouveau dossier, marque "en cours" jusqu'au bout
New-Item -ItemType Directory -Path $cibleDossier -Force | Out-Null
Set-Content -Path $marqueur -Value "Deploiement de Vibe $version commence le $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss'). Si ce fichier reste, le deploiement a echoue." -Encoding UTF8
foreach ($nom in $sources.Keys) {
    Write-Host "Copie de $nom"
    Copy-Item -Path $sources[$nom] -Destination (Join-Path $cibleDossier $nom) -Force
}
Set-Content -Path (Join-Path $cibleDossier 'version.txt') -Value $version -Encoding ASCII
Remove-Item $marqueur -Force

# 6. Lanceur, icone et raccourcis
$icone = Join-Path $Destination 'vibe.ico'
Copy-Item -Path (Join-Path $desktop 'src-tauri\icons\icon.ico') -Destination $icone -Force
$lanceur = Join-Path $Destination 'Lancer Vibe.cmd'
Copy-Item -Path (Join-Path $PSScriptRoot 'lancer_vibe.cmd') -Destination $lanceur -Force

New-Raccourci -chemin (Join-Path $Destination 'Vibe.lnk') -cible $lanceur -icone $icone -dossierTravail $Destination
$bureau = [Environment]::GetFolderPath('Desktop')
if ($bureau) { New-Raccourci -chemin (Join-Path $bureau 'Vibe.lnk') -cible $lanceur -icone $icone -dossierTravail $Destination }

# 7. Menage : garder les $Garder plus recentes, jamais une version ouverte
$ouverts = @(Get-DossiersOuverts)
Get-Versions $Destination | Select-Object -Skip $Garder | ForEach-Object {
    $dossier = $_.Dossier
    if ($ouverts | Where-Object { $_ -like "$dossier*" }) {
        Write-Host "Garde $(Split-Path $dossier -Leaf) : elle est ouverte."
    } else {
        Write-Host "Supprime l'ancienne version $(Split-Path $dossier -Leaf)"
        Remove-Item $dossier -Recurse -Force -ErrorAction Continue
    }
}

Write-Host ''
Write-Host "Vibe $version est deploye dans $cibleDossier" -ForegroundColor Green
Write-Host 'Ouvre-le avec le raccourci "Vibe" du Bureau.'
