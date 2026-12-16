# georef.geobim.app auf dem Hetzner-Server

Wie ifc.geobim.app: der Server baut selbst aus `main` des Forks
`geobim-app/ifc-georeferencer`, Apache liefert `/var/www/georef-geobim/dist` aus.
DNS: `*.geobim.app` (INWX) zeigt schon auf den Server.

## Deploy

Mit dem eingeschränkten Schlüssel (`~/.ssh/georef_geobim_deploy`, Alias in `~/.ssh/config`):

```
ssh georef-deploy status     # Commit, Alter von dist, lokale Änderungen
ssh georef-deploy deploy     # git pull (ff-only), npm ci, tsc, vite build, dist tauschen
ssh georef-deploy rollback   # dist und dist.prev tauschen
```

Der Schlüssel darf nur diese drei Befehle (Forced Command
`/usr/local/bin/georef-geobim-deploy-ssh` → sudo `/usr/local/bin/georef-geobim-deploy`).

## Einrichtung (einmalig, als root)

```
scp -r deploy/hetzner geobim-admin:/tmp/georef-deploy-setup
ssh geobim-admin bash /tmp/georef-deploy-setup/setup-server.sh
```

Installiert die Skripte und die sudo-Regel, trägt den Schlüssel beim User `deploy`
ein, macht den ersten Deploy, legt den Vhost an und holt das Zertifikat.

## Build-Variablen

Stehen in `.env` im Repo (nichts davon ist geheim): `VITE_SITE_URL` und
`VITE_CESIUM_ION_OAUTH_CLIENT_ID` (ion-OAuth-App 2564 „georef.geobim.app“).

Die GitHub-Pages-Action aus Upstream (`.github/workflows/deploy.yml`) läuft im
Fork nicht (Actions sind für den Fork nicht eingeschaltet). Nicht einschalten.
