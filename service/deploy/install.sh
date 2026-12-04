#!/bin/sh
# Installs or updates the watcher on the server. Run as root from the unpacked "service" folder:
#   sh deploy/install.sh
# First run creates the user, the data folder and /etc/home-heartbeat.env (invite-only, with a
# random invite key). Later runs only replace the code and restart.
set -e
id heartbeat >/dev/null 2>&1 || useradd --system --home /var/lib/home-heartbeat --shell /usr/sbin/nologin heartbeat
install -d -o root -g root -m 755 /opt/home-heartbeat /opt/home-heartbeat/src
install -d -o heartbeat -g heartbeat -m 700 /var/lib/home-heartbeat
install -o root -g root -m 644 src/*.js /opt/home-heartbeat/src/
if [ ! -f /etc/home-heartbeat.env ]; then
  umask 077
  printf 'HEARTBEAT_PORT=5180\nHEARTBEAT_MAX_MONITORS=500\nHEARTBEAT_REGISTRATION_KEY=%s\n' "$(openssl rand -hex 16)" > /etc/home-heartbeat.env
  chown root:heartbeat /etc/home-heartbeat.env
  chmod 640 /etc/home-heartbeat.env
  echo "created /etc/home-heartbeat.env (invite-only)"
fi
# Usage totals (GET /v1/stats) are readable only with this key; added once to older installs.
if ! grep -q '^HEARTBEAT_STATS_KEY=' /etc/home-heartbeat.env; then
  printf 'HEARTBEAT_STATS_KEY=%s\n' "$(openssl rand -hex 24)" >> /etc/home-heartbeat.env
  echo "added a stats key to /etc/home-heartbeat.env"
fi
install -o root -g root -m 644 deploy/home-heartbeat.service /etc/systemd/system/home-heartbeat.service
systemctl daemon-reload
systemctl enable -q home-heartbeat
systemctl restart home-heartbeat
sleep 2
systemctl is-active home-heartbeat
journalctl -u home-heartbeat -n 2 --no-pager -o cat

# nginx: one path on the existing HTTPS site, added once, tested before reload.
F=$(readlink -f /etc/nginx/sites-enabled/osrsgo)
if ! grep -q "location /heartbeat/" "$F"; then
  cp -p "$F" "/root/osrsgo.nginx.bak-$(date +%Y%m%d-%H%M%S)"
  n=$(grep -n "^    location / {" "$F" | head -1 | cut -d: -f1)
  [ -n "$n" ]
  sed -i "${n}i\\    # Home Heartbeat watcher service (check-ins arrive once a minute per home, so no access log)\n    location /heartbeat/ {\n        access_log off;\n        client_max_body_size 16k;\n        proxy_set_header X-Real-IP \$remote_addr;\n        proxy_pass http://127.0.0.1:5180/;\n    }\n" "$F"
  if nginx -t 2>&1 | tail -1; then
    systemctl reload nginx
    echo "nginx reloaded"
  else
    cp -p "$(ls -t /root/osrsgo.nginx.bak-* | head -1)" "$F"
    echo "nginx test failed; restored the old file"
    exit 1
  fi
fi
sleep 1
curl -s -o /dev/null -w "healthz -> HTTP %{http_code}\n" https://osrsgo.woodlinetechnologies.com/heartbeat/healthz
curl -s -X POST -H 'Content-Type: application/json' -d '{}' -w " <- sign-up without a key: HTTP %{http_code}\n" https://osrsgo.woodlinetechnologies.com/heartbeat/v1/monitors
curl -s -o /dev/null -w "home-watcher path still -> HTTP %{http_code}\n" https://osrsgo.woodlinetechnologies.com/hb/nope
curl -s -o /dev/null -w "woodline site -> HTTP %{http_code}\n" https://woodlinetechnologies.com/
