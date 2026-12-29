# Extra arguments go through ARGS, e.g. `make test-server ARGS=test/jobs.spec.ts`.
# Variables set with `?=` can be overridden from the environment.

.DEFAULT_GOAL := help

export VEKTOR_JOB_FETCH_ALLOW_PRIVATE ?= 1

ARGS ?=
DEVICE ?= iPhone 17
export INSTALL_DIR ?= /usr/local/bin

# Run from server/; variables already in the environment win over the file.
BUN_ENV := bun --env-file=../.env

IOS_APP := mobile/target/aarch64-apple-ios-sim/debug/bundle/Vektor.app
ANDROID_APK := mobile/target/aarch64-linux-android/release/bundle/Vektor.apk

.PHONY: help
help: ## List the available targets.
	@awk -F ':.*## ' '/^[a-z0-9-]+:.*## / { printf "  %-18s %s\n", $$1, $$2 }' Makefile

.PHONY: setup
setup: ## Install dependencies and build the native addons.
	bun i
	cd server && bun i
	$(MAKE) native-image native-exec native-core native-pdf

# --- Native addons (Rust → .node) for the host platform ---

PLATFORM := $(shell bun -p 'process.platform + "-" + process.arch')

IMAGE_ADDON := server/src/files/native/image-$(PLATFORM).node
PDF_ADDON := server/src/files/native/pdf-$(PLATFORM).node
EXEC_ADDON := server/src/exec/native/exec-$(PLATFORM).node
CORE_ADDON := server/src/core/native/core-$(PLATFORM).node

native_sources = $(addprefix server/native/$(1)/,Cargo.toml Cargo.lock build.rs build.ts package.json) \
	$(shell find server/native/$(1)/src -type f)

.PHONY: native-image native-pdf native-exec native-core
native-image: $(IMAGE_ADDON) ## Build the native image addon.
native-pdf: $(PDF_ADDON) ## Build the native pdf addon.
native-exec: $(EXEC_ADDON) ## Build the native JavaScript runtime.
native-core: $(CORE_ADDON) ## Build the vektor-core data-layer addon.

$(IMAGE_ADDON): $(call native_sources,image)
	cd server/native/image && bun i && bun run build

$(PDF_ADDON): $(call native_sources,pdf)
	cd server/native/pdf && bun i && bun run build

$(EXEC_ADDON): $(call native_sources,exec) jobs/Cargo.toml $(shell find jobs/src -type f)
	cd server/native/exec && bun i && bun run build

