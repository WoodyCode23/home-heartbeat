#!/bin/sh
# Gives the watcher its own address with HTTPS: heartbeat.woodlinetechnologies.com.
# Needs the DNS A record to exist first. Run as root on the server. Safe to run again.
set -e
HOST=heartbeat.woodlinetechnologies.com
SITE=/etc/nginx/sites-available/home-heartbeat
want=$(curl -s -4 https://ifconfig.me || true)
have=$(getent ahostsv4 "$HOST" | awk 'NR==1 {print $1}')
if [ -z "$have" ]; then echo "DNS: $HOST does not resolve yet"; exit 2; fi
echo "DNS: $HOST -> $have (this server: $want)"
[ "$have" = "$want" ] || { echo "DNS does not point at this server"; exit 2; }

if [ ! -f "$SITE" ]; then
  cat > "$SITE" <<'EOF'
# Home Heartbeat watcher service on its own address.
server {
    listen 80;
    server_name heartbeat.woodlinetechnologies.com;

    # Check-ins arrive once a minute per home, and paths carry no secrets, but skip the log anyway.
    access_log off;
    client_max_body_size 16k;

    location / {
        limit_req zone=hb_all burst=20 nodelay;
        limit_req_status 429;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_pass http://127.0.0.1:5180;
    }
}
EOF
  ln -sf "$SITE" /etc/nginx/sites-enabled/home-heartbeat
  if nginx -t 2>&1 | tail -1; then systemctl reload nginx; else rm -f /etc/nginx/sites-enabled/home-heartbeat "$SITE"; echo "nginx test failed; removed"; exit 1; fi
fi
if ! grep -q "listen 443" "$SITE"; then
  certbot --nginx -d "$HOST" --non-interactive --agree-tos --redirect --keep-until-expiring 2>&1 | tail -4
fi
nginx -t 2>&1 | tail -1
sleep 1
curl -s -o /dev/null -w "https healthz -> HTTP %{http_code}\n" "https://$HOST/healthz"
curl -s -o /dev/null -w "http redirects -> HTTP %{http_code}\n" "http://$HOST/healthz"
curl -s -X POST -H 'Content-Type: application/json' -d '{}' -o /dev/null -w "sign-up without key -> HTTP %{http_code}\n" "https://$HOST/v1/monitors"
curl -s -o /dev/null -w "woodline site -> HTTP %{http_code}\n" https://woodlinetechnologies.com/
