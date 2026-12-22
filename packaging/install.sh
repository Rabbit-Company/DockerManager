#!/bin/sh
# Installs or updates the RabbitHop controller from a GitHub release.
#
#   curl -fsSL https://github.com/Rabbit-Company/RabbitHop/releases/latest/download/install.sh | sudo sh
#
# Settings, all optional:
#   DOMAIN=https://docker.example.com   address browsers and agents use, asked for when missing
#   VERSION=v0.1.0                      a release tag instead of the latest release
#   TZ=Europe/Ljubljana                 time zone, taken from the system when missing
#   sh -s -- --uninstall                removes the program and keeps the data in /var/lib/rabbithop
set -eu

REPO="${REPO:-Rabbit-Company/RabbitHop}"
BASE_URL="${BASE_URL:-https://github.com/$REPO/releases}"
ROOT="${DM_ROOT:-}"
BIN="$ROOT/usr/local/bin/rabbithop-controller"
SHARE="$ROOT/opt/rabbithop"
CONF_DIR="$ROOT/etc/rabbithop"
CONF="$CONF_DIR/controller.env"
UNIT="$ROOT/etc/systemd/system/rabbithop-controller.service"

say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = Linux ] || fail "RabbitHop runs on Linux."
[ -n "$ROOT" ] || [ "$(id -u)" -eq 0 ] || fail "Run this as root, for example with sudo."
command -v systemctl >/dev/null 2>&1 || fail "systemd is required."
for tool in curl tar sha256sum; do
	command -v "$tool" >/dev/null 2>&1 || fail "$tool is required. Install it and run this again."
done

if [ "${1:-}" = "--uninstall" ]; then
	systemctl disable --now rabbithop-controller >/dev/null 2>&1 || true
	rm -f "$UNIT" "$BIN"
	rm -rf "$SHARE"
	systemctl daemon-reload
	say "RabbitHop is removed. Settings in $CONF_DIR and data in /var/lib/rabbithop are kept. Delete them to start over."
	exit 0
fi

case "$(uname -m)" in
	x86_64 | amd64) ARCH=x64 ;;
	aarch64 | arm64) ARCH=arm64 ;;
	*) fail "There is no release for $(uname -m). Use x86_64 or aarch64, or build from source." ;;
esac

if [ -n "${VERSION:-}" ]; then
	TAG="$VERSION"
else
	TAG=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$BASE_URL/latest" | sed -n 's#.*/tag/##p')
	[ -n "$TAG" ] || fail "Could not find the latest release at $BASE_URL."
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT INT TERM
ARCHIVE="rabbithop-linux-$ARCH.tar.gz"
say "Downloading RabbitHop $TAG for $ARCH"
curl -fsSL "$BASE_URL/download/$TAG/$ARCHIVE" -o "$WORK/$ARCHIVE" || fail "Could not download $ARCHIVE from release $TAG."
curl -fsSL "$BASE_URL/download/$TAG/SHA256SUMS" -o "$WORK/SHA256SUMS" || fail "Could not download SHA256SUMS from release $TAG."
(cd "$WORK" && grep "  $ARCHIVE\$" SHA256SUMS | sha256sum -c - >/dev/null 2>&1) || fail "The download does not match its checksum. Nothing was changed."
mkdir "$WORK/files"
tar -xzf "$WORK/$ARCHIVE" -C "$WORK/files"

# Before RabbitHop the project was called DockerManager. Move such an install to the new names once.
OLD_UNIT="$ROOT/etc/systemd/system/dockermanager-controller.service"
if [ -f "$OLD_UNIT" ] || [ -f "$ROOT/etc/dockermanager/controller.env" ]; then
	say "Moving the DockerManager install to RabbitHop"
	systemctl disable --now dockermanager-controller >/dev/null 2>&1 || true
	mkdir -p "$CONF_DIR"
	if [ -f "$ROOT/etc/dockermanager/controller.env" ] && [ ! -f "$CONF" ]; then
		sed 's#/var/lib/dockermanager#/var/lib/rabbithop#g; s#/opt/dockermanager#/opt/rabbithop#g' "$ROOT/etc/dockermanager/controller.env" >"$CONF"
		chmod 600 "$CONF"
		rm -f "$ROOT/etc/dockermanager/controller.env"
		rmdir "$ROOT/etc/dockermanager" 2>/dev/null || true
	fi
	# The unit used DynamicUser, so systemd kept the data in /var/lib/private and linked it from /var/lib.
	for dir in "$ROOT/var/lib/private" "$ROOT/var/lib"; do
		if [ -d "$dir/dockermanager" ] && [ ! -L "$dir/dockermanager" ] && [ ! -e "$dir/rabbithop" ]; then
			mv "$dir/dockermanager" "$dir/rabbithop"
		fi
	done
	[ -L "$ROOT/var/lib/dockermanager" ] && rm -f "$ROOT/var/lib/dockermanager"
	rm -f "$OLD_UNIT" "$ROOT/usr/local/bin/dockermanager-controller"
	# An agent on the same host keeps its stacks in /opt/dockermanager/stacks, so only the agent downloads the old controller put there go.
	rm -f "$ROOT/opt/dockermanager/agent-linux-x64" "$ROOT/opt/dockermanager/agent-linux-arm64"
	rmdir "$ROOT/opt/dockermanager" 2>/dev/null || true
