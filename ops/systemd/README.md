# systemd units for the uBid deployment

The live units under `/etc/systemd/system/` are the ones that run. These are the
tracked copies, so the deployment can be rebuilt from the repository alone.

They carry **no secrets**: `mercur-api.service` reads its environment from
`apps/api/.env`, which is deliberately untracked. See `docs/ubid/PRESERVATION.md`
for what is and is not covered by the backup.

To restore:

    sudo cp ops/systemd/mercur-api.service        /etc/systemd/system/
    sudo cp ops/systemd/mercur-storefront.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now mercur-api mercur-storefront

If you change a unit in `/etc`, copy it back here in the same change. A live-only
edit is lost the moment the machine is.
