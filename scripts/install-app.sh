#!/bin/sh
# Compila Eargasm (release) e instala la app en /Applications.
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
app="$root/src-tauri/target/release/bundle/macos/Eargasm.app"
dest="/Applications/Eargasm.app"

cd "$root/src-tauri"
cargo tauri build --bundles app

# Tauri ya firma ad hoc (bundle.macOS.signingIdentity = "-"); se vuelve a firmar por si se omitió.
codesign --force --deep --sign - "$app"

# Cierra la copia instalada si está abierta antes de reemplazarla.
if pgrep -x eargasm >/dev/null || pgrep -x Eargasm >/dev/null; then
  osascript -e 'quit app "Eargasm"' || true
  sleep 2
fi

rm -rf "$dest"
cp -R "$app" "$dest"
echo "Instalada en $dest"

# Borra el bundle compilado para que Spotlight/Launchpad solo muestren la copia instalada.
rm -rf "$app"