fi

UPDATE=no
[ -f "$CONF" ] && UPDATE=yes

if [ "$UPDATE" = no ]; then
	ADDRESS="${DOMAIN:-}"
	GUESS="http://$(hostname -I 2>/dev/null | awk '{print $1}'):3000"
	[ "$GUESS" = "http://:3000" ] && GUESS="http://localhost:3000"
	if [ -z "$ADDRESS" ] && (: </dev/tty) 2>/dev/null; then
		printf '\nThe address browsers and agents will use to reach RabbitHop.\n' >/dev/tty
		printf 'Use https://your.domain when a reverse proxy serves it, or keep the plain address.\n' >/dev/tty
		printf 'Address [%s]: ' "$GUESS" >/dev/tty
		read -r ADDRESS </dev/tty || ADDRESS=""
	fi
	ADDRESS=$(printf '%s' "${ADDRESS:-$GUESS}" | sed 's#/*$##')
	case "$ADDRESS" in
		https://*) BIND=127.0.0.1 ;;
		http://*) BIND=0.0.0.0 ;;
		*) fail "The address must start with http:// or https://, such as https://docker.example.com." ;;
	esac
	ZONE="${TZ:-}"
	[ -n "$ZONE" ] || ZONE=$(timedatectl show -p Timezone --value 2>/dev/null || true)
	[ -n "$ZONE" ] || ZONE=$(cat /etc/timezone 2>/dev/null || true)
	[ -n "$ZONE" ] || ZONE=UTC
	SETUP_TOKEN=$(head -c 18 /dev/urandom | base64 | tr -d '/+=\n')
fi

mkdir -p "$(dirname "$BIN")" "$SHARE" "$CONF_DIR" "$(dirname "$UNIT")"
systemctl stop rabbithop-controller >/dev/null 2>&1 || true
install -m 755 "$WORK/files/rabbithop-controller" "$BIN.new" && mv "$BIN.new" "$BIN"
install -m 755 "$WORK/files/agent-linux-x64" "$WORK/files/agent-linux-arm64" "$SHARE/"
install -m 644 "$WORK/files/rabbithop-controller.service" "$UNIT"

if [ "$UPDATE" = no ]; then
	umask 077
	cat >"$CONF" <<EOF
# RabbitHop controller settings. All options are listed in .env.example in the repository.
DOMAIN=$ADDRESS
BIND_ADDRESS=$BIND
TZ=$ZONE
# Needed once, on the first run page. Unused after the first account exists.
SETUP_TOKEN=$SETUP_TOKEN
EOF
	chmod 600 "$CONF"
fi

systemctl daemon-reload
systemctl enable rabbithop-controller >/dev/null 2>&1
systemctl restart rabbithop-controller

if [ "$UPDATE" = yes ]; then
	say "RabbitHop is updated to $TAG and running. Your settings in $CONF were kept."
	exit 0
fi

say ""
say "RabbitHop $TAG is running."
say ""
say "  Open      $ADDRESS/setup"
say "  Token     $SETUP_TOKEN"
say ""
if [ "$BIND" = 127.0.0.1 ]; then
	say "It listens on 127.0.0.1:3000. Point your reverse proxy for $ADDRESS there."
else
	say "It listens on port 3000 of every interface. Put it behind HTTPS before using it over the internet."
fi
say "Settings: $CONF. Logs: journalctl -u rabbithop-controller"
