#!/bin/sh
set -eu
case "${1:-restart}" in
  restart)
    project_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
    if [ ! -e "$project_dir/init.config" ] && [ ! -L "$project_dir/init.config" ]; then
      cp -n -- "$project_dir/init.config.example" "$project_dir/init.config"
    fi
    exec sudo -n systemctl restart qq-bot
    ;;
  status) exec systemctl status qq-bot --no-pager ;;
  logs) exec journalctl -u qq-bot -n 100 --no-pager ;;
  *) echo "用法: bash deploy/start.sh [restart|status|logs]" >&2; exit 2 ;;
esac
