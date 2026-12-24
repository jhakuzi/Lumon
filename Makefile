UUID = lumon@jhakuzi
INSTALL_DIR = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
SCHEMA_DIR = schemas
PACKAGE = $(UUID).shell-extension.zip
JS_FILES = extension.js prefs.js src/positioning.js src/keybindings.js src/overlay.js src/resultList.js src/preferences/generalPage.js src/preferences/shortcutUtils.js src/preferences/shortcutDialog.js src/search/activation.js src/search/reconciler.js src/search/viewportMath.js src/search/presentationController.js src/search/scrollbarController.js src/search/appSearchProvider.js src/search/remoteSearchProvider.js src/search/providerRegistry.js src/search/searchController.js

.PHONY: all schemas build test check pack install uninstall enable disable clean

all: build

schemas:
	glib-compile-schemas $(SCHEMA_DIR)

build: schemas

test: schemas
	gjs -m tests/run_tests.js

check:
	python3 -c 'import json; json.load(open("metadata.json", encoding="utf-8"))'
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

pack: build
	rm -f $(PACKAGE)
	zip -r $(PACKAGE) \
		metadata.json \
		extension.js \
		prefs.js \
		stylesheet.css \
		src/ \
		$(SCHEMA_DIR)/org.gnome.shell.extensions.lumon.gschema.xml \
		$(SCHEMA_DIR)/gschemas.compiled

install: build
	rm -rf $(INSTALL_DIR)
	mkdir -p $(INSTALL_DIR)/src/search $(INSTALL_DIR)/src/preferences $(INSTALL_DIR)/$(SCHEMA_DIR)
	cp metadata.json extension.js prefs.js stylesheet.css $(INSTALL_DIR)/
	cp src/*.js $(INSTALL_DIR)/src/
	cp src/search/*.js $(INSTALL_DIR)/src/search/
	cp src/preferences/*.js $(INSTALL_DIR)/src/preferences/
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
