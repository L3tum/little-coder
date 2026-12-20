# Little Coder — Makefile

# Thin shortcuts over the npm scripts (single source of truth is the
# "scripts" block in package.json — if a target drifts, fix the npm
# script, not this file).

# Default target: run the full check pipeline
.PHONY: all
all: format lint typecheck typecheck-checkjs test

# ── Formatting ──────────────────────────────────────────────────────────────

.PHONY: format fmt
format fmt:
	npm run format

.PHONY: format-check
format-check:
	npm run format:check

# ── Linting ─────────────────────────────────────────────────────────────────

.PHONY: lint
lint:
	npm run lint

# Python lint (ruff, config in ruff.toml). Named lint-py, not lint:python:
# a colon in a make target name is parsed as target "lint" with
# prerequisite "python" (same reason as test-py).
.PHONY: lint-py
lint-py:
	npm run lint:python

# ── Type Checking ───────────────────────────────────────────────────────────

.PHONY: typecheck
typecheck:
	npm run typecheck

# The second typecheck gate CI runs (checkJs over _shared + webui .mjs —
# same script as npm run typecheck:checkjs / part of npm run test:all).
.PHONY: typecheck-checkjs
typecheck-checkjs:
	npm run typecheck:checkjs

# ── Testing ─────────────────────────────────────────────────────────────────

.PHONY: test
test:
	npm run test

# Python benchmark tests (optional — needs pytest + the benchmark deps).
# (Named test-py, not test:py: a colon in a make target name is parsed
# as target "test" with prerequisite "py".)
.PHONY: test-py
test-py:
	npm run test:py

# ── Clean ────────────────────────────────────────────────────────────────────

.PHONY: clean
clean:
	rm -rf node_modules

# ── Install ─────────────────────────────────────────────────────────────────

.PHONY: install
install:
	npm install

# ── Help ─────────────────────────────────────────────────────────────────────

.PHONY: help
help:
	@echo "Targets:"
	@echo "  all          Run format, lint, typecheck, typecheck-checkjs, test"
	@echo "  format/fmt   Format code with Prettier"
	@echo "  format-check Check formatting without writing (the CI gate)"
	@echo "  lint         Lint with ESLint (npm run lint; zero-warning gate)"
	@echo "  lint-py      Lint Python with Ruff (ruff.toml)"
	@echo "  typecheck    TypeScript type checking (npm run typecheck)"
	@echo "  typecheck-checkjs  checkJs gate over _shared/webui .mjs (npm run typecheck:checkjs)"
	@echo "  test         Run vitest tests"
	@echo "  test-py      Run Python benchmark tests (optional)"
	@echo "  clean        Remove node_modules"
	@echo "  install      Install dependencies"
