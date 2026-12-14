makefile_dir := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))

.PHONY: help install build start start-with-permission-approvals configure-auto-start remove-auto-start typecheck lint test check

help:
	@printf '%s\n' \
		'Local development (Node.js 22.18+ and npm)' \
		'  make install    Install locked dependencies with npm ci' \
		'  make build      Build the dashboard UI into dist/web' \
		'  make start      Start the dashboard (build first; requires local OpenCode)' \
		'  make start-with-permission-approvals  Start the dashboard with manual permission approvals enabled' \
		'  make configure-auto-start  Set up the macOS login agent (build first; optional NODE_BIN=/absolute/path)' \
		'  make remove-auto-start  Unload and remove the macOS login agent' \
		'  make typecheck  Check TypeScript types' \
		'  make lint       Run ESLint' \
		'  make test       Run the test suite' \
		'  make check      Run typecheck, lint, tests, and build'

install:
	npm ci

build:
	npm run build

start:
	npm start

start-with-permission-approvals:
	DASHBOARD_PERMISSION_REPLIES=1 npm start

configure-auto-start:
	@/bin/bash "$(makefile_dir)scripts/configure-auto-start.sh"

remove-auto-start:
	@/bin/bash "$(makefile_dir)scripts/remove-auto-start.sh"

typecheck:
	npm run typecheck

lint:
	npm run lint

test:
	npm test

check: typecheck lint test build
