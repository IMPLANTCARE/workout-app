#!/bin/sh
# Автообновление с GitHub: запускается таймером fit-update раз в минуту.
set -eu
cd /var/www/fit
git fetch -q origin main
old=$(git rev-parse HEAD)
new=$(git rev-parse origin/main)
[ "$old" = "$new" ] && exit 0
changed=$(git diff --name-only "$old" "$new")
git reset -q --hard origin/main
echo "fit: обновлено $old -> $new"
if echo "$changed" | grep -q '^deploy/fit.service$'; then
  cp deploy/fit.service /etc/systemd/system/fit.service
  systemctl daemon-reload
fi
if echo "$changed" | grep -q -e '^server/' -e '^deploy/fit.service$'; then
  systemctl restart fit
  echo "fit: сервис перезапущен"
fi
if echo "$changed" | grep -q '^deploy/Caddyfile.fit$'; then
  echo "fit: изменился deploy/Caddyfile.fit — перенести в /etc/caddy/Caddyfile вручную"
fi
