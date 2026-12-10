#!/bin/sh
# Create one encrypted Foundry keystore. cast asks for the password at a hidden prompt.
# Prints only the public address and saves it to .wallets/<name>.addr (gitignored).
# Usage: scripts/wallet-new.sh <name>
set -e
name="$1"
[ -n "$name" ] || { echo "usage: scripts/wallet-new.sh <name>"; exit 1; }
cd "$(dirname "$0")/.."
mkdir -p "$HOME/.foundry/keystores" .wallets
if [ -e "$HOME/.foundry/keystores/$name" ]; then echo "keystore $name already exists"; exit 1; fi
addr=$(cast wallet new "$HOME/.foundry/keystores" "$name" | grep -oE '0x[0-9a-fA-F]{40}')
echo "$addr" > ".wallets/$name.addr"
echo "$name: $addr"
