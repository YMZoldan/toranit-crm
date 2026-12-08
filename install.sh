#!/bin/bash
# One-line installer:  curl -fsSL https://raw.githubusercontent.com/YMZoldan/toranit-crm/toranit-support/install.sh | bash
set -e
apt-get update -qq && apt-get install -y -qq git curl >/dev/null
if [ -d /opt/toranit-support/.git ]; then git -C /opt/toranit-support pull -q
else git clone -q -b toranit-support --single-branch https://github.com/YMZoldan/toranit-crm /opt/toranit-support; fi
bash /opt/toranit-support/setup.sh
