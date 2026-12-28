#!/bin/sh
# Moor installer for macOS and Linux.
# Downloads a prebuilt Node SEA single binary and registers a background service
# with explicit data and plugin directories (no Node.js required on target machine).
#
# Usage (remote):
#   curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh -s -- --dir ~/.moor --port 8787
#
# Usage (local repo build):
#   sh scripts/install.sh --from dist-sea/moor-linux-x64 --dir ~/.moor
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
		/*|[A-Za-z]:\\*|[A-Za-z]:/*) printf '%s\n' "$1" ;;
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
	MINGW*|MSYS*|CYGWIN*)
		if [ "$SKIP_SERVICE" != "1" ] || [ -z "$FROM_BINARY" ]; then
			echo "Unsupported OS: $OS (install services are only supported on macOS and Linux)" >&2; exit 1
		fi
		PLATFORM="win" ;;
	*) echo "Unsupported OS: $OS (only macOS and Linux are supported by this installer)" >&2; exit 1 ;;
esac
case "$ARCH" in
	x86_64|amd64) ARCH_TAG="x64" ;;
	arm64|aarch64) ARCH_TAG="arm64" ;;
	*) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

# Detect musl (Alpine) so glibc binary is not run on musl.
MUSL=""
if [ "$PLATFORM" = "linux" ] && ldd --version 2>&1 | grep -qi musl; then
	MUSL="-musl"
fi

TARGET="$BIN_DIR/moor"
if [ -n "$FROM_BINARY" ]; then
	echo "[install] Copying local binary: $FROM_BINARY -> $TARGET"
	cp "$FROM_BINARY" "$TARGET.tmp"
	chmod 755 "$TARGET.tmp"
	mv -f "$TARGET.tmp" "$TARGET"
else
	# Official releases ship compressed archives (<name>.tar.gz on Unix, <name>.zip on Windows)
	# to cut download size by ~60%; fall back to the uncompressed binary if no archive exists.
	BARE_NAME="moor-${PLATFORM}-${ARCH_TAG}"
	ARCHIVE_NAME="${BARE_NAME}.tar.gz"
	URL="$REPO_URL/$ARCHIVE_NAME"
	DOWNLOAD_FILE="$BASE_DIR/download.pkg.tmp"
	echo "[install] Downloading $URL ..."
	if command -v curl >/dev/null 2>&1; then
		if ! curl -fSL --retry 3 -o "$DOWNLOAD_FILE" "$URL"; then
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
	# Verify SHA256 if checksums file is available (best effort).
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
		# Use a pure relative path from inside EXTRACT_DIR so tar never mistakes a drive letter for a remote host.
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

	# Cross-built macOS SEA binaries need a local ad-hoc re-signature after postject injection.
	if [ "$PLATFORM" = "darwin" ] && command -v codesign >/dev/null 2>&1; then
		codesign --sign - --force "$TARGET" >/dev/null 2>&1 || true
	fi
fi

# Optional: pre-install node-pty native module into runtime dir (not bundled in SEA).
if [ "$INSTALL_PTY" = "1" ] && command -v npm >/dev/null 2>&1; then
	echo "[install] Installing optional local terminal module (node-pty)..."
	(cd "$RUNTIME_DIR" && npm install --no-save --omit=dev --no-audit --no-fund node-pty >/dev/null 2>&1) || \
		echo "[install] Warning: node-pty install skipped/failed (local PTY may be unavailable; SSH terminal still works)."
fi

# Write env file for systemd EnvironmentFile / debugging reference.
ENV_FILE="$BASE_DIR/env"
cat > "$ENV_FILE" <<EOF
APP_DATA_DIR=$DATA_DIR
APP_PLUGINS_DIR=$PLUGINS_DIR
APP_PORT=$PORT
APP_HOST=$HOST
APP_WORKSPACE=$WORKSPACE
MOOR_RUNTIME_DIR=$RUNTIME_DIR
MOOR_NODE_BIN=${NODE_BIN:-node}
EOF
chmod 600 "$ENV_FILE"

echo "[install] Data dir:    $DATA_DIR"
echo "[install] Plugins dir: $PLUGINS_DIR"

if [ "$SKIP_SERVICE" = "1" ]; then
	echo "[install] Done (--no-service). Run manually with:"
	echo "  $ENV_FILE values exported, then $TARGET start"
	exit 0
fi

if [ "$PLATFORM" = "darwin" ]; then
	LABEL="com.moor.server"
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
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/server.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/server-error.log</string>
</dict>
</plist>
EOF
	if command -v launchctl >/dev/null 2>&1; then
		UID_NUM=$(id -u)
		# Prefer modern bootstrap/bootout, fall back to legacy load/unload.
		if launchctl bootout "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then :; fi
		launchctl unload "$PLIST" >/dev/null 2>&1 || true
		if ! launchctl bootstrap "gui/$UID_NUM" "$PLIST" >/dev/null 2>&1; then
			launchctl load -w "$PLIST"
		fi
		echo "[install] launchd service started: $LABEL"
	fi
else
	if command -v systemctl >/dev/null 2>&1; then
		UNIT_DIR="$HOME/.config/systemd/user"
		mkdir -p "$UNIT_DIR"
		UNIT="$UNIT_DIR/moor.service"
		cat > "$UNIT" <<EOF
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
		if systemctl --user daemon-reload && systemctl --user enable --now moor; then
			echo "[install] systemd user service started: moor.service"
			echo "[install] Tip: run 'sudo loginctl enable-linger $USER' to keep it running after logout."
		else
			echo "[install] Warning: systemctl --user unavailable, falling back to nohup." >&2
			systemctl_fallback=1
		fi
	else
		systemctl_fallback=1
	fi

	if [ "${systemctl_fallback:-0}" = "1" ]; then
		pkill -f "$TARGET start" >/dev/null 2>&1 || true
		(
			cd "$BASE_DIR"
			nohup env APP_DATA_DIR="$DATA_DIR" APP_PLUGINS_DIR="$PLUGINS_DIR" APP_PORT="$PORT" APP_HOST="$HOST" APP_WORKSPACE="$WORKSPACE" MOOR_RUNTIME_DIR="$RUNTIME_DIR" MOOR_NODE_BIN="${NODE_BIN:-node}" "$TARGET" start >>"$LOG_DIR/server.log" 2>&1 &
			echo $! > "$BASE_DIR/moor.pid"
		)
		echo "[install] Started via nohup (PID $(cat "$BASE_DIR/moor.pid"))."
	fi
fi

sleep 1
if command -v curl >/dev/null 2>&1 && curl -fsS "http://$HOST:$PORT/api/health" >/dev/null 2>&1; then
	echo "[install] Moor is healthy at http://$HOST:$PORT"
else
	echo "[install] Installed. If it is still starting, check logs in $LOG_DIR"
fi
