#!/bin/sh
# jalankan: PORT=8080 ./start.sh
cd "$(dirname "$0")" || exit 1
exec node server.js
