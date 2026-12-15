#!/bin/sh
set -e
export VITE_API_URL="https://api.castmill.dev" VITE_DOMAIN="app.castmill.dev" VITE_ORIGIN="https://app.castmill.dev"

docker-compose --context geisha build
# Old pairing handlers cannot supply tagged claims to new registration sockets.
docker-compose --context geisha stop backend
docker-compose --context geisha up --no-build -d
