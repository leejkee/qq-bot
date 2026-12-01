#!/bin/sh
set -eu
case "${1:-restart}" in
  restart)
    release_dir=$(systemctl show --property=WorkingDirectory --value qq-bot.service)
    case "$release_dir" in
      /*) ;;
      *) echo "无法确定 qq-bot.service 的生产工作目录" >&2; exit 1 ;;
    esac
    if [ ! -e "$release_dir/init.config" ] && [ ! -L "$release_dir/init.config" ]; then
      cp -n -- "$release_dir/init.config.example" "$release_dir/init.config"
    fi
    exec sudo -n systemctl restart qq-bot
    ;;
  status) exec systemctl status qq-bot --no-pager ;;
  logs) exec journalctl -u qq-bot -n 100 --no-pager ;;
  *) echo "用法: bash deploy/start.sh [restart|status|logs]" >&2; exit 2 ;;
esac
