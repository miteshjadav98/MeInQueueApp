#!/usr/bin/env bash
set -euo pipefail
tools_dir=$(mktemp -d)
trap 'rm -rf "$tools_dir"' EXIT
npm install --prefix "$tools_dir" --ignore-scripts --no-audit --no-fund playwright-core@1.65.1
NODE_PATH="$tools_dir/node_modules" node --test test/copy-code.browser.js
