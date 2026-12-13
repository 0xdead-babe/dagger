#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
node_bin=$(command -v node || true)
config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
service_dir="$config_home/systemd/user"
secret_dir="$config_home/dagger"
secret_file="$secret_dir/proxy.env"
service_file="$service_dir/dagger-proxy.service"
token_file=""

if [[ $# -eq 2 && $1 == --token-file ]]; then
  token_file=$2
elif [[ $# -ne 0 ]]; then
  printf 'Usage: %s [--token-file PATH]\n' "$0" >&2
  exit 2
fi

if [[ -z $node_bin || ! -f $repo_dir/node_modules/tsx/dist/cli.mjs ]]; then
  printf 'Node.js and installed project dependencies are required. Run npm install first.\n' >&2
  exit 1
fi
if [[ $config_home != /* ]]; then
  printf 'XDG_CONFIG_HOME must be an absolute path.\n' >&2
  exit 1
fi
if ! command -v systemctl >/dev/null || ! command -v loginctl >/dev/null; then
  printf 'This installer requires systemd user services and loginctl.\n' >&2
  exit 1
fi
if [[ $repo_dir == *$'\n'* || $repo_dir == *'"'* || $repo_dir == *'%'* ||
      $node_bin == *$'\n'* || $node_bin == *'"'* || $node_bin == *'%'* ||
      $config_home == *$'\n'* || $config_home == *'"'* || $config_home == *'%'* ]]; then
  printf 'A path contains characters unsupported by this systemd installer.\n' >&2
  exit 1
fi

if [[ -n $token_file ]]; then
  token=$(<"$token_file")
else
  token=""
  if [[ -r /dev/tty ]]; then
    read -r -s -p 'Paste the Dagger pairing token (Enter to reuse existing): ' token </dev/tty || true
    printf '\n' >&2
  fi
  if [[ -z $token && -f $secret_file ]]; then
    token=$(<"$secret_file")
    token=${token#DAGGER_TOKEN=}
  fi
  if [[ -z $token ]]; then
    printf 'Provide the pairing token interactively or with --token-file PATH.\n' >&2
    exit 1
  fi
fi

if [[ ! $token =~ ^[A-Za-z0-9-]{16,}$ ]]; then
  printf 'Invalid token. Use the pairing token shown in Dagger settings.\n' >&2
  exit 1
fi

umask 077
mkdir -p -- "$service_dir" "$secret_dir"
chmod 700 -- "$secret_dir"
secret_temp=$(mktemp "$secret_dir/.proxy.env.XXXXXX")
trap 'rm -f -- "$secret_temp"' EXIT
printf 'DAGGER_TOKEN=%s\n' "$token" > "$secret_temp"
chmod 600 -- "$secret_temp"
mv -f -- "$secret_temp" "$secret_file"

cat > "$service_file" <<EOF
[Unit]
Description=Dagger bookmark disk mirror and MCP proxy

[Service]
Type=simple
WorkingDirectory=$repo_dir
Environment="XDG_CONFIG_HOME=$config_home"
EnvironmentFile=$secret_file
EnvironmentFile=-$secret_dir/mcp.env
ExecStart="$node_bin" "$repo_dir/node_modules/tsx/dist/cli.mjs" "$repo_dir/mcp-server/server.ts" --daemon
Restart=on-failure
RestartSec=5
UMask=0077
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF
chmod 644 -- "$service_file"

systemctl --user daemon-reload
systemctl --user enable dagger-proxy.service
systemctl --user restart dagger-proxy.service
if ! systemctl --user is-active --quiet dagger-proxy.service; then
  printf 'Dagger proxy did not start. Check: journalctl --user -u dagger-proxy.service -e\n' >&2
  exit 1
fi

if ! loginctl enable-linger "$(id -un)"; then
  printf 'The service is running and enabled, but lingering could not be enabled. It will start at login rather than before login.\n' >&2
fi
printf 'Dagger proxy is running. Logs: journalctl --user -u dagger-proxy.service -f\n'
