#!/bin/bash
# Einmalige Einrichtung von georef.geobim.app auf dem Hetzner-Server (wie ifc.geobim.app).
# Auf dem Server als root ausführen:  bash /tmp/georef-deploy-setup/setup-server.sh
# Kann gefahrlos mehrfach laufen. DNS: *.geobim.app zeigt schon auf den Server.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
PUBKEY='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJV5Z9ZJTfLyVgzIVwSK67nFo1sUE6a+dMJ7trCr5KPS claude georef.geobim.app deploy (christof-pc)'
KEYLINE="restrict,command=\"/usr/local/bin/georef-geobim-deploy-ssh\" $PUBKEY"

[ "$(id -u)" = 0 ] || { echo "Bitte als root ausführen" >&2; exit 1; }

echo "== 1/6 Skripte installieren"
install -o root -g root -m 755 "$SRC/georef-geobim-deploy"     /usr/local/bin/georef-geobim-deploy
install -o root -g root -m 755 "$SRC/georef-geobim-deploy-ssh" /usr/local/bin/georef-geobim-deploy-ssh

echo "== 2/6 sudo-Regel für 'deploy'"
id deploy >/dev/null 2>&1 || { echo "User 'deploy' fehlt" >&2; exit 1; }
cat > /etc/sudoers.d/georef-geobim-deploy <<'EOF'
deploy ALL=(root) NOPASSWD: /usr/local/bin/georef-geobim-deploy status, /usr/local/bin/georef-geobim-deploy deploy, /usr/local/bin/georef-geobim-deploy rollback
EOF
chmod 440 /etc/sudoers.d/georef-geobim-deploy
visudo -c -q || { echo "sudoers fehlerhaft — Datei wird entfernt" >&2; rm -f /etc/sudoers.d/georef-geobim-deploy; exit 1; }

echo "== 3/6 Schlüssel in ~deploy/.ssh/authorized_keys"
DHOME="$(getent passwd deploy | cut -d: -f6)"
if grep -qF "$PUBKEY" "$DHOME/.ssh/authorized_keys"; then
  echo "   schon eingetragen"
else
  echo "$KEYLINE" >> "$DHOME/.ssh/authorized_keys"
  echo "   eingetragen"
fi

echo "== 4/6 Erster Deploy (klont und baut nach /var/www/georef-geobim)"
/usr/local/bin/georef-geobim-deploy deploy

echo "== 5/6 Apache-Vhost (HTTP)"
install -o root -g root -m 644 "$SRC/georef.geobim.app.conf" /etc/apache2/sites-available/georef.geobim.app.conf
a2ensite -q georef.geobim.app
apache2ctl configtest
systemctl reload apache2

echo "== 6/6 Zertifikat (Let's Encrypt) und Umleitung auf HTTPS"
if [ -f /etc/letsencrypt/live/georef.geobim.app/fullchain.pem ]; then
  echo "   Zertifikat vorhanden"
else
  certbot --apache --non-interactive --redirect -d georef.geobim.app
fi
apache2ctl configtest
systemctl reload apache2

echo
/usr/local/bin/georef-geobim-deploy status
echo "Fertig: https://georef.geobim.app"
