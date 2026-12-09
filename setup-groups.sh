#!/bin/bash
# Toranit Support - step 2 (after DNS works): device groups
set -e
cd /opt/toranit-support
sed -i -E 's/^(GROUP_(QUICK|PERSIST))=([^"].* .*)$/\1="\3"/' .env
set -a; . ./.env; set +a
echo "== Waiting for https://$MESH_DOMAIN ..."
for i in $(seq 1 60); do curl -fsS -o /dev/null "https://$MESH_DOMAIN/" && break; sleep 5; done
docker compose restart meshcentral >/dev/null; sleep 20
CTL() { docker compose exec -T portal node node_modules/meshcentral/meshctrl.js "$@" --url "wss://$MESH_DOMAIN" --loginuser "$MESH_USER" --loginpass "$MESH_PASS"; }
# consent 120 = prompt desktop/terminal/files + toolbar ; features 1 = auto-remove on disconnect
CTL adddevicegroup --name "$GROUP_QUICK" --desc "One-time, no install" --features 1 --consent 120
CTL adddevicegroup --name "$GROUP_PERSIST" --desc "One-time, survives reboot" --consent 120
CTL addusertodevicegroup --group "$GROUP_QUICK" --userid "$MESH_ADMIN_USER" --fullrights
CTL addusertodevicegroup --group "$GROUP_PERSIST" --userid "$MESH_ADMIN_USER" --fullrights
CTL listdevicegroups
echo "DONE"
