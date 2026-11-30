#!/usr/bin/env bash
# Runs a private MySQL 8.4 server from the project folder WITHOUT Docker (macOS arm64).
# Everything lives in ./.mysql-local (git-ignored). No sudo, no system changes.
#
#   scripts/mysql-local.sh install   # download official tarball (~165 MB) and initialise
#   scripts/mysql-local.sh start     # start mysqld on 127.0.0.1:${DB_PORT:-3306}
#   scripts/mysql-local.sh stop
#   scripts/mysql-local.sh status
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && set -a && . ./.env && set +a

VERSION="${MYSQL_LOCAL_VERSION:-8.4.13}"
DIR="$PWD/.mysql-local"
BASE="$DIR/mysql-$VERSION-macos15-arm64"
DATA="$DIR/data"
PORT="${DB_PORT:-3306}"
SOCK="$DIR/mysql.sock"
ROOT_PW="${MYSQL_ROOT_PASSWORD:-lms_root_password}"
APP_USER="${DB_USER:-lms}"
APP_PW="${DB_PASSWORD:-lms_dev_password}"

mysql_root() { "$BASE/bin/mysql" --socket="$SOCK" -uroot -p"$ROOT_PW" "$@" 2>/dev/null; }

case "${1:-}" in
  install)
    mkdir -p "$DIR"
    if [ ! -d "$BASE" ]; then
      if [ ! -f "$DIR/mysql.tar.gz" ]; then
        echo "Downloading MySQL $VERSION from cdn.mysql.com ..."
        curl -fSL -o "$DIR/mysql.tar.gz" "https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-$VERSION-macos15-arm64.tar.gz"
      fi
      tar -xzf "$DIR/mysql.tar.gz" -C "$DIR"
    fi
    if [ ! -d "$DATA/mysql" ]; then
      echo "Initialising data directory ..."
      "$BASE/bin/mysqld" --no-defaults --initialize-insecure --basedir="$BASE" --datadir="$DATA" --user="$(whoami)" >/dev/null 2>&1
      "$0" start
      "$BASE/bin/mysql" --socket="$SOCK" -uroot <<SQL
ALTER USER 'root'@'localhost' IDENTIFIED BY '$ROOT_PW';
CREATE DATABASE IF NOT EXISTS lms CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS lms_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '$APP_USER'@'localhost' IDENTIFIED BY '$APP_PW';
CREATE USER IF NOT EXISTS '$APP_USER'@'127.0.0.1' IDENTIFIED BY '$APP_PW';
GRANT ALL PRIVILEGES ON lms.* TO '$APP_USER'@'localhost';
GRANT ALL PRIVILEGES ON lms.* TO '$APP_USER'@'127.0.0.1';
GRANT ALL PRIVILEGES ON lms_test.* TO '$APP_USER'@'localhost';
GRANT ALL PRIVILEGES ON lms_test.* TO '$APP_USER'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL
      echo "MySQL $VERSION installed. App user '$APP_USER' can use databases lms and lms_test."
    else
      echo "Already installed."
    fi
    ;;
  start)
    if [ -f "$DIR/mysqld.pid" ] && kill -0 "$(cat "$DIR/mysqld.pid")" 2>/dev/null; then echo "MySQL already running (port $PORT)."; exit 0; fi
    "$BASE/bin/mysqld" --no-defaults --basedir="$BASE" --datadir="$DATA" --port="$PORT" --bind-address=127.0.0.1 \
      --socket="$SOCK" --mysqlx=OFF --pid-file="$DIR/mysqld.pid" --log-error="$DIR/mysqld.log" \
      --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci --default-time-zone='+00:00' --daemonize >/dev/null
    for _ in $(seq 1 60); do
      if "$BASE/bin/mysqladmin" --socket="$SOCK" -uroot ping >/dev/null 2>&1 || mysql_root -e 'SELECT 1' >/dev/null; then
        echo "MySQL running on 127.0.0.1:$PORT"; exit 0
      fi
      sleep 0.5
    done
    echo "MySQL did not start; see $DIR/mysqld.log" >&2; exit 1
    ;;
  stop)
    if [ -f "$DIR/mysqld.pid" ]; then kill "$(cat "$DIR/mysqld.pid")" && echo "Stopping MySQL ..."; else echo "Not running."; fi
    ;;
  status)
    if [ -f "$DIR/mysqld.pid" ] && kill -0 "$(cat "$DIR/mysqld.pid")" 2>/dev/null; then echo "running (port $PORT)"; else echo "stopped"; fi
    ;;
  *) echo "usage: $0 install|start|stop|status"; exit 1 ;;
esac
