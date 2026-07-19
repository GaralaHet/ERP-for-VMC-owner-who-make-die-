# ERP-for-VMC-owner-who-make-die-

Molding Factory App manages orders, dies, BOM, and production in one place.

## Run locally

```bash
npm install
npm start
```

Open `http://localhost:3000` (or `http://<your-lan-ip>:3000` on same WiFi).

## Docker / Synology NAS

```bash
docker compose up -d --build
```

App will be available on port `4400` (mapped to container `3000`).

## Data and backup

- All app data is stored in one JSON file: `data.json`.
- In Docker mode, it is stored in `./data/data.json` via bind mount.
- Back up this file regularly to another disk/cloud.
- The hosting machine/NAS must remain powered on for users to access the app.
