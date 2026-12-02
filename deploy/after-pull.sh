#!/usr/bin/env bash
# Run as root from Baota's post-deploy hook, or manually for the first deployment.
set -euo pipefail

app_dir=/www/wwwroot/siege.xuantiangame.com
export PATH="/www/server/nodejs/v26.13.1/bin:$PATH"

exec 9>/run/siege-deploy.lock
flock -w 120 9
cd "$app_dir/backend"
test -f package-lock.json
test -f /etc/siege/siege.env
umask 022
npm ci --omit=dev --no-audit --no-fund --ignore-scripts
runuser -u www -- node --test server.test.js
systemctl restart siege.service
curl -fsS --noproxy '*' --connect-timeout 2 --max-time 3 --retry 5 --retry-connrefused --retry-delay 1 http://127.0.0.1:3400/healthz
printf '\nSiege deployment completed.\n'
