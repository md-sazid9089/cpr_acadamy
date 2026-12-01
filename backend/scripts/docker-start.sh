#!/bin/sh
set -eu

# Production migrations must succeed before the API accepts traffic.
node scripts/migrate.js
exec node server.js
