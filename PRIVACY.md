# Privacy (draft)

> Draft written for review. Have it checked before the service opens to the public.

## What the watcher stores about a home

- The **name** you typed for the home.
- Your Home Assistant **time zone**, so times in messages are local.
- **Where alerts go:** the Discord webhook address or the ntfy topic you entered.
- **When it last checked in**, whether it is currently reachable, and how many alerts were sent today.
- A one-way hash of the secret token your Home Assistant uses. The token itself is not stored.

## What it does not store

No account, no email address, no phone number, no location, nothing about your devices, entities or automations. Check-ins carry only the time your Home Assistant started.

Your internet address is used in memory to limit sign-ups and floods. It is not written to the database, and the web server keeps no log of normal requests to the service. Requests refused for flooding are logged with their address, as on any web server.

## Who sees your alerts

Alerts are sent to the destination you chose and nowhere else: Discord (for a webhook) or ntfy.sh (for a topic). Their own privacy policies apply to what they receive. Anyone who knows an ntfy topic name can read it, so pick one that cannot be guessed.

## How long it is kept

Until you remove the integration, which deletes the home at once. A home that sends no check-in for 60 days is deleted automatically. Queued messages are deleted when sent or after a few failed tries.

## Sharing

Nothing is sold or shared. There are no ads and no analytics.
