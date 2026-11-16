#!/bin/sh
# Adds a per-address request limit to the /heartbeat/ path (once). A home sends one request a
# minute, so 5 a second with a burst of 20 never touches a real user but stops a flood before it
# reaches the service. Backs up, tests, and restores on failure. Run as root.
set -e
Z=/etc/nginx/conf.d/home-heartbeat-limits.conf
F=$(readlink -f /etc/nginx/sites-enabled/osrsgo)
if grep -q "limit_req zone=hb_all" "$F"; then
  echo already-present
else
  cp -p "$F" "/root/osrsgo.nginx.bak-$(date +%Y%m%d-%H%M%S)"
  printf '%s\n' '# Home Heartbeat: per-address request limit for the /heartbeat/ path.' 'limit_req_zone $binary_remote_addr zone=hb_all:10m rate=5r/s;' > "$Z"
  n=$(grep -n "location /heartbeat/ {" "$F" | head -1 | cut -d: -f1)
  [ -n "$n" ]
  sed -i "${n}a\\        limit_req zone=hb_all burst=20 nodelay;\n        limit_req_status 429;" "$F"
  if nginx -t 2>&1 | tail -1; then
    systemctl reload nginx
    echo reloaded
  else
    cp -p "$(ls -t /root/osrsgo.nginx.bak-* | head -1)" "$F"
    rm -f "$Z"
    echo "nginx test failed; restored"
    exit 1
  fi
fi
sleep 1
codes=$(for i in $(seq 1 60); do curl -s -o /dev/null -w "%{http_code} " https://osrsgo.woodlinetechnologies.com/heartbeat/healthz & done; wait)
echo "60 requests at once -> 200: $(echo "$codes" | tr ' ' '\n' | grep -c 200), 429: $(echo "$codes" | tr ' ' '\n' | grep -c 429)"
sleep 3
curl -s -o /dev/null -w "one normal request afterwards -> HTTP %{http_code}\n" https://osrsgo.woodlinetechnologies.com/heartbeat/healthz
curl -s -o /dev/null -w "woodline site -> HTTP %{http_code}\n" https://woodlinetechnologies.com/
curl -s -o /dev/null -w "solus api -> HTTP %{http_code}\n" https://api.solusosrs.com/
