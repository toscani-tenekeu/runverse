#!/bin/sh
# Run by the nginx image at start (/docker-entrypoint.d): where the visitor's address comes from, for rate
# limits and bans. nginx then always sends it to the API as X-Rv-Client-Ip (whatever the visitor sent is
# overwritten). RUNVERSE_REAL_IP:
#   cloudflare  behind a Cloudflare Tunnel on the same machine (port bound to 127.0.0.1): CF-Connecting-IP is
#               trusted only on connections from the host itself (the Docker gateway, i.e. cloudflared);
#               X-Forwarded-For is never read.
#   proxy       behind a reverse proxy on a private network: X-Forwarded-For from private addresses (the
#               behaviour before 1.2). Only safe if visitors can't reach this port directly.
#   direct      visitors connect straight to this port: their own address, no header is trusted.
set -eu
mode=${RUNVERSE_REAL_IP:-proxy}
out=/etc/nginx/conf.d/rv-realip.inc
gw=$(ip route 2>/dev/null | awk '/^default/ {print $3; exit}')
case "$mode" in
  cloudflare)
    {
      echo 'set_real_ip_from 127.0.0.1;'
      echo 'set_real_ip_from ::1;'
      [ -n "$gw" ] && echo "set_real_ip_from $gw;"
      echo 'real_ip_header CF-Connecting-IP;'
    } > "$out" ;;
  direct)
    echo '# direct: the connecting address' > "$out" ;;
  *)
    mode=proxy
    {
      echo 'set_real_ip_from 10.0.0.0/8;'
      echo 'set_real_ip_from 172.16.0.0/12;'
      echo 'set_real_ip_from 192.168.0.0/16;'
      echo 'set_real_ip_from 127.0.0.1;'
      echo 'real_ip_header X-Forwarded-For;'
      echo 'real_ip_recursive on;'
    } > "$out" ;;
esac
echo "rv-realip: $mode${gw:+ (gateway $gw)}"
