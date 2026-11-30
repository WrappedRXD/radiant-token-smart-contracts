#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log() {
  echo
  echo "==> $1"
}

compile_project() {
  local project_dir="$1"
  local project_name="${project_dir#"$ROOT_DIR"/}"
  if [[ -z "$project_name" ]]; then
    project_name="root"
  fi

  if [[ ! -f "$project_dir/package.json" ]]; then
    return 0
  fi

  cd "$project_dir"

  if [[ -f hardhat.config.ts || -f hardhat.config.js || -f hardhat.config.cjs || -f hardhat.config.mjs ]]; then
    log "Compilando $project_name com Hardhat"
    npx hardhat compile
    return 0
  fi

  if [[ -f truffle-config.js || -f truffle-config.ts || -f truffle.js ]]; then
    log "Compilando $project_name com Truffle"
    npx truffle compile
    return 0
  fi

  if [[ -f foundry.toml ]]; then
    log "Compilando $project_name com Foundry"
    forge build
    return 0
  fi

  if node -e "const fs=require('fs'); const p=require('./package.json'); process.exit(Object.prototype.hasOwnProperty.call(p.scripts||{}, 'compile') ? 0 : 1)" >/dev/null 2>&1; then
    log "Compilando $project_name via npm run compile"
    npm run compile
    return 0
  fi

  log "Ignorando $project_name: nenhum sistema de compilação reconhecido"
}

log "Iniciando build dos projetos"

compile_project "$ROOT_DIR"

for dir in "$ROOT_DIR"/*; do
  if [[ -d "$dir" && "$dir" != "$ROOT_DIR/node_modules" && "$dir" != "$ROOT_DIR/.git" && "$dir" != "$ROOT_DIR/."* ]]; then
    compile_project "$dir"
  fi
done

log "Build concluído"
