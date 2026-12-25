Name:           gnome-shell-extension-lumon
Version:        0.1.1~rc4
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
* Fri Dec 25 2026 Devon - 0.1.1~rc4-1
- Add native clear search action to populated entry.

* Fri Dec 25 2026 Devon - 0.1.1~rc3-1
- Use GNOME pill search geometry and a calmer Lumon focus accent.

* Fri Dec 25 2026 Devon - 0.1.1~rc2-1
- Calibrate Yaru-dark to Fedora 25.10.3; clarify System default.

* Thu Dec 24 2026 Nachten - 0.1.0-1
- Initial release for GNOME Shell 51.
