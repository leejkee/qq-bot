#!/bin/sh
set -eu
case "${1:-restart}" in
  collect)
    if [ "$#" -gt 2 ] || { [ "$#" -eq 2 ] && [ -z "$2" ]; }; then
      echo "用法: bash deploy/start.sh collect [主题ID]" >&2
      exit 2
    fi
    socket=${QQBOT_COLLECT_SOCKET:-/run/qq-bot-collect.sock}
    if [ ! -S "$socket" ] || [ ! -w "$socket" ]; then
      echo "采集接口不可用，请检查 qq-bot.socket、服务状态和部署账号权限" >&2
      exit 1
    fi
    exec curl -q --silent --show-error --fail-with-body --noproxy '*' \
      --unix-socket "$socket" --connect-timeout 5 --max-time 600 \
      --data-raw "${2-}" http://localhost/collect
    ;;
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
  *) echo "用法: bash deploy/start.sh [restart|status|logs|collect [主题ID]]" >&2; exit 2 ;;
esac
