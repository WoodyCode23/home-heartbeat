"""Whether the last check-in with the watcher got through."""
from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import HeartbeatEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    async_add_entities([WatcherConnected(entry.runtime_data, "watcher_connected")])


class WatcherConnected(HeartbeatEntity, BinarySensorEntity):
    """On while check-ins are getting through. Off means the watcher will soon alert you."""

    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY

    @property
    def available(self) -> bool:
        return True  # "not connected" is the state worth showing, not "unavailable"

    @property
    def is_on(self) -> bool:
        return self.coordinator.last_update_success
