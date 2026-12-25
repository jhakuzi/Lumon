<p align="center">
  <img src="icons/hicolor/scalable/apps/uk.nachten.Lumon.svg" alt="Lumon" width="96">
</p>

<h1 align="center">Lumon</h1>

<p align="center">A lightweight app and search launcher for GNOME, inspired by KDE's KRunner.</p>

Open Lumon with **Super + F** (the default shortcut) to find apps, files, settings and more without leaving your current workspace.

## Features

- Native GNOME search results, including the calculator and system actions
- Keyboard and mouse navigation, with a quick clear-search button
- Customizable keyboard shortcut, position, monitor, size and search providers
- Follows your GNOME Shell theme by default; optional Lumon dark palette with configurable corners, no dimmed background
- No separate file index or telemetry

**Compatibility:** GNOME Shell 51 (Wayland). Tested on Fedora 45 (x86_64 and ARM64), Ubuntu 26.10, and Arch Linux.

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

### Manual ZIP (all compatible distributions)

Download the extension ZIP from [GitHub Releases](https://github.com/jhakuzi/Lumon/releases/latest) and run:

```bash
gnome-extensions install lumon-1.1.1.shell-extension.zip
```

Log out and back in, then run `gnome-extensions enable lumon@jhakuzi`.

### From source

You need GNOME Shell 51. Check your version with `gnome-shell --version`.

Install the dependencies for your distribution:

**Fedora 45**

```bash
sudo dnf install git make gjs gtk4 libadwaita glib2 python3 zip
```

**Ubuntu / Debian** (GNOME Shell 51 only)

```bash
sudo apt update
sudo apt install git make gjs gir1.2-gtk-4.0 gir1.2-adw-1 libglib2.0-bin python3 zip
```

**Arch Linux** (up-to-date system with GNOME Shell 51)

```bash
sudo pacman -S --needed git make gjs gtk4 libadwaita glib2 python zip
```

Fedora 45, Ubuntu 26.10 and Arch Linux are tested. Debian instructions are provided for compatible GNOME Shell 51 installations but are not yet tested.

Clone, build, and install as your normal user:

```bash
git clone https://github.com/jhakuzi/Lumon.git
cd Lumon
make build
make install
```

Log out and back in, then enable Lumon as above. Use either the system RPM or a user-local installation, not both.

For development, run `make check` in a graphical session. Run `make test-mouse` for the isolated GNOME Shell 51 pointer integration test (requires `dbus-run-session`). Run `make pack` to produce an extension ZIP.

## Use Lumon

- **Super + F** opens the launcher by default. Change it in **Preferences → General → Keyboard Shortcut**.
- Type to search, use **↑ / ↓** to select, and **Enter** to open.
- **Esc** closes the launcher.
- Open preferences with `gnome-extensions prefs lumon@jhakuzi` or through the Extensions app.

Choose **System (Default)** or **Lumon** in **General → Appearance → Launcher Theme**. System follows the active Shell theme (Adwaita on stock GNOME); Lumon uses dark surfaces with its orange search focus outline. High contrast always follows the system. Choose a pill or 8 px search field and 15 px (default) or 24 px outer corners independently.

Optional search prefixes can be enabled in preferences: `@` for apps, `/` for files, `=` for calculations and `:` for settings.

## Links

- [Fedora COPR](https://copr.fedorainfracloud.org/coprs/jhakuzi/lumon/)
- [Report a bug or suggest a feature](https://github.com/jhakuzi/Lumon/issues)

Licensed under [GPL-2.0-or-later](LICENSE). Built by Nachten.

*Please enjoy each search result equally.*
