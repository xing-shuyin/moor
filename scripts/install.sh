#!/bin/sh
# Moor installer for macOS and Linux.
# Downloads a prebuilt Node SEA single binary, registers a background service
# and installs a `moorctl` helper (start / stop / restart / status / uninstall).
#
# Usage (remote):
#   curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh -s -- --port 6767
#
# Uninstall:
#   ~/.moor/bin/moorctl uninstall            # stop service and remove service entry (keep data)
#   ~/.moor/bin/moorctl uninstall --purge    # also delete ~/.moor (data, plugins, logs)
set -eu

REPO_URL="${MOOR_RELEASE_URL:-https://github.com/xing-shuyin/moor/releases/latest/download}"
BASE_DIR="${MOOR_HOME:-$HOME/.moor}"
DATA_DIR=""
PLUGINS_DIR=""
PORT="8787"
HOST="127.0.0.1"
WORKSPACE="${MOOR_WORKSPACE:-$HOME}"
FROM_BINARY=""
INSTALL_PTY=1
INSTALL_MAGPIE=1
SKIP_SERVICE=0

usage() {
	cat <<'EOF'
Usage: install.sh [options]
  --dir <path>         Install root directory (default: ~/.moor)
  --data-dir <path>    Data directory (default: <dir>/data)
  --plugins-dir <path> Plugin directory (default: <dir>/plugins)
  --port <n>           Listen port (default: 8787)
  --host <addr>        Listen host (default: 127.0.0.1)
  --workspace <dir>    Default workspace directory (default: $HOME)
  --from <binary>      Install from a local binary instead of downloading
  --no-pty             Skip pre-installing node-pty into runtime (local PTY disabled)
  --no-magpie          Skip magpie detection / automatic installation prompt
  --no-service         Install binary and config without starting a system service
  -h, --help           Show this help

Environment overrides:
  MOOR_RELEASE_URL     Base URL of release artifacts (default: GitHub releases URL)
  MOOR_HOME            Same as --dir
EOF
}

while [ $# -gt 0 ]; do
	case "$1" in
		--dir) BASE_DIR="$2"; shift 2 ;;
		--data-dir) DATA_DIR="$2"; shift 2 ;;
		--plugins-dir) PLUGINS_DIR="$2"; shift 2 ;;
		--port) PORT="$2"; shift 2 ;;
		--host) HOST="$2"; shift 2 ;;
		--workspace) WORKSPACE="$2"; shift 2 ;;
		--from) FROM_BINARY="$2"; shift 2 ;;
		--no-pty) INSTALL_PTY=0; shift ;;
		--no-magpie) INSTALL_MAGPIE=0; shift ;;
		--no-service) SKIP_SERVICE=1; shift ;;
		-h|--help) usage; exit 0 ;;
		*) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
	esac
done

