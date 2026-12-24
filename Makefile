UUID = lumon@jhakuzi
INSTALL_DIR = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
SCHEMA_DIR = schemas
PACKAGE = $(UUID).shell-extension.zip
ICON_FILE = icons/hicolor/scalable/apps/uk.nachten.Lumon.svg
JS_FILES = extension.js prefs.js src/lifecycle.js src/overlayState.js src/positioning.js src/positionMath.js src/keybindings.js src/overlay.js src/resultList.js src/preferences/generalPage.js src/preferences/positionPage.js src/preferences/positionPreviewDialog.js src/preferences/searchPage.js src/preferences/providerRow.js src/preferences/providerDiscovery.js src/preferences/aboutDialog.js src/preferences/shortcutUtils.js src/preferences/shortcutDialog.js src/search/activation.js src/search/reconciler.js src/search/viewportMath.js src/search/presentationController.js src/search/scrollbarController.js src/search/appSearchProvider.js src/search/remoteSearchProvider.js src/search/providerConfig.js src/search/queryParser.js src/search/providerRegistry.js src/search/searchController.js

.PHONY: all schemas build test check pack install uninstall enable disable dev prefs logs doctor help clean

all: build

schemas:
	glib-compile-schemas $(SCHEMA_DIR)

build: schemas

test: schemas
	gjs -m tests/run_tests.js

check:
	python3 -c 'import json; json.load(open("metadata.json", encoding="utf-8"))'
	python3 -c 'import xml.etree.ElementTree as ET; root = ET.parse("$(ICON_FILE)").getroot(); assert root.tag.endswith("svg") and root.attrib.get("viewBox") == "0 0 512 512"'
	glib-compile-schemas --strict --dry-run $(SCHEMA_DIR)
	@for f in $(JS_FILES); do \
		if command -v node >/dev/null 2>&1; then \
			node --input-type=module --check < "$$f" || exit 1; \
		else \
			gjs -m -c "import('file://$(CURDIR)/$$f').catch(e => { if (!String(e).includes('gi://') && !String(e).includes('resource://')) { print(e); throw e; } })" >/dev/null 2>&1 || true; \
		fi; \
	done
	$(MAKE) test
	@echo "Checks passed."

dev: check build
	./scripts/dev.sh

prefs: schemas
	@for f in prefs.js src/positionMath.js src/search/providerConfig.js src/search/queryParser.js src/preferences/*.js scripts/prefs.js; do \
		if command -v node >/dev/null 2>&1; then \
			node --input-type=module --check < "$$f" || exit 1; \
		fi; \
	done
	gjs -m scripts/prefs.js

logs:
	./scripts/logs.sh

doctor:
	./scripts/doctor.sh

help:
	@echo "Lumon — Development"
	@echo ""
	@echo "  make dev        Build and launch an isolated nested GNOME Shell"
	@echo "  make prefs      Preview the current preferences UI (in-memory settings)"
	@echo "  make logs       Follow installed GNOME Shell and GJS logs"
	@echo "  make doctor     Check development dependencies"
	@echo "  make help       Show available Makefile targets"
	@echo ""
	@echo "Build & Packaging:"
	@echo ""
	@echo "  make build      Compile GSettings schema (default target)"
	@echo "  make check      Validate metadata, schema, JS syntax, and run tests"
	@echo "  make test       Run the automated GJS test suite"
	@echo "  make pack       Build distributable zip package (excludes scripts/ and tests/)"
	@echo "  make install    Install extension to ~/.local/share/gnome-shell/extensions/$(UUID)"
	@echo "  make uninstall  Remove installed extension"
	@echo "  make enable     Enable installed extension"
	@echo "  make disable    Disable installed extension"
	@echo "  make clean      Remove compiled schema, package, and .build/"

pack: build
	rm -f $(PACKAGE)
	zip -r $(PACKAGE) \
		metadata.json \
		extension.js \
		prefs.js \
		stylesheet.css \
		src/ \
		$(ICON_FILE) \
		$(SCHEMA_DIR)/org.gnome.shell.extensions.lumon.gschema.xml \
		$(SCHEMA_DIR)/gschemas.compiled

install: build
	rm -rf $(INSTALL_DIR)
	mkdir -p $(INSTALL_DIR)/src/search $(INSTALL_DIR)/src/preferences $(INSTALL_DIR)/$(SCHEMA_DIR) $(INSTALL_DIR)/icons/hicolor/scalable/apps
	cp metadata.json extension.js prefs.js stylesheet.css $(INSTALL_DIR)/
	cp src/*.js $(INSTALL_DIR)/src/
	cp src/search/*.js $(INSTALL_DIR)/src/search/
	cp src/preferences/*.js $(INSTALL_DIR)/src/preferences/
	cp $(ICON_FILE) $(INSTALL_DIR)/$(ICON_FILE)
	cp $(SCHEMA_DIR)/org.gnome.shell.extensions.lumon.gschema.xml $(INSTALL_DIR)/$(SCHEMA_DIR)/
	cp $(SCHEMA_DIR)/gschemas.compiled $(INSTALL_DIR)/$(SCHEMA_DIR)/
	@echo "Installed $(UUID) to $(INSTALL_DIR)"

uninstall:
	rm -rf $(INSTALL_DIR)
	@echo "Removed $(INSTALL_DIR)"

enable:
	gnome-extensions enable $(UUID)

disable:
	gnome-extensions disable $(UUID)

clean:
	rm -f $(SCHEMA_DIR)/gschemas.compiled $(PACKAGE)
	rm -rf .build
