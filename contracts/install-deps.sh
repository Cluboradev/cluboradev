#!/bin/sh
# Foundry dependencies (pinned). Run from contracts/.
set -e
forge install --no-git "foundry-rs/forge-std@v1.17.0"
forge install --no-git "OpenZeppelin/openzeppelin-contracts@v5.1.0"
forge install --no-git "OpenZeppelin/openzeppelin-contracts-upgradeable@v5.1.0"