$(CORE_ADDON): $(call native_sources,core) core/Cargo.toml core/scripts/fetch-model.sh \
		$(wildcard core/licenses/*.txt) $(shell find core/src -name '*.rs')
	cd server/native/core && bun i && bun run build

# --- Cloudflare Workers (Rust → .wasm) ---

CORE_WASM := server/src/core/wasm/core_bg.wasm
PDF_WASM := server/src/services/cloudflare/wasm/pdf_bg.wasm
EXEC_WASM := server/src/services/cloudflare/wasm/exec.wasm
JOBS_WASM := server/src/services/cloudflare/wasm/jobs_bg.wasm

wasm_sources = $(addprefix server/native/$(1)/,Cargo.toml Cargo.lock build.ts) \
	server/native/build-wasm.ts $(shell find server/native/$(1)/src -name '*.rs')

jobs_sources = jobs/Cargo.toml $(shell find jobs/src -type f)

.PHONY: native-core-wasm native-pdf-wasm native-exec-wasm native-jobs-wasm
native-core-wasm: $(CORE_WASM) ## Build the vektor-core data layer for Cloudflare Workers.
native-pdf-wasm: $(PDF_WASM) ## Build the PDF reader for Cloudflare Workers.
native-exec-wasm: $(EXEC_WASM) ## Build the sandbox for scripts for Cloudflare Workers.
native-jobs-wasm: $(JOBS_WASM) ## Build the job engine for Cloudflare Workers.

$(CORE_WASM): $(call wasm_sources,core-wasm) \
		$(addprefix server/native/core/src/,calls.rs reservations.rs) \
		$(wildcard server/native/core/src/dispatch/*.rs) \
		core/Cargo.toml $(shell find core/src -name '*.rs')
	cd server/native/core-wasm && bun build.ts

$(PDF_WASM): $(call wasm_sources,pdf-wasm) server/native/pdf/src/reader.rs
	cd server/native/pdf-wasm && bun build.ts

$(EXEC_WASM): $(call wasm_sources,exec-wasm) server/native/exec/src/module.rs $(jobs_sources) \
		server/native/exec-wasm/.cargo/config.toml
	cd server/native/exec-wasm && bun build.ts

$(JOBS_WASM): $(call wasm_sources,jobs-wasm) server/native/exec/src/run.rs $(jobs_sources)
	cd server/native/jobs-wasm && bun build.ts

.PHONY: build-worker
build-worker: native-core-wasm native-pdf-wasm native-exec-wasm native-jobs-wasm ## Build the web client and the WebAssembly modules for Cloudflare Workers.
	cd server && bun ./scripts/build-web.ts
	cd server && bun ./scripts/client-manifest.ts
	cd server && bun ./scripts/worker-shell.ts
	cd server && cp src/services/cloudflare/assets/_headers src/services/cloudflare/assets/.assetsignore dist/client/

.PHONY: r2-expire
r2-expire: ## Let the R2 bucket delete resized images and what jobs cached after a while. Run once per bucket.
	cd server && bunx wrangler r2 bucket lifecycle add vektor expire-transforms transforms/ --expire-days 90
	cd server && bunx wrangler r2 bucket lifecycle add vektor expire-job-cache job-cache/ --expire-days 30

.PHONY: deploy-worker
deploy-worker: build-worker ## Deploy the server to Cloudflare, after bringing the tables in D1 up to date.
	cd server && bunx wrangler d1 migrations apply DB --remote
	cd server && bunx wrangler deploy

.PHONY: dev-worker
dev-worker: build-worker ## Run the server as a Cloudflare Worker on the local runtime, without sign-in.
	cd server && bunx wrangler d1 migrations apply DB --local
	cd server && bunx wrangler dev --local --var VEKTOR_NO_AUTH:1 --var AUTH_SECRET:local-development

# --- App ---

.PHONY: dev
dev: export DEV ?= true
dev: export HOST ?= 0.0.0.0
dev: export VEKTOR_SITE_URL ?= http://127.0.0.1:4321
dev: export VEKTOR_API_URL ?= http://127.0.0.1:4321
dev: export VEKTOR_COLLABORATION_HOST ?= 127.0.0.1:4321
dev: export VEKTOR_NO_AUTH ?= 1
# One server for the API, the pages and Vite's dev middleware.
dev: setup ## Start the dev server on :4321, logging to dev.log.
	cd server && trap 'rm ../dev.log' EXIT && trap 'exit 130' INT TERM && \
		$(BUN_ENV) --watch ./src/server.ts --port 4321 2>&1 | tee ../dev.log

.PHONY: preview
preview: export HOST ?= 0.0.0.0
preview: setup ## Compile the binary and serve it with .env.preview.
	$(MAKE) compile
	cd server && bun --env-file=../.env.preview exec './vektor serve'

.PHONY: build
build: setup ## Build the web client.
	cd server && $(BUN_ENV) ./scripts/build-web.ts

.PHONY: compile
compile: native-image native-exec native-core ## Compile the full app with server into a single executable.
	cd server && $(BUN_ENV) ./scripts/build-web.ts
	cd server && $(BUN_ENV) ./build.ts

.PHONY: install
install: compile ## Compile the binary and install it to INSTALL_DIR (defaults to /usr/local/bin).
	if [ -w "$$INSTALL_DIR" ]; then \
		install -m 755 server/vektor "$$INSTALL_DIR/vektor"; \
	else \
		sudo install -m 755 server/vektor "$$INSTALL_DIR/vektor"; \
	fi

.PHONY: start
start: export VEKTOR_SITE_URL ?= http://127.0.0.1:8080
start: export VEKTOR_API_URL ?= http://127.0.0.1:8080
start: export VEKTOR_COLLABORATION_HOST ?= 127.0.0.1:8080
start: ## Start the compiled binary with the current runtime environment.
	cd server && $(BUN_ENV) exec './vektor serve --no-auth'

.PHONY: release
release: check ## Bump the app patch version, commit it, and push the next date-based release tag.
	bash server/scripts/release.sh

# --- Desktop and mobile apps, against VEKTOR_URL (defaults to the dev server) ---

app mobile-dev ios-build android-build: export VEKTOR_URL ?= http://127.0.0.1:4321

DESKTOP_BUNDLE := target/debug/Vektor.app

# The server the desktop app runs for the spaces on this Mac; `make compile` brings it up to date.
server/vektor:
	$(MAKE) compile

.PHONY: app
app: server/vektor ## Run the native desktop app.
# A RUSTUP_TOOLCHAIN override would beat rust-toolchain.toml.
	cd desktop && env -u RUSTUP_TOOLCHAIN cargo build
# macOS only shows the icon and name for a binary launched from inside a bundle.
	cd desktop && mkdir -p $(DESKTOP_BUNDLE)/Contents/MacOS $(DESKTOP_BUNDLE)/Contents/Resources
	cd desktop && cp Info.plist $(DESKTOP_BUNDLE)/Contents/
	cd desktop && cp assets/AppIcon.icns $(DESKTOP_BUNDLE)/Contents/Resources/
	cd desktop && cp target/debug/vektor-app $(DESKTOP_BUNDLE)/Contents/MacOS/
# Cloned rather than copied, as it is large.
	cd desktop && rm -f $(DESKTOP_BUNDLE)/Contents/MacOS/vektor && cp -c ../server/vektor $(DESKTOP_BUNDLE)/Contents/MacOS/
# Launch Services caches a bundle's icon; a newer mtime plus re-registering refreshes it.
	cd desktop && touch $(DESKTOP_BUNDLE)
	/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f desktop/$(DESKTOP_BUNDLE)
	cd desktop && ./$(DESKTOP_BUNDLE)/Contents/MacOS/vektor-app

.PHONY: mobile-dev
mobile-dev: ## Run the mobile app in a phone-sized desktop window.
# A RUSTUP_TOOLCHAIN override would beat rust-toolchain.toml.
	cd mobile && env -u RUSTUP_TOOLCHAIN cargo run

.PHONY: ios-build
ios-build: ## Build the iOS simulator bundle.
	bash mobile/scripts/bundle-ios.sh

.PHONY: ios-sim
ios-sim: ios-build ## Build, install and launch on an iOS simulator (DEVICE="iPad Pro 13-inch (M5)" to pick one).
	xcrun simctl bootstatus "$(DEVICE)" -b
	open "$$(xcode-select -p)/../Applications/DeviceHub.app"
	xcrun simctl install "$(DEVICE)" $(IOS_APP)
	xcrun simctl launch --console-pty --terminate-running-process "$(DEVICE)" de.vektor.app

.PHONY: android-build
android-build: ## Build the Android APK.
	bash mobile/scripts/bundle-android.sh --release

.PHONY: android-run
android-run: android-build ## Build, install and launch on the connected Android device or emulator, then follow its log.
	adb install -r $(ANDROID_APK)
# The device's 127.0.0.1:4321 is the dev server on this machine.
	adb reverse tcp:4321 tcp:4321
	adb shell am start -S -n de.vektor.app/.VektorActivity
	adb logcat -v brief -s vektor:I

# --- Checks ---

.PHONY: check
check: check-tsc check-biome ## Typecheck and lint the project.

.PHONY: check-tsc
check-tsc:
	@cd server && TSC_OUT=$$(../node_modules/.bin/tsc --noEmit --pretty false 2>&1 | awk ' \
		/^[^[:space:]].*\([0-9]+,[0-9]+\): / { skip = ($$0 ~ /node_modules/) ? 1 : 0 } \
		!skip { print } \
	'); \
	echo "== tsc =="; \
	printf '%s\n' "$$TSC_OUT"; \
	[ -z "$$TSC_OUT" ]

.PHONY: check-biome
check-biome: ## Lint with biome.
	@echo "== biome =="
	cd server && bunx biome check --diagnostic-level=error $(ARGS)

.PHONY: styles-audit
styles-audit: ## Report palette steps, hex colours and hard-coded shadows outside the design tokens.
	cd server && bun scripts/check-styles.ts $(ARGS)

# --- Tests ---

.PHONY: test
test: ## Every test suite in the repo, one after the other. Stops at the first that fails.
	$(MAKE) test-crates
	$(MAKE) test-agent
	$(MAKE) test-api
	$(MAKE) test-server
	$(MAKE) test-frontend
	$(MAKE) test-e2e

.PHONY: test-crates
test-crates: ## The Rust crates that have tests (core, jobs, desktop/lfs).
	core/scripts/fetch-model.sh
	cd core && cargo test --features local-embeddings
	cd jobs && cargo test

.PHONY: test-agent
test-agent: ## The agent library, against a fake model server.
	cd packages/agent && bun i && bun run test

.PHONY: test-api
test-api: ## The API client package.
	cd packages/api && bun i && bun run test

test-server test-s3: export VEKTOR_TEST_S3_BUCKET ?= vektor-test
test-server test-s3: export VEKTOR_TEST_S3_ACCESS_KEY_ID ?= vektor
test-server test-s3: export VEKTOR_TEST_S3_SECRET_ACCESS_KEY ?= vektorsecret
test-server test-s3 test-wiki-roles: export NODE_ENV = test

.PHONY: test-server
test-server: export VEKTOR_JOB_FETCH_ALLOW_PRIVATE = 0
# No extension store under test. The registry is a real outbound host, and
# the route-access matrix in particular has no business reaching one — an
# unreachable network would otherwise turn access cells into 5xx.
test-server: export VEKTOR_MARKETPLACE_URL =
# Never the real model from .env: specs that need one start a fake and
# name it themselves.
test-server: export VEKTOR_AI_PROVIDER =
test-server: export VEKTOR_IMAGE_PROVIDER =
test-server: native-image native-exec native-core native-pdf ## Server suite (Vitest). Each spec starts its own server from source.
	cd server && $(BUN_ENV) exec 'bunx --bun vitest run --project server $(ARGS)'

.PHONY: s3-up
# `make test-server ARGS=test/s3-storage.spec.ts` skips without it.
s3-up: ## RustFS (S3-compatible) on :9010 for the S3 storage suite, with the test bucket created.
	docker rm -f vektor-rustfs 2>/dev/null || true
	docker run -d --name vektor-rustfs -p 9010:9000 \
		-e RUSTFS_ACCESS_KEY=vektor -e RUSTFS_SECRET_KEY=vektorsecret \
		rustfs/rustfs:latest
	until curl -s -o /dev/null http://127.0.0.1:9010/; do sleep 0.2; done
# RustFS does not create a bucket on first write, and Bun's S3 client
# cannot sign a bucket-level request.
	curl -sf -X PUT http://127.0.0.1:9010/vektor-test \
		--aws-sigv4 "aws:amz:us-east-1:s3" --user "vektor:vektorsecret"

.PHONY: s3-down
s3-down: ## Stop the RustFS started by s3-up.
	docker rm -f vektor-rustfs

.PHONY: test-s3
test-s3: export VEKTOR_TEST_S3_ENDPOINT ?= http://127.0.0.1:9010
test-s3: ## The S3 storage suite against the RustFS started by `make s3-up`.
	cd server && bunx --bun vitest run --project server test/s3-storage.spec.ts

.PHONY: test-frontend
# `--bun` matters: without it bunx starts vitest on Node, and the server
# project loses the Bun global it needs to spawn the app.
test-frontend: ## Frontend component suite (Vitest + happy-dom). No server needed.
	cd server && bunx --bun vitest run --project frontend $(ARGS)

.PHONY: test-wiki-roles
test-wiki-roles: ## Independent acceptance suite for SV_Wiki-Testfaelle_Rollen_2026-08-fk.pptx.
	cd server && $(BUN_ENV) exec 'bunx --bun vitest run --project server test/wiki-roles.acceptance.spec.ts'
	cd server && $(BUN_ENV) exec 'bunx --bun vitest run --project frontend test/wiki-roles.acceptance.vitest.ts'

.PHONY: test-e2e
# Builds the client, boots a disposable in-memory server, seeds it, and drives a real
# browser. Covers what happy-dom cannot — the canvas custom element above all.
test-e2e: ## Browser tests (Playwright).
	cd server && bun ./test/e2e/run.ts $(ARGS)

.PHONY: record-onboarding
# Builds the client, boots a disposable in-memory server, seeds a space and drives the
# real sidebar. Run it after the document tree changes appearance.
record-onboarding: ## Re-film the onboarding tour's clips into public/onboarding. Needs ffmpeg.
	cd server && bun ./scripts/record-onboarding.ts $(ARGS)
