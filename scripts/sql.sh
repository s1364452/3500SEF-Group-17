#!/usr/bin/env bash
# Opens a SQL prompt (or runs -e "...") against the local MySQL started by scripts/mysql-local.sh
cd "$(dirname "$0")/.."
exec $(ls -d .mysql-local/mysql-*/bin | head -1)/mysql --socket=.mysql-local/mysql.sock -ulms -plms_dev_password "${DB:-lms}" -t "$@" 2>/dev/null
