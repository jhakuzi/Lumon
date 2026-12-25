Name:           gnome-shell-extension-lumon
Version:        1.1.1
Release:        1%{?dist}
Summary:        Native keyboard-driven launcher for GNOME Shell
License:        GPL-2.0-or-later
URL:            https://github.com/jhakuzi/Lumon
Source0:        lumon-%{version}.tar.gz
BuildArch:      noarch
BuildRequires:  glib2
Requires:       gnome-shell >= 51
Requires:       gnome-shell < 52
Requires:       gjs
Requires:       gtk4
Requires:       libadwaita

%description
Lumon is a lightweight keyboard-driven application and search launcher for
GNOME Shell 51, using GNOME's native search providers and a native preferences
interface. It does not maintain a separate search index.

%prep
%autosetup -n lumon-%{version}

%build
glib-compile-schemas --strict --dry-run schemas

%install
%global extensiondir %{_datadir}/gnome-shell/extensions/lumon@jhakuzi
install -d %{buildroot}%{extensiondir} %{buildroot}%{_datadir}/glib-2.0/schemas
install -pm 0644 metadata.json extension.js prefs.js stylesheet.css %{buildroot}%{extensiondir}/
cp -pr src icons %{buildroot}%{extensiondir}/
install -pm 0644 schemas/org.gnome.shell.extensions.lumon.gschema.xml %{buildroot}%{_datadir}/glib-2.0/schemas/

%check
glib-compile-schemas --strict --dry-run %{buildroot}%{_datadir}/glib-2.0/schemas
test -f %{buildroot}%{extensiondir}/icons/hicolor/scalable/apps/uk.nachten.Lumon.svg
test -f %{buildroot}%{extensiondir}/src/preferences/widgetUtils.js

%files
%license LICENSE
%doc README.md
%{extensiondir}/
%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.lumon.gschema.xml

%changelog
* Fri Dec 25 2026 Nachten - 1.1.1-1
- Fix pointer picking and inside-click detection for search results.
- Use the approved Lumon dark palette with orange focus outline.

* Fri Dec 25 2026 Nachten - 1.1.0-1
- Update the Lumon palette with Ubuntu-inspired dark surfaces.
- Add independent search field shape and outer corner preferences.

* Fri Dec 25 2026 Nachten - 1.0.0-1
- First stable release; validated on Fedora 45, Ubuntu 26.10 and Arch Linux.

* Fri Dec 25 2026 Nachten - 0.1.1-1
- Follow the active Shell theme by default; add optional Lumon palette.
- Refine native search entry shape, clear action and inline descriptions.

* Thu Dec 24 2026 Nachten - 0.1.0-1
- Initial release for GNOME Shell 51.
