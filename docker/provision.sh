#!/usr/bin/env bash
# Run once from the root of a new deployment. Refuse to replace existing data.
set -euo pipefail
umask 077
if [[ $# != 3 || ! -f compose.yaml || -e .env || -e data || -e downloads || -L downloads || -e secrets || -e "$3" || -L "$3" ]]; then
  echo 'Usage in a fresh deployment: bash docker/provision.sh LAN_IPV4 PORT /new/private/client-directory' >&2
  exit 1
fi
ip=$1 port=$2 out=$3
[[ $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ && $ip != 0.0.0.0 && $port =~ ^[1-9][0-9]{0,4}$ && $port -lt 65536 && $out = /* ]]
[[ $(realpath -m "$out") != "$(pwd -P)"/* ]] || { echo 'Save private client credentials outside the checkout.' >&2; exit 1; }
uid=$(id -u); gid=$(id -g)
if [[ $uid = 0 ]]; then uid=23766; gid=23766; fi
mkdir -m 700 -- "$out" data secrets downloads
openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days 365 -subj "/CN=$ip" \
  -addext "subjectAltName=IP:$ip,IP:127.0.0.1" -keyout secrets/tls.key -out secrets/tls.crt
cp secrets/tls.crt "$out/ca.pem"
for item in admin mcp; do
  openssl rand -hex 32 | tr -d '\n' > "$out/$item.token"
  sha256sum "$out/$item.token" | cut -d ' ' -f1 > "secrets/$item.sha256"
done
openssl rand -hex 32 > secrets/master.key
host=$ip:$port
if [[ $port = 443 ]]; then host=$ip; fi
printf 'TG_BIND=%s\nTG_PORT=%s\nTG_HOST=%s\nTG_UID=%s\nTG_GID=%s\n' "$ip" "$port" "$host" "$uid" "$gid" > .env
if [[ $(id -u) = 0 ]]; then chown -R "$uid:$gid" data secrets downloads; fi
printf 'HTTPS: https://%s/\n' "$host"
openssl x509 -in "$out/ca.pem" -noout -fingerprint -sha256
