#!/data/data/com.termux/files/usr/bin/bash
set -e

echo "=== Miliconfig GitHub Deploy Center (Termux Setup) ==="
pkg update -y && pkg install -y nodejs-lts git

npm install
npm run typecheck
npm run build

echo "Build complete! Run 'npm run dev -- --host' to open in your mobile browser."
