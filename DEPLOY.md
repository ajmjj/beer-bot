# Deploy

The bot runs 24/7 on a VPS as a systemd service (`beer-bot.service`) from a
git checkout at `/home/deploy/beer-bot`. Deploying an update = pull + restart.

> Host IP and SSH user are intentionally kept out of this file. Set `BEER_BOT_HOST`
> in your shell (e.g. `export BEER_BOT_HOST=deploy@<vps-ip>`) or just type the host.

## Update the bot

```bash
ssh "$BEER_BOT_HOST"                 # log in as the deploy user (never root)
cd /home/deploy/beer-bot
git pull
npm ci                               # only if package-lock.json changed
sudo systemctl restart beer-bot
systemctl status beer-bot --no-pager # confirm active (running)
```

Watch it reconnect:

```bash
journalctl -u beer-bot -f            # expect: "egress: <ip>" then "connected"
```

## Gotchas

- **Egress guard.** An `ExecStartPre` check refuses to start unless outbound
  traffic exits via the home WireGuard tunnel (i.e. the egress IP is *not* the
  VPS's own IP). If the service won't start, the tunnel is down — fix that
  first, it's not the code.
- **Don't SSH as root.** A system update once set `PermitRootLogin no` and it
  looked like a key problem. Use the `deploy` user + `sudo`.
- **Config lives in `.env`** on the VPS (not in git). No env changes are needed
  for a normal code update.

## Recovering from a long outage

Catch up **before** restarting the bot, so the backfill runs with nothing else
writing and passes its typo check first.

```bash
sudo systemctl stop beer-bot
node scripts/sync-gaps.js --since=2026-11-30 --dry-run   # a date just before the outage
node scripts/sync-gaps.js --since=2026-11-30 --cached    # writes exactly what the preview showed
node scripts/fill-push-names.js --apply                  # history has no display names; fill known ones
sudo systemctl start beer-bot
npm run gaps                                             # what is still missing
```

- The first run prints a QR code: this links a second device, separate from the bot's.
- Without `--since`, only gaps from the last 5 days are chased.
- `[held]` posts do not fit the group's running count (likely typos) and are not
  inserted. `[reused]` posts repeat a number someone else already has. Both are
  listed in `sync-report.txt`; add a real one with `scripts/insert-beer.js`.
- If it asks for a new group message, send one from your phone.
- WhatsApp sends history only when a device is first linked. If the outage is not
  covered, log the sync device out on your phone, move `.baileys_auth.sync` aside
  and run the preview again to re-link. Crawls accumulate in `.sync-crawl.json`.
- Add `--export=chat_exports/_chat.txt` to also use a chat export. It fills what
  WhatsApp did not send; senders that cannot be identified are listed, not guessed.
  Repeat the option to add another group member's export.
- If the group counted some numbers twice and later skipped as many, add
  `--reassign=35338-35438:35447-35546` (repeated range : skipped range).
- Only write once it says `Complete`, using the same options plus `--cached`.
- If the bot itself was logged out, re-pair it (see README, "Remote re-pair").
