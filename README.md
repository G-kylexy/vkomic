# <p align="center"><img src="src-tauri/icons/icon.png" width="180" alt="Vkomic" /></p>

# Vkomic

Une application **Rust + Tauri** qui se branche sur https://vk.com/board203785966 et permet de télécharger les BD, mangas et comics disponibles.

## Téléchargements

- Windows installeur : `.exe`
- Windows portable : archive `.zip`
- macOS : `.dmg` (installation) ou `.zip` (auto-update)
- Linux : `.deb` (Debian/Ubuntu, recommandé), `.rpm` (Fedora), `.AppImage` (universel, voir `docs/linux-graphics.md` sur Wayland/Mesa), ou AUR `packaging/vkomic-bin/PKGBUILD` sur Arch.
- Android : `.apk` (installation manuelle)

Rendez-vous sur la dernière release : https://github.com/G-kylexy/vkomic/releases/latest

### Lancer

- Windows : téléchargez l'`.exe` ou décompressez le `.zip` et lancez Vkomic.
- macOS : ouvrez le `.dmg` puis glissez `Vkomic.app` dans `Applications` (ou utilisez le `.zip`).
- Linux (AppImage) : `chmod +x Vkomic-*.AppImage && ./Vkomic-*.AppImage`. Sur Arch/Hyprland + Mesa récent, préférez le build source ou le `.deb`/AUR (cf. `docs/linux-graphics.md`, issue #43).
- Android : téléchargez le `.apk`, ouvrez-le et autorisez l'installation depuis les sources inconnues.


## Application Android

- Lecteur intégré pour les PDF, CBZ et CBR : page par page, en continu, en mode manga ou case par case.
- Couvertures des séries et des albums, avec un dossier par BD téléchargée.
- Séries triées de A à Z, par popularité ou par date.
- Profils : chacun garde sa propre progression de lecture et ses albums lus.
- Export de la liste du catalogue dans un fichier texte.

Le code de l'application Android est sur la branche [`mobile`](https://github.com/G-kylexy/vkomic/tree/mobile).

## Construire depuis les sources 

**Prérequis :** Node.js, npm, Rust

1. **Installer les dépendances :**
   ```bash
   npm install
   ```

2. **Lancer en mode développement :**
   ```bash
   npm run tauri:dev
   ```

3. **Build production (frontend) :**
   ```bash
   npm run build
   ```

4. **Build desktop (Tauri) :**
   ```bash
   npm run tauri:build
   ```

## Contributeurs

- [@G-kylexy](https://github.com/G-kylexy) : créateur de Vkomic
- [@ynizon](https://github.com/ynizon) : application Android (couvertures, CBZ/CBR, profils, tri, export de la liste)
- [@dragouf](https://github.com/dragouf) : application PC (ouverture d'une collection sur VK, titres alternatifs des séries)