expand_home() {
	case "$1" in
		~/*) printf '%s/%s\n' "$HOME" "${1#~/}" ;;
		*) printf '%s\n' "$1" ;;
	esac
}

abspath() {
	case "$1" in
		/*) printf '%s\n' "$1" ;;
		*) printf '%s/%s\n' "$(pwd)" "$1" ;;
	esac
}

BASE_DIR=$(abspath "$(expand_home "$BASE_DIR")")
[ -n "$DATA_DIR" ] || DATA_DIR="$BASE_DIR/data"
[ -n "$PLUGINS_DIR" ] || PLUGINS_DIR="$BASE_DIR/plugins"
DATA_DIR=$(abspath "$(expand_home "$DATA_DIR")")
PLUGINS_DIR=$(abspath "$(expand_home "$PLUGINS_DIR")")
WORKSPACE=$(abspath "$(expand_home "$WORKSPACE")")

BIN_DIR="$BASE_DIR/bin"
RUNTIME_DIR="$BASE_DIR/runtime"
LOG_DIR="$BASE_DIR/logs"
mkdir -p "$BIN_DIR" "$DATA_DIR" "$PLUGINS_DIR" "$RUNTIME_DIR" "$LOG_DIR"
chmod 700 "$DATA_DIR" "$RUNTIME_DIR" 2>/dev/null || true

OS=$(uname -s)
ARCH=$(uname -m)
case "$OS" in
	Darwin) PLATFORM="darwin" ;;
	Linux) PLATFORM="linux" ;;
	*) echo "Unsupported OS: $OS (only macOS and Linux are supported by this installer)" >&2; exit 1 ;;
esac
case "$ARCH" in
	x86_64|amd64) ARCH_TAG="x64" ;;
	arm64|aarch64) ARCH_TAG="arm64" ;;
	*) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

if [ "$PLATFORM" = "linux" ] && ldd --version 2>&1 | grep -qi musl; then
	echo "[install] Note: musl system detected; prebuilt binary requires glibc (musl builds may be published separately)." >&2
fi

TARGET="$BIN_DIR/moor"
# Stop old instance AND unload launchd service BEFORE overwriting/signing the binary.
# (Must not rely on $BIN_DIR/moorctl: older releases did not ship it, and codesigning a running
# binary on macOS causes the kernel to SIGKILL it on launch.)
if [ "$PLATFORM" = "darwin" ]; then
	UID_NUM=$(id -u)
	launchctl bootout "gui/$UID_NUM/com.moor.server" >/dev/null 2>&1 || true
	[ -f "$HOME/Library/LaunchAgents/com.moor.server.plist" ] && \
		launchctl unload "$HOME/Library/LaunchAgents/com.moor.server.plist" >/dev/null 2>&1 || true
elif command -v systemctl >/dev/null 2>&1 && [ -f "$HOME/.config/systemd/user/moor.service" ]; then
	systemctl --user stop moor >/dev/null 2>&1 || true
fi
if [ -f "$BIN_DIR/moorctl" ]; then
	"$BIN_DIR/moorctl" stop >/dev/null 2>&1 || true
fi
pkill -f "$TARGET start" >/dev/null 2>&1 || true

if [ -n "$FROM_BINARY" ]; then
	echo "[install] Copying local binary: $FROM_BINARY -> $TARGET"
	cp "$FROM_BINARY" "$TARGET.tmp"
	chmod 755 "$TARGET.tmp"
	mv -f "$TARGET.tmp" "$TARGET"
else
	BARE_NAME="moor-${PLATFORM}-${ARCH_TAG}"
	ARCHIVE_NAME="${BARE_NAME}.tar.gz"
	URL="$REPO_URL/$ARCHIVE_NAME"
	DOWNLOAD_FILE="$BASE_DIR/download.pkg.tmp"
	echo "[install] Downloading $URL ..."
	if command -v curl >/dev/null 2>&1; then
		if ! curl -fSL --retry 5 --retry-all-errors --retry-delay 2 -o "$DOWNLOAD_FILE" "$URL"; then
			echo "[install] Archive not found, falling back to uncompressed binary $BARE_NAME ..."
			ARCHIVE_NAME="$BARE_NAME"
			URL="$REPO_URL/$ARCHIVE_NAME"
			curl -fSL --retry 3 -o "$DOWNLOAD_FILE" "$URL"
		fi
	else
		if ! wget -O "$DOWNLOAD_FILE" "$URL"; then
			ARCHIVE_NAME="$BARE_NAME"
			wget -O "$DOWNLOAD_FILE" "$REPO_URL/$ARCHIVE_NAME"
		fi
	fi
	if command -v curl >/dev/null 2>&1 && curl -fsSL -o "$BASE_DIR/SHA256SUMS.tmp" "$REPO_URL/SHA256SUMS" 2>/dev/null; then
		EXPECTED=$(grep "  ${ARCHIVE_NAME}\$" "$BASE_DIR/SHA256SUMS.tmp" | awk '{print $1}' | head -n 1)
		if [ -n "$EXPECTED" ]; then
			if command -v shasum >/dev/null 2>&1; then
				ACTUAL=$(shasum -a 256 "$DOWNLOAD_FILE" | awk '{print $1}')
			else
				ACTUAL=$(sha256sum "$DOWNLOAD_FILE" | awk '{print $1}')
			fi
			if [ "$EXPECTED" != "$ACTUAL" ]; then
				rm -f "$DOWNLOAD_FILE" "$BASE_DIR/SHA256SUMS.tmp"
				echo "[install] SHA256 mismatch! Expected $EXPECTED, got $ACTUAL" >&2
				exit 1
			fi
		fi
		rm -f "$BASE_DIR/SHA256SUMS.tmp"
	fi

	if [ "$ARCHIVE_NAME" != "$BARE_NAME" ]; then
		EXTRACT_DIR="$BASE_DIR/.extract.tmp"
		rm -rf "$EXTRACT_DIR"
		mkdir -p "$EXTRACT_DIR"
		(cd "$EXTRACT_DIR" && tar -xzf ../download.pkg.tmp)
		rm -f "$DOWNLOAD_FILE"
		BIN_IN_ARCHIVE="$EXTRACT_DIR/$BARE_NAME"
		if [ ! -f "$BIN_IN_ARCHIVE" ]; then
			rm -rf "$EXTRACT_DIR"
			echo "[install] Archive did not contain expected binary $BARE_NAME" >&2
			exit 1
		fi
		chmod 755 "$BIN_IN_ARCHIVE"
		mv -f "$BIN_IN_ARCHIVE" "$TARGET"
		rm -rf "$EXTRACT_DIR"
	else
		chmod 755 "$DOWNLOAD_FILE"
		mv -f "$DOWNLOAD_FILE" "$TARGET"
	fi

	if [ "$PLATFORM" = "darwin" ] && command -v codesign >/dev/null 2>&1; then
		# Clear quarantine attribute if present, then ad-hoc re-sign after SEA blob injection.
		xattr -dr com.apple.quarantine "$TARGET" >/dev/null 2>&1 || true
		codesign --sign - --force "$TARGET" >/dev/null 2>&1 || true
	fi
fi

# Smoke-test the binary before registering a service (use isolated data dir, surface real errors).
SMOKE_OUT=$(APP_DATA_DIR="$BASE_DIR/.smoke-data" APP_PORT=0 "$TARGET" --version 2>&1) || {
	RC=$?
	echo "[install] ERROR: installed binary failed smoke test (exit $RC): $TARGET" >&2
	echo "$SMOKE_OUT" >&2
	echo "[install] Try running manually: codesign --sign - --force $TARGET && $TARGET --version" >&2
	exit 1
}
rm -rf "$BASE_DIR/.smoke-data"

if [ "$INSTALL_PTY" = "1" ] && command -v npm >/dev/null 2>&1; then
	echo "[install] Installing optional local terminal module (node-pty)..."
	(cd "$RUNTIME_DIR" && npm install --no-save --omit=dev --no-audit --no-fund node-pty >/dev/null 2>&1) || \
		echo "[install] Warning: node-pty install skipped/failed (local PTY may be unavailable)."
fi

ENV_FILE="$BASE_DIR/env"
cat > "$ENV_FILE" <<EOF
APP_DATA_DIR=$DATA_DIR
APP_PLUGINS_DIR=$PLUGINS_DIR
APP_PORT=$PORT
APP_HOST=$HOST
APP_WORKSPACE=$WORKSPACE
MOOR_RUNTIME_DIR=$RUNTIME_DIR
MOOR_NODE_BIN=${NODE_BIN:-node}
PATH=/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH
EOF
chmod 600 "$ENV_FILE"

# Locate or install magpie (model gateway). Non-fatal if skipped or offline.
find_magpie() {
	if [ -n "${MAGPIE_BIN:-}" ] && [ -x "${MAGPIE_BIN}" ]; then echo "$MAGPIE_BIN"; return 0; fi
	for p in "$HOME/.local/bin/magpie" "$HOME/.config/magpie/bin/magpie" "/opt/homebrew/bin/magpie" "/usr/local/bin/magpie" "$(command -v magpie 2>/dev/null || true)"; do
		if [ -n "$p" ] && [ -x "$p" ]; then echo "$p"; return 0; fi
	done
	return 1
}

if [ "$INSTALL_MAGPIE" = "1" ]; then
	MAGPIE_PATH=$(find_magpie || true)
	if [ -n "$MAGPIE_PATH" ]; then
		echo "[install] magpie found: $MAGPIE_PATH"
	else
		echo "[install] magpie (model gateway) was NOT found on this machine."
		if command -v curl >/dev/null 2>&1; then
			MAGPIE_YES="${MOOR_INSTALL_MAGPIE:-}"
			if [ -z "$MAGPIE_YES" ] && [ -t 0 ]; then
				printf "Install magpie now from https://usemagpie.ai/install.sh? [y/N] "
				read ans || ans=""
				case "$ans" in y|Y|yes|YES) MAGPIE_YES=1 ;; esac
			fi
			if [ "$MAGPIE_YES" = "1" ]; then
				if curl -fsSL https://usemagpie.ai/install.sh | sh >/dev/null 2>&1; then
					MAGPIE_PATH=$(find_magpie || true)
					[ -n "$MAGPIE_PATH" ] && echo "[install] magpie installed: $MAGPIE_PATH" || echo "[install] Warning: magpie installer finished but binary not found in standard paths."
				else
					echo "[install] Warning: magpie automatic install failed (network?). Install manually later: curl -fsSL https://usemagpie.ai/install.sh | sh"
				fi
			else
				echo "[install] Skipped magpie install. Later you can install it with: curl -fsSL https://usemagpie.ai/install.sh | sh"
			fi
		fi
	fi
fi

echo "[install] Data dir:    $DATA_DIR"
echo "[install] Plugins dir: $PLUGINS_DIR"

if [ "$SKIP_SERVICE" = "1" ]; then
	# Still write moorctl so start/stop/status/uninstall work in --no-service mode.
	:
else
	LABEL="com.moor.server"
	if [ "$PLATFORM" = "darwin" ]; then
		PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
		mkdir -p "$HOME/Library/LaunchAgents"
		cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$TARGET</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key><string>$BASE_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>APP_DATA_DIR</key><string>$DATA_DIR</string>
    <key>APP_PLUGINS_DIR</key><string>$PLUGINS_DIR</string>
    <key>APP_PORT</key><string>$PORT</string>
    <key>APP_HOST</key><string>$HOST</string>
    <key>APP_WORKSPACE</key><string>$WORKSPACE</string>
    <key>MOOR_RUNTIME_DIR</key><string>$RUNTIME_DIR</string>
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/server.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/server-error.log</string>
</dict>
</plist>
EOF
	fi
fi

# Write moorctl management script (self-contained POSIX sh).
CTL="$BIN_DIR/moorctl"
cat > "$CTL" <<EOF
#!/bin/sh
# Generated by Moor installer. Manage the Moor background service.
set -eu
BASE_DIR="$BASE_DIR"
TARGET="$TARGET"
ENV_FILE="$BASE_DIR/env"
DATA_DIR="$DATA_DIR"
HOST="$HOST"
PORT="$PORT"
LOG_DIR="$LOG_DIR"
PLIST="$HOME/Library/LaunchAgents/com.moor.server.plist"
UNIT="$HOME/.config/systemd/user/moor.service"
PID_FILE="$BASE_DIR/moor.pid"
LABEL="com.moor.server"

load_env() {
	set -a
	# shellcheck disable=SC1091
	[ -f "\$ENV_FILE" ] && . "\$ENV_FILE"
	set +a
}

health_ok() {
	command -v curl >/dev/null 2>&1 && curl -fsS --max-time 3 "http://\$HOST:\$PORT/api/health" >/dev/null 2>&1
}

is_service_managed() {
	if [ "$PLATFORM" = "darwin" ]; then
		[ -f "\$PLIST" ] && launchctl print "gui/\$(id -u)/\$LABEL" >/dev/null 2>&1
	elif [ -f "\$UNIT" ] && command -v systemctl >/dev/null 2>&1; then
		systemctl --user is-active --quiet moor 2>/dev/null
	else
		return 1
	fi
}

do_start() {
	load_env
	if health_ok; then
		echo "[moor] already running: http://\$HOST:\$PORT"
		return 0
	fi
	if [ "$PLATFORM" = "darwin" ] && [ -f "\$PLIST" ]; then
		launchctl bootout "gui/\$(id -u)/\$LABEL" >/dev/null 2>&1 || true
		if ! launchctl bootstrap "gui/\$(id -u)" "\$PLIST" >/dev/null 2>&1; then
			launchctl load -w "\$PLIST" 2>/dev/null || true
		fi
	elif [ "$PLATFORM" = "linux" ] && [ -f "\$UNIT" ] && command -v systemctl >/dev/null 2>&1; then
		systemctl --user start moor || nohup_fallback
	else
		nohup_fallback
	fi
	wait_health
}

nohup_fallback() {
	(
		cd "$BASE_DIR"
		nohup "\$TARGET" start >>"\$LOG_DIR/server.log" 2>>"\$LOG_DIR/server-error.log" &
		echo \$! > "\$PID_FILE"
	)
}

wait_health() {
	i=0
	while [ \$i -lt 40 ]; do
		if health_ok; then
			echo "[moor] running at http://\$HOST:\$PORT"
			return 0
		fi
		i=\$((i + 1))
		sleep 0.25
	done
	echo "[moor] ERROR: service did not become healthy on http://\$HOST:\$PORT within 10s." >&2
	echo "[moor] Check logs:" >&2
	tail -n 20 "\$LOG_DIR/server.log" "\$LOG_DIR/server-error.log" 2>/dev/null >&2 || true
	return 1
}

do_stop() {
	load_env
	if [ "$PLATFORM" = "darwin" ] && [ -f "\$PLIST" ]; then
		launchctl bootout "gui/\$(id -u)/\$LABEL" >/dev/null 2>&1 || launchctl unload "\$PLIST" >/dev/null 2>&1 || true
	fi
	if [ "$PLATFORM" = "linux" ] && [ -f "\$UNIT" ] && command -v systemctl >/dev/null 2>&1; then
		systemctl --user stop moor >/dev/null 2>&1 || true
	fi
	# Also stop any direct/nohup process tracked by data-dir lock.
	"\$TARGET" stop --data-dir "\$DATA_DIR" || true
	if [ -f "\$PID_FILE" ]; then
		PID=\$(cat "\$PID_FILE" 2>/dev/null || true)
		[ -n "\$PID" ] && kill "\$PID" 2>/dev/null || true
		rm -f "\$PID_FILE"
	fi
}

do_status() {
	load_env
	if health_ok; then
		echo "[moor] running: http://\$HOST:\$PORT"
		curl -fsS "http://\$HOST:\$PORT/api/health"; echo
		return 0
	fi
	echo "[moor] not healthy on http://\$HOST:\$PORT"
	return 1
}

do_uninstall() {
	PURGE=0
	[ "\${1:-}" = "--purge" ] && PURGE=1
	do_stop
	if [ "$PLATFORM" = "darwin" ]; then
		rm -f "\$PLIST"
	elif [ -f "\$UNIT" ]; then
		systemctl --user disable moor >/dev/null 2>&1 || true
		rm -f "\$UNIT"
		systemctl --user daemon-reload >/dev/null 2>&1 || true
	fi
	if [ "\$PURGE" = "1" ]; then
		rm -rf "$BASE_DIR"
		echo "[moor] Uninstalled and removed $BASE_DIR"
	else
		echo "[moor] Service removed. Data/config kept in $BASE_DIR (run with --purge to delete everything)."
	fi
}

case "\${1:-}" in
	start) do_start ;;
	stop) do_stop ;;
	restart) do_stop; do_start ;;
	status) do_status ;;
	uninstall) shift; do_uninstall "\${1:-}" ;;
	*) echo "Usage: moorctl {start|stop|restart|status|uninstall [--purge]}" >&2; exit 2 ;;
esac
EOF
chmod 755 "$CTL"

# Also expose `moor` CLI on PATH via ~/.local/bin symlink if user local bin exists/standard.
mkdir -p "$HOME/.local/bin"
ln -sf "$CTL" "$HOME/.local/bin/moorctl" 2>/dev/null || true
ln -sf "$TARGET" "$HOME/.local/bin/moor" 2>/dev/null || true

echo "[install] Management helper: $CTL  (start|stop|restart|status|uninstall [--purge])"

if [ "$SKIP_SERVICE" = "1" ]; then
	echo "[install] Done (--no-service). Start with: $CTL start"
	exit 0
fi

# Clean up stale launchd/systemd definition then start via moorctl.
if [ "$PLATFORM" = "darwin" ]; then
	UID_NUM=$(id -u)
	launchctl bootout "gui/$UID_NUM/com.moor.server" >/dev/null 2>&1 || true
	launchctl unload "$HOME/Library/LaunchAgents/com.moor.server.plist" >/dev/null 2>&1 || true
elif command -v systemctl >/dev/null 2>&1; then
	UNIT_DIR="$HOME/.config/systemd/user"
	mkdir -p "$UNIT_DIR"
	cat > "$UNIT_DIR/moor.service" <<EOF
[Unit]
Description=Moor Agent Server
After=network.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
WorkingDirectory=$BASE_DIR
ExecStart=$TARGET start
Restart=always
RestartSec=3
StandardOutput=append:$LOG_DIR/server.log
StandardError=append:$LOG_DIR/server-error.log

[Install]
WantedBy=default.target
EOF
	if ! systemctl --user daemon-reload >/dev/null 2>&1 || ! systemctl --user enable moor >/dev/null 2>&1; then
		rm -f "$UNIT_DIR/moor.service"
		systemctl --user daemon-reload >/dev/null 2>&1 || true
		echo "[install] Note: systemctl --user unavailable; moorctl will use nohup background mode."
	fi
fi

if "$CTL" start; then
	echo "[install] Open http://$HOST:$PORT in your browser."
else
	echo "[install] Installed, but service failed to become healthy automatically. Run: $CTL start  (see errors above)" >&2
	exit 1
fi
