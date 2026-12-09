#!/bin/bash
# Toranit Support - server setup (step 1: install, accounts, start)
set -e
cd /opt/toranit-support

echo "== [1/5] System update + Docker + firewall"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get -y -qq upgrade
command -v docker >/dev/null || (curl -fsSL https://get.docker.com | sh)
ufw allow 22/tcp >/dev/null && ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null && ufw --force enable >/dev/null

echo "== [2/5] Secrets (.env + /root/toranit-credentials.txt)"
if [ ! -f .env ]; then
  rnd() { openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | head -c 20; }
  MESH_ADMIN_PASS="$(rnd)Aa1!"
  cat > .env <<ENV
SUPPORT_DOMAIN=support.toranit.co.il
MESH_DOMAIN=remote.toranit.co.il
MESH_USER=portal
MESH_PASS=$(rnd)Aa1!
MESH_ADMIN_USER=admin
MESH_ADMIN_PASS=$MESH_ADMIN_PASS
GROUP_QUICK="Quick Support"
GROUP_PERSIST="Persistent Support"
ADMIN_PASS=$(rnd)
CODE_TTL_MIN=30
ENV
  chmod 600 .env
fi
# fix older .env files (unquoted values with spaces)
sed -i -E 's/^(GROUP_(QUICK|PERSIST))=([^"].* .*)$/\1="\3"/' .env
set -a; . ./.env; set +a
cat > /root/toranit-credentials.txt <<CRED
MeshCentral  https://$MESH_DOMAIN   user: $MESH_ADMIN_USER   pass: $MESH_ADMIN_PASS
Portal admin https://$SUPPORT_DOMAIN/admin   pass: $ADMIN_PASS   (any username)
CRED
chmod 600 /root/toranit-credentials.txt

echo "== [3/5] Build images"
docker compose build -q

echo "== [4/5] Create MeshCentral accounts"
docker compose stop meshcentral >/dev/null 2>&1 || true
MC="docker compose run --rm -T meshcentral sh -c"
$MC "cp /config/config.json meshcentral-data/config.json && node node_modules/meshcentral --createaccount $MESH_ADMIN_USER --pass '$MESH_ADMIN_PASS' --email yeruchem@toranit.co.il" | tail -1
$MC "node node_modules/meshcentral --adminaccount $MESH_ADMIN_USER" | tail -1
$MC "node node_modules/meshcentral --createaccount $MESH_USER --pass '$MESH_PASS'" | tail -1

echo "== [5/5] Start"
docker compose up -d
docker compose ps --format 'table {{.Service}}\t{{.Status}}'
echo
echo "DONE. Credentials: cat /root/toranit-credentials.txt"
echo "After DNS points here, run: bash /opt/toranit-support/setup-groups.sh"
