"""Send a test alert."""
from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .api import HeartbeatError, HeartbeatUnreachable
from .entity import HeartbeatEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    async_add_entities([SendTestAlert(entry.runtime_data, "send_test_alert")])


class SendTestAlert(HeartbeatEntity, ButtonEntity):
    _attr_icon = "mdi:bell-check"

    @property
    def available(self) -> bool:
        return True

    async def async_press(self) -> None:
        try:
            await self.coordinator.client.send_test()
        except HeartbeatUnreachable as err:
            raise HomeAssistantError("The watcher service could not be reached.") from err
        except HeartbeatError as err:
            if err.code == "too_many_tests":
                raise HomeAssistantError("Too many tests. Try again in an hour.") from err
            raise HomeAssistantError(f"The watcher service refused the test: {err.code}") from err
