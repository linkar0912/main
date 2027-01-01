# Linkar Valkey service

Linkar uses a dedicated, password-protected Valkey instance for BullMQ.
It is private to Linkar: do not share it with TrackParcel or any other
application, do not assign it a public domain, and do not publish port 6379.
It must share only Linkar's private Dokploy application network with the web
application and worker.

## Runtime contract

- Image: `valkey/valkey:9.1.5-alpine3.25`, the one CI and the local
  `docker-compose.yml` use. The image that runs is set in the Dokploy Compose
- Internal compose hostname: `valkey`
- Stable private hostname: `valkey`
- Application URL: `redis://:<VALKEY_PASSWORD>@valkey:6379/0`
- Application variable: `REDIS_URL`
- Service secret: `VALKEY_PASSWORD`, a unique high-entropy value
- Data volume: `linkar-valkey-data:/data`, an external volume (`linkar-valkey` in
  the local `docker-compose.yml`)
- Persistence: append-only file (AOF) with `everysec` fsync
- Memory: `--maxmemory 384mb --maxmemory-policy noeviction` in a 512 MB container.
  BullMQ needs `noeviction`: with any other policy Valkey would throw jobs away.
  Setting it is a step in `docs/owner-setup.md`
- Network exposure: private only; no `ports:` mapping and no FQDN

Use the stable `valkey` hostname in `REDIS_URL`, never a hostname from another
application. The owner must provide the final password through Dokploy; it does
not belong in this repository. Keep Valkey on Linkar's private network only,
with no published port or FQDN.

## Routine checks

1. Confirm Valkey is running and healthy in Dokploy.
2. Confirm the service has no public port, FQDN, cross-project attachment, or
   cross-application alias, and shares only Linkar's private application
   network.
3. Check `https://app.linkar.in/api/health` with the
   `x-health-token: <HEALTH_DETAIL_TOKEN>` header; require
   `status: "ok"`, `dependencies.database: "ok"`,
   `dependencies.redis: "ok"`, and `worker.heartbeat: "ok"`.
4. Send a controlled Instagram webhook only after the Meta configuration is
   complete, then confirm the worker processes its queued event.

## Backup, upgrade, and rollback

The AOF lives on the named volume. Include that volume in host backups or take
a verified volume snapshot before changing the Valkey image. If an
upgrade is unhealthy, roll the Valkey service back to its previous image and
keep the volume intact. Restore from backup only when the platform recovery
procedure requires it. After recovery, verify Valkey health, `/api/health`, and
one controlled worker delivery.

Within 9.1 the image can be exchanged in both directions on the same volume.
Go back to 9.1.3 or later where possible: 9.1.0 to 9.1.2 do not start on the
volume if a later version has written a stream or list entry of exactly 16,378
bytes. Valkey 9.2 writes a newer file format that no 9.1 version reads, so the
way back from it is the snapshot taken before.
