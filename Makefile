DOCKER_FLAG := $(findstring docker, $(MAKECMDGOALS))
MAKEFLAGS += --silent

# Pinned so a new upstream release can't turn CI red without a code change.
SQLC_VERSION := v1.31.1

# The server is TypeScript on Node 24 (native type stripping); there is
# no compile step. `make build` builds the dashboard, embeds it
# (scripts/porting/generate-dashboard-assets.mjs; the generated module
# is gitignored and statically imported, so typecheck and boot fail
# closed without it), then type-checks. The production Dockerfile
# runs the same dashboard build + embedding inside the image.
build:
ifeq ($(DOCKER_FLAG),docker)
	docker compose build
else
	cd apps/dashboard && npm run build
	node scripts/porting/generate-dashboard-assets.mjs
	npm run typecheck
endif

up:
ifeq ($(DOCKER_FLAG),docker)
	docker compose up -d
else
	node --watch cmd/api/main.ts
endif

down:
ifeq ($(DOCKER_FLAG),docker)
	docker compose down
else
	echo "Not applicable locally. Stop the application manually."
endif

# Regenerates internal/database/postgres/pgdb from the migrations (schema) and
# queries dirs. Run after touching any .sql file. No local install needed.
sqlc:
	go run github.com/sqlc-dev/sqlc/cmd/sqlc@$(SQLC_VERSION) generate

# Type-check plus the EE-header boundary. The Go-era staticcheck/deadcode
# jobs are gone: the Go tree no longer builds as a whole (ee originals are
# clean-room stubs) and the TypeScript compiler is the static gate.
lint:
	rc=0; \
	echo "==> typecheck"; \
	npm run typecheck || rc=1; \
	$(MAKE) lint_ee_headers || rc=1; \
	exit $$rc

# Every source file under a directory named ee/ must carry the EE license
# header. It is the only marker that travels with a file copied out of this
# repository, where GitHub advertises the whole repo as MIT. Directories are
# discovered, not listed, so a future apps/*/src/ee/ is covered on day one.
EE_HEADER := Mercure Technologies Enterprise Edition

lint_ee_headers:
	rc=0; n=0; \
	echo "==> EE license headers"; \
	for f in $$(find . -name node_modules -prune -o -path ./.git -prune -o -type f \
		\( -name '*.go' -o -name '*.ts' -o -name '*.tsx' \) -print | grep '/ee/'); do \
		n=$$((n+1)); \
		head -6 "$$f" | grep -q '$(EE_HEADER)' || { echo "    missing header: $$f"; rc=1; }; \
	done; \
	if [ $$rc -ne 0 ]; then \
		echo "==> copy the 3-line header from any file in ee/ into the files above."; \
		exit 1; \
	fi; \
	echo "==> $$n files, all carrying the EE license header"; \
	echo "==> EE files outside an ee/ directory"; \
	rc=0; \
	for f in $$(grep -rl '$(EE_HEADER)' --include='*.go' --include='*.ts' --include='*.tsx' \
		--exclude-dir=node_modules . | grep -v '/ee/'); do \
		echo "    EE header outside ee/: $$f"; rc=1; \
	done; \
	if [ $$rc -ne 0 ]; then \
		echo "==> a file that declares itself Enterprise must live under an ee/ directory."; \
		exit 1; \
	fi; \
	echo "==> none"

# The full TypeScript suite is enumerated in .github/workflows/judge.yml
# (per-directory node --test globs); locally run the entry and gostd
# suites plus typecheck, which is the fast pre-push gate.
test_app:
ifeq ($(DOCKER_FLAG),docker)
	docker compose --profile test run --rm ota-server-test
else
	node scripts/porting/generate-dashboard-assets.mjs && npm run typecheck && npm run test:gostd && npm run test:entry
endif

test_app_watch:
	find cmd config internal platform -name '*.ts' | entr -n -c $(MAKE) test_app $(DOCKER_FLAG)

.PHONY: docker lint lint_ee_headers sqlc test_app test_app_watch
