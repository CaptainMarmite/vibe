# Déployer Vibe sans réinstaller (Windows)

Même principe que Griffon : chaque version va dans un nouveau dossier, un petit lanceur ouvre
toujours la plus récente, et les raccourcis ne changent jamais.

## Une seule fois

1. Dans le dépôt : `pnpm install` dans `desktop\`, puis `chore setup` à la racine
   (pose `vibe-server` et `ffmpeg` dans `desktop\src-tauri\binaries`).

## À chaque nouvelle version

1. Monte la version dans `desktop\src-tauri\tauri.conf.json` (`"version": "3.4.0"` → `"3.4.1"`).
   Le script refuse de redéployer un numéro déjà déployé.
2. Ferme Vibe (y compris l'icône près de l'horloge).
3. Double-clique `scripts\windows\DEPLOYER_VIBE.bat`.
4. Rouvre Vibe avec le raccourci **Vibe** du Bureau.

Options : `DEPLOYER_VIBE.bat -SansCompiler` reprend le dernier build sans recompiler.
Pour changer le dossier d'arrivée, modifie la ligne `DESTINATION` du `.bat`.

## Ce qu'il y a dans `%USERPROFILE%\VIBE`

| Élément | Rôle |
|---|---|
| `vibe-app-30401\` | Une version (3.4.1 → 30401) : `vibe.exe`, `vibe-server.exe`, `ffmpeg.exe`, `version.txt` |
| `Lancer Vibe.cmd` | Ouvre le dossier `vibe-app-N` au plus grand N |
| `Vibe.lnk`, `vibe.ico` | Raccourci (aussi copié sur le Bureau) et son icône |

- Un dossier `vibe-app-N` n'est jamais écrasé. Pendant la copie il contient
  `deploiement-en-cours.txt` : le lanceur l'ignore, et le déploiement suivant le refait.
- Les 2 versions les plus récentes sont gardées ; une version ouverte n'est jamais supprimée.
- Réglages, modèles et historique ne bougent pas : ils sont dans le profil Windows, pas dans ces dossiers.
- Revenir en arrière : ouvre `vibe.exe` dans le dossier de la version précédente.

La mise à jour automatique d'origine (qui suivait les versions de thewh1teagle/vibe) est coupée
dans ce fork : `FOLLOWS_UPSTREAM` dans `desktop/src-tauri/src/updater/channel.rs`.
