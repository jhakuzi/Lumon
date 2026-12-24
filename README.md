<p align="center">
  <img src="icons/hicolor/scalable/apps/uk.nachten.Lumon.svg" alt="Lumon" width="96">
</p>

<h1 align="center">Lumon</h1>

<p align="center">A lightweight app and search launcher for GNOME, inspired by KDE's KRunner.</p>

Press **Super + F** to find apps, files, settings and more without leaving your current workspace.

## Features

- Native GNOME search results, including the calculator and system actions
- Keyboard and mouse navigation
- Adjustable position, monitor, size and search providers
- Native GNOME styling by default, optional Yaru-dark palette, no dimmed background
- No separate file index or telemetry

**Compatibility:** GNOME Shell 51. Tested on Fedora 45 with Wayland.

## Install

### Fedora (COPR)

```bash
sudo dnf copr enable jhakuzi/lumon
sudo dnf install gnome-shell-extension-lumon
```

Log out and back in if Lumon is not listed, then enable it:

```bash
gnome-extensions enable lumon@jhakuzi
```

Updates arrive through your normal Fedora updates.

### From source

On a GNOME Shell 51 system with Git, Make, GJS, GTK 4, Libadwaita and the GLib schema tools:

```bash
git clone https://github.com/jhakuzi/Lumon.git
cd Lumon
make install
```

Log out and back in, then enable Lumon as above. Use either the system RPM or a user-local installation, not both.

## Use Lumon

- **Super + F** opens the launcher.
- Type to search, use **↑ / ↓** to select, and **Enter** to open.
- **Esc** closes the launcher.
- Open preferences with `gnome-extensions prefs lumon@jhakuzi` or through the Extensions app.

Choose GNOME (Default) or Yaru-dark in **General → Appearance → Launcher Theme**. The GNOME option follows your Shell theme; high contrast always uses the system theme.

Optional search prefixes can be enabled in preferences: `@` for apps, `/` for files, `=` for calculations and `:` for settings.

## Links

- [Fedora COPR](https://copr.fedorainfracloud.org/coprs/jhakuzi/lumon/)
- [Report a bug or suggest a feature](https://github.com/jhakuzi/Lumon/issues)

Licensed under [GPL-2.0-or-later](LICENSE). Built by Nachten.

*Please enjoy each search result equally.*
