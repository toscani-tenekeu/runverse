#!/bin/sh
# Run by the nginx image at start (/docker-entrypoint.d): writes the map of the host names this site answers
# on, from RUNVERSE_HOSTS (space or comma separated, e.g. "runverse.example.com"). Other names get a plain
# 404, except previews, which have their own server block. Empty: every name is answered, as before.
set -eu
hosts=$(printf '%s' "${RUNVERSE_HOSTS:-}" | tr ',' ' ')
out=/etc/nginx/conf.d/00-rv-hosts.conf
{
  echo 'map $host $rv_known_host {'
  echo '    hostnames;'
  if [ -z "$(echo $hosts)" ]; then
    echo '    default 1;'
  else
    echo '    default 0;'
    # localhost and 127.0.0.1 too, for health checks on the machine itself.
    for h in $hosts localhost 127.0.0.1; do
      case "$h" in *[!A-Za-z0-9.-]*) echo "rv-hosts: ignoring invalid host name '$h'" >&2; continue ;; esac
      echo "    $h 1;"
    done
  fi
  echo '}'
} > "$out"
echo "rv-hosts: ${hosts:-every host name}"
