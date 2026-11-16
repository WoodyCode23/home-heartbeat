"""Set up Home Heartbeat: no account, just where alerts should go."""
from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import selector
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import HeartbeatClient, HeartbeatError, HeartbeatUnreachable
from .const import (
    CHANNEL_DISCORD,
    CHANNEL_TYPES,
    CONF_CHANNEL_TYPE,
    CONF_DESTINATION,
    CONF_GRACE_MINUTES,
    CONF_HOME_NAME,
    CONF_INVITE_KEY,
    CONF_MONITOR_ID,
    CONF_SERVER,
    CONF_TOKEN,
    DEFAULT_GRACE_MINUTES,
    DEFAULT_SERVER,
    DOMAIN,
    MAX_GRACE_MINUTES,
    MIN_GRACE_MINUTES,
)

_CHANNEL = selector.SelectSelector(
    selector.SelectSelectorConfig(
        options=CHANNEL_TYPES,
        mode=selector.SelectSelectorMode.LIST,
        translation_key="channel_type",
    )
)
_GRACE = vol.All(vol.Coerce(int), vol.Range(min=MIN_GRACE_MINUTES, max=MAX_GRACE_MINUTES))


def _settings_schema(defaults: dict[str, Any]) -> dict:
    return {
        vol.Required(CONF_HOME_NAME, default=defaults[CONF_HOME_NAME]): str,
        vol.Required(CONF_CHANNEL_TYPE, default=defaults[CONF_CHANNEL_TYPE]): _CHANNEL,
        vol.Required(
            CONF_DESTINATION, description={"suggested_value": defaults.get(CONF_DESTINATION)}
        ): str,
        vol.Required(CONF_GRACE_MINUTES, default=defaults[CONF_GRACE_MINUTES]): _GRACE,
    }


def _error_key(err: Exception) -> tuple[str, str]:
    """Which field an error belongs to, and its translation key."""
    if isinstance(err, HeartbeatUnreachable):
        return "base", "cannot_connect"
    code = getattr(err, "code", "")
    if code == "bad_channel":
        return CONF_DESTINATION, "bad_destination"
    if code == "closed":
        return CONF_INVITE_KEY, "invite_needed"
    if code in ("slow_down", "too_many_tests"):
        return "base", "slow_down"
    if code == "full":
        return "base", "full"
    return "base", "unknown"


async def _apply(hass: HomeAssistant, client: HeartbeatClient, values: dict[str, Any]) -> None:
    await client.configure(
        name=values[CONF_HOME_NAME].strip(),
        tz=hass.config.time_zone,
        grace_minutes=values[CONF_GRACE_MINUTES],
        channel_type=values[CONF_CHANNEL_TYPE],
        destination=values[CONF_DESTINATION],
    )


class HomeHeartbeatConfigFlow(ConfigFlow, domain=DOMAIN):
    """One step: name the home, say where alerts go. The first message is a test."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            server = (user_input.get(CONF_SERVER) or DEFAULT_SERVER).strip().rstrip("/")
            invite = (user_input.get(CONF_INVITE_KEY) or "").strip()
            client = HeartbeatClient(async_get_clientsession(self.hass), server)
            try:
                monitor_id = await client.register(
                    user_input[CONF_HOME_NAME].strip(), self.hass.config.time_zone, invite
                )
                try:
                    await _apply(self.hass, client, user_input)
                    await client.send_test()
                except (HeartbeatError, HeartbeatUnreachable):
                    # Do not leave a half-made monitor behind on the service.
                    try:
                        await client.delete()
                    except (HeartbeatError, HeartbeatUnreachable):
                        pass
                    raise
            except (HeartbeatError, HeartbeatUnreachable) as err:
                field, key = _error_key(err)
                errors[field] = key
            else:
                return self.async_create_entry(
                    title=user_input[CONF_HOME_NAME].strip(),
                    data={
                        CONF_SERVER: server,
                        CONF_TOKEN: client.token,
                        CONF_MONITOR_ID: monitor_id,
                        CONF_INVITE_KEY: invite,
                        CONF_HOME_NAME: user_input[CONF_HOME_NAME].strip(),
                        CONF_CHANNEL_TYPE: user_input[CONF_CHANNEL_TYPE],
                        CONF_DESTINATION: user_input[CONF_DESTINATION].strip(),
                        CONF_GRACE_MINUTES: user_input[CONF_GRACE_MINUTES],
                    },
                )

        given = user_input or {}
        defaults = {
            CONF_HOME_NAME: given.get(CONF_HOME_NAME) or self.hass.config.location_name or "Home",
            CONF_CHANNEL_TYPE: given.get(CONF_CHANNEL_TYPE, CHANNEL_DISCORD),
            CONF_DESTINATION: given.get(CONF_DESTINATION),
            CONF_GRACE_MINUTES: given.get(CONF_GRACE_MINUTES, DEFAULT_GRACE_MINUTES),
        }
        schema = _settings_schema(defaults)
        schema[
            vol.Optional(CONF_INVITE_KEY, description={"suggested_value": given.get(CONF_INVITE_KEY)})
        ] = str
        if self.show_advanced_options:
            schema[vol.Optional(CONF_SERVER, default=given.get(CONF_SERVER, DEFAULT_SERVER))] = str
        return self.async_show_form(step_id="user", data_schema=vol.Schema(schema), errors=errors)

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return HomeHeartbeatOptionsFlow()


class HomeHeartbeatOptionsFlow(OptionsFlow):
    """Change the name, where alerts go, or how long to wait. Sends a test to confirm."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        entry = self.config_entry
        errors: dict[str, str] = {}
        if user_input is not None:
            client = entry.runtime_data.client
            try:
                await _apply(self.hass, client, user_input)
                await client.send_test()
            except (HeartbeatError, HeartbeatUnreachable) as err:
                field, key = _error_key(err)
                errors[field if field != CONF_INVITE_KEY else "base"] = key
            else:
                self.hass.config_entries.async_update_entry(
                    entry,
                    title=user_input[CONF_HOME_NAME].strip(),
                    data={
                        **entry.data,
                        CONF_HOME_NAME: user_input[CONF_HOME_NAME].strip(),
                        CONF_CHANNEL_TYPE: user_input[CONF_CHANNEL_TYPE],
                        CONF_DESTINATION: user_input[CONF_DESTINATION].strip(),
                        CONF_GRACE_MINUTES: user_input[CONF_GRACE_MINUTES],
                    },
                )
                return self.async_create_entry(data={})

        defaults = {**entry.data, **(user_input or {})}
        return self.async_show_form(
            step_id="init", data_schema=vol.Schema(_settings_schema(defaults)), errors=errors
        )
