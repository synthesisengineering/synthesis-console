#!/usr/bin/env bash
#
# Install Synthesis Console as a macOS LaunchAgent so it starts on login.
#
# Creates ~/Library/LaunchAgents/org.synthesisengineering.console.plist,
# loads it into launchd, and writes logs to ~/Library/Logs/synthesis-console/.
#
# Idempotent: if already installed, the plist is regenerated and reloaded.
# Uninstall with: scripts/uninstall-autostart-macos.sh

set -euo pipefail
# bash 5.2 reads `&` in a ${var//pattern/replacement} as the matched text; xml_escape needs it literal.
shopt -u patsub_replacement 2>/dev/null || true

LABEL="org.synthesisengineering.console"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="${HOME}/Library/Logs/synthesis-console"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
BREW_PREFIX=""
case "${REPO_ROOT}" in
  */Cellar/synthesis-console/*/libexec)
    BREW_PREFIX="${REPO_ROOT%/Cellar/synthesis-console/*}"
    REPO_ROOT="${BREW_PREFIX}/opt/synthesis-console/libexec"
    ;;
esac

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: This script is for macOS. For Linux, use install-autostart-linux.sh." >&2
  exit 1
fi

find_bun() {
  local candidate
  for candidate in "${BREW_PREFIX:+${BREW_PREFIX}/opt/bun/bin/bun}" "${HOME}/.bun/bin/bun" \
      "/opt/homebrew/opt/bun/bin/bun" "/usr/local/opt/bun/bin/bun"; do
    if [[ -f "${candidate}" && -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done
  return 1
}

BUN_BIN="$(find_bun || true)"
if [[ -z "${BUN_BIN}" ]]; then
  echo "Bun is required at its Homebrew opt path or in ~/.bun/bin." >&2
  exit 1
fi

if [[ ! -d "${REPO_ROOT}/node_modules" && ! -f "${REPO_ROOT}/app/index.js" ]]; then
  echo "Error: Dependencies not installed. Run 'bun install' in ${REPO_ROOT} first." >&2
  exit 1
fi

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  printf '%s\n' "${value}"
}

"${BUN_BIN}" "${REPO_ROOT}/scripts/service-ownership.ts" check "${PLIST_PATH}"

mkdir -p "${LOG_DIR}"
mkdir -p "$(dirname "${PLIST_PATH}")"

# The Console's two synthesis overrides persist into the service only when set
# here: where the v5 runtime lives, and the Python that runs v5 skill scripts.
OVERRIDES_XML=""
for name in SYNTHESIS_HOME SYNTHESIS_PYTHON_BIN; do
  if [[ -n "${!name:-}" ]]; then
    OVERRIDES_XML+="        <key>${name}</key>"$'\n'"        <string>$(xml_escape "${!name}")</string>"$'\n'
  fi
done

REPO_ROOT_XML="$(xml_escape "${REPO_ROOT}")"
STDOUT_PATH_XML="$(xml_escape "${LOG_DIR}/stdout.log")"
STDERR_PATH_XML="$(xml_escape "${LOG_DIR}/stderr.log")"
SERVICE_PATH_XML="$(xml_escape "$(dirname "${BUN_BIN}"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")"
BUN_BIN_XML="$(xml_escape "${BUN_BIN}")"

cat > "${PLIST_PATH}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${BUN_BIN_XML}</string>
        <string>run</string>
        <string>scripts/console-cli.ts</string>
        <string>start</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${REPO_ROOT_XML}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
        <key>Crashed</key>
        <true/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>${STDOUT_PATH_XML}</string>
    <key>StandardErrorPath</key>
    <string>${STDERR_PATH_XML}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${SERVICE_PATH_XML}</string>
        <key>PYTHONDONTWRITEBYTECODE</key>
        <string>1</string>
${OVERRIDES_XML}    </dict>
    <key>ProcessType</key>
    <string>Background</string>
</dict>
</plist>
PLIST

"${BUN_BIN}" "${REPO_ROOT}/scripts/service-ownership.ts" record "${PLIST_PATH}"

echo "Wrote plist: ${PLIST_PATH}"

UID_NUM="$(id -u)"
DOMAIN="gui/${UID_NUM}"

if launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  # launchctl bootout is asynchronous; wait for the service to fully unload
  # before bootstrapping the new plist, otherwise bootstrap races and fails.
  for _ in $(seq 1 25); do
    if ! launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
fi

BOOTSTRAP_ERR="$(mktemp)"
trap 'rm -f "${BOOTSTRAP_ERR}"' EXIT
if launchctl bootstrap "${DOMAIN}" "${PLIST_PATH}" 2>"${BOOTSTRAP_ERR}"; then
  echo "Loaded via launchctl bootstrap."
else
  ERR="$(cat "${BOOTSTRAP_ERR}" 2>/dev/null || true)"
  echo "launchctl bootstrap failed: ${ERR}" >&2
  echo "Falling back to legacy launchctl load..." >&2
  launchctl load -w "${PLIST_PATH}"
  echo "Loaded via launchctl load (legacy)."
fi
rm -f "${BOOTSTRAP_ERR}"

launchctl enable "${DOMAIN}/${LABEL}" 2>/dev/null || true

# Verify the service is actually running (launchd reports state=running).
RUNNING=0
for _ in $(seq 1 25); do
  if launchctl print "${DOMAIN}/${LABEL}" 2>/dev/null | grep -qE '^\s*state = running'; then
    RUNNING=1
    break
  fi
  sleep 0.2
done
if [[ "${RUNNING}" -ne 1 ]]; then
  echo "Error: service did not reach running state. Check ${LOG_DIR}/stderr.log." >&2
  exit 1
fi

echo ""
echo "Synthesis Console is installed to start on login."
echo "  Label:   ${LABEL}"
echo "  Repo:    ${REPO_ROOT}"
echo "  Bun:     ${BUN_BIN}"
echo "  Logs:    ${LOG_DIR}/{stdout,stderr}.log"
echo ""
echo "It should already be running. Try: open http://localhost:5555"
echo "Uninstall with: ${REPO_ROOT}/scripts/uninstall-autostart-macos.sh"
