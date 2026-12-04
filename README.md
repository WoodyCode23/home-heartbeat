# Home Heartbeat

Get a message when your Home Assistant goes quiet, and another when it is back.

Home Assistant cannot tell you that it is down, that the power is out, or that the internet is gone: the thing that would send the alert is the thing that stopped. Home Heartbeat fixes that with a watcher outside your home. Home Assistant checks in with it once a minute. When the check-ins stop, the watcher messages you.

> **Status: early preview.** Sign-ups are by invitation while it is being tried out.

## What you get

- **"Wood House is unreachable."** Sent after the quiet time you choose (5 minutes by default). It means a power cut, the internet, the router, or Home Assistant itself.
- **"Wood House is back."** With how long it was out, and whether Home Assistant restarted or only the connection was lost.
- **No account.** There is nothing to sign up for. You add the integration and say where alerts go.
- **Free.** Alerts go to a Discord channel or to your phone through the free [ntfy](https://ntfy.sh) app.
- Restarts and short blips stay quiet, because they are shorter than the quiet time.

## Install

Home Assistant 2026.11 and newer: **Settings**, **Marketplace**, **Add from link**, enter this repository's address, install, restart. On older versions add it to HACS as a custom repository (type Integration).

Then **Settings**, **Devices and services**, **Add integration**, **Home Heartbeat**.

## Set up

1. **Name of this home.** It appears in the messages.
2. **Send alerts to:**
   - **A Discord channel.** In your server: Edit channel, Integrations, Webhooks, New webhook, Copy webhook URL. Paste that address.
   - **My phone, with the free ntfy app.** Install ntfy, subscribe to a topic name only you would guess (for example `wood-house-7fk2q`), and type that name.
3. **Alert after this many quiet minutes.** 5 is a good start.

A test message is sent when you press Submit, so you know it works before you need it.

## Entities

| Entity | What it shows |
|---|---|
| `binary_sensor.home_heartbeat_watcher_connected` | On while check-ins are getting through |
| `sensor.home_heartbeat_last_check_in` | When the watcher last heard from this Home Assistant |
| `button.home_heartbeat_send_test_alert` | Sends a test message |

## Good to know

- An alert tells you your home is unreachable. It cannot tell you why until it is back.
- If the internet at home is down, you get the message on your phone only if the phone has a connection of its own (mobile data).
- This is a convenience, not an alarm system. Do not rely on it for safety. See [TERMS.md](TERMS.md).
- At most 20 alerts a day are sent for one home, so a flapping connection cannot flood you.
- Removing the integration deletes your home from the watcher. A home that stays silent for 60 days is deleted automatically.

## What the watcher knows about you

The name you typed, your time zone (to show local times), where to send alerts, and when your Home Assistant last checked in. No account, no email address, no location, nothing about your devices. Details in [PRIVACY.md](PRIVACY.md).

## Run your own watcher

The service is in [`service/`](service) and has no dependencies beyond Node 22. Run `node src/server.js` behind a web server with HTTPS, then turn on Advanced mode in Home Assistant and enter its address when you add the integration.

To see how much your watcher is used, set `HEARTBEAT_STATS_KEY` and read `GET /v1/stats` with the header `X-Stats-Key`. It returns totals only (homes signed up, checking in, unreachable, messages sent), never anything about one home. Without the key set, that address does not exist.

## Development

```
pip install -r requirements_test.txt
pytest                                                  # the integration
cd service && node --no-warnings --test test/core.test.js   # the watcher
```

## License

MIT. See the LICENSE file.
