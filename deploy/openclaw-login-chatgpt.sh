#!/usr/bin/env bash
# Интерактивный вход в ChatGPT через OpenClaw (нужен TTY: ssh -t ...)
# Прокси xray уже на VPS: 127.0.0.1:10809
exec bash /var/max-repost/scripts/openclaw-login-chatgpt.sh "$@"
