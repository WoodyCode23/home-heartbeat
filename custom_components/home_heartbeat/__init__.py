"""Home Heartbeat: an outside watcher tells you when your Home Assistant goes quiet.

Home Assistant checks in with a small service once a minute. If the check-ins stop (power cut,
internet, router, or Home Assistant itself), the service sends a message to the Discord
channel or ntfy topic you chose, and another when it is back.
"""
from __future__ import annotations

from datetime import datetime, timedelta
import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from .api import HeartbeatAuthError, HeartbeatClient, HeartbeatError, HeartbeatUnreachable
from .const import (
    BEAT_INTERVAL_SECONDS,
    CONF_CHANNEL_TYPE,
    CONF_DESTINATION,
    CONF_GRACE_MINUTES,
    CONF_HOME_NAME,
    CONF_INVITE_KEY,
    CONF_MONITOR_ID,
    CONF_SERVER,
    CONF_TOKEN,
    DOMAIN,
    PROCESS_STARTED_MS,
)

_LOGGER = logging.getLogger(__name__)

PLATFORMS = ["binary_sensor", "sensor", "button"]


class HeartbeatCoordinator(DataUpdateCoordinator[datetime]):
    """Checks in once a minute. Its data is the time of the last accepted check-in."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry, client: HeartbeatClient) -> None:
        super().__init__(
            hass,
            _LOGGER,
            name=DOMAIN,
            update_interval=timedelta(seconds=BEAT_INTERVAL_SECONDS),
            config_entry=entry,
        )
        self.entry = entry
        self.client = client

    async def _async_update_data(self) -> datetime:
        try:
            try:
                await self.client.beat(PROCESS_STARTED_MS)
            except HeartbeatAuthError:
                # The service forgot us (monitors silent for a long time are removed). Sign up
                # again with the settings we already have; nothing for the user to do.
                await self._async_sign_up_again()
                await self.client.beat(PROCESS_STARTED_MS)
        except HeartbeatUnreachable as err:
            raise UpdateFailed(f"Watcher service unreachable: {err}") from err
        except HeartbeatError as err:
            raise UpdateFailed(f"Watcher service refused the check-in: {err.code}") from err
        return dt_util.utcnow()

    async def _async_sign_up_again(self) -> None:
        data = self.entry.data
        _LOGGER.warning("The watcher service no longer knew this home; signing up again")
        self.client.token = None
        monitor_id = await self.client.register(
            data[CONF_HOME_NAME], self.hass.config.time_zone, data.get(CONF_INVITE_KEY, "")
        )
        await self.client.configure(
            name=data[CONF_HOME_NAME],
            tz=self.hass.config.time_zone,
            grace_minutes=data[CONF_GRACE_MINUTES],
            channel_type=data[CONF_CHANNEL_TYPE],
            destination=data[CONF_DESTINATION],
        )
        self.hass.config_entries.async_update_entry(
            self.entry,
            data={**data, CONF_TOKEN: self.client.token, CONF_MONITOR_ID: monitor_id},
        )


def _client(hass: HomeAssistant, entry: ConfigEntry) -> HeartbeatClient:
    return HeartbeatClient(
        async_get_clientsession(hass), entry.data[CONF_SERVER], entry.data[CONF_TOKEN]
    )


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    coordinator = HeartbeatCoordinator(hass, entry, _client(hass, entry))
    # A first check-in that fails must not block setup: being cut off is exactly when this
    # integration should still be loaded and trying.
    await coordinator.async_refresh()
    entry.runtime_data = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Deleting the integration deletes the monitor, so no alert fires for a removed setup."""
    try:
        await _client(hass, entry).delete()
    except (HeartbeatError, HeartbeatUnreachable) as err:
        _LOGGER.warning(
            "Could not remove the monitor from the watcher service (%s). It will send one "
            "'unreachable' message and is deleted automatically after 60 quiet days",
            err,
        )
