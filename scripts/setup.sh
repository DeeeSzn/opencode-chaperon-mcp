#!/usr/bin/env bash
set -euo pipefail

trap 'printf "Setup failed at line %s. Resolve the error above and rerun setup.\n" "$LINENO" >&2' ERR

if [[ $# -ne 0 ]]; then
  printf 'Usage: bash scripts/setup.sh\n' >&2
  exit 1
fi

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

for command in node npm opencode; do
  if ! command -v "$command" >/dev/null 2>&1; then
    printf 'Missing required command: %s\n' "$command" >&2
    printf 'See requirements.md for installation instructions, then rerun setup.\n' >&2
    exit 1
  fi
done

node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [[ ! "$node_major" =~ ^[0-9]+$ ]] || (( node_major < 24 )); then
  printf 'Node.js 24 or later is required. See requirements.md.\n' >&2
  exit 1
fi

opencode_version="$(opencode --version)"
if [[ "$opencode_version" != "1.18.34" ]]; then
  printf 'OpenCode 1.18.34 is required; found %s. Setup will not downgrade it automatically.\n' "$opencode_version" >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  printf 'Warning: Git is missing. Install it before using code-mode tasks.\n' >&2
fi

printf 'Installing locked project dependencies...\n'
npm ci --include=dev
printf 'Building the supervisor...\n'
npm run build

config="${SWARM_CONFIG:-swarm.config.json}"
if [[ -f "$config" ]]; then
  printf 'Keeping existing configuration: %s\n' "$config"
elif [[ -e "$config" || -L "$config" ]]; then
  printf 'Configuration path is not a regular file: %s\n' "$config" >&2
  exit 1
else
  node dist/src/cli.js init
fi

printf '\nSetup complete. No services or model calls were started.\n'
printf 'Review approved roots and model routing (auto or explicit) in: %s\n' "$config"
printf 'Then run npm run runtime and npm start in separate terminals.\n'
printf 'See requirements.md for the OpenCode CLI connection commands.\n'
