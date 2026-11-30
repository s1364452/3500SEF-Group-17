#!/usr/bin/env bash
# Dumps the LMS database to backups/lms-YYYYmmdd-HHMMSS.sql
# Works with the Docker Compose MySQL container or the local server from scripts/mysql-local.sh.
# For daily automated backups add a cron entry, e.g.:  15 2 * * * cd /path/to/lms-group17 && npm run db:backup
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && set -a && . ./.env && set +a
DB="${DB_NAME:-lms}"; USER="${DB_USER:-lms}"; PASS="${DB_PASSWORD:-lms_dev_password}"
mkdir -p backups
OUT="backups/$DB-$(date +%Y%m%d-%H%M%S).sql"
if command -v docker >/dev/null 2>&1 && docker compose ps --status running mysql 2>/dev/null | grep -q lms-mysql; then
  docker compose exec -T mysql mysqldump -u"$USER" -p"$PASS" --single-transaction --no-tablespaces "$DB" > "$OUT"
else
  BIN=$(ls -d .mysql-local/mysql-*/bin 2>/dev/null | head -1)
  [ -n "$BIN" ] || { echo "No MySQL found (start Docker or scripts/mysql-local.sh)"; exit 1; }
  "$BIN/mysqldump" -h "${DB_HOST:-127.0.0.1}" -P "${DB_PORT:-3306}" -u"$USER" -p"$PASS" --single-transaction --no-tablespaces "$DB" > "$OUT" 2>/dev/null
fi
echo "Backup written to $OUT ($(wc -c < "$OUT" | tr -d ' ') bytes)"
