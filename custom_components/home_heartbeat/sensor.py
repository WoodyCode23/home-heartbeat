"""When the watcher last heard from this Home Assistant."""
from __future__ import annotations

from datetime import datetime

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import HeartbeatEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    async_add_entities([LastCheckIn(entry.runtime_data, "last_check_in")])


class LastCheckIn(HeartbeatEntity, SensorEntity):
    _attr_device_class = SensorDeviceClass.TIMESTAMP

    def __init__(self, coordinator, key: str) -> None:
        super().__init__(coordinator, key)
        self._last: datetime | None = None

    @property
    def available(self) -> bool:
        return True  # keeps showing the last good time while the connection is out

    @property
    def native_value(self) -> datetime | None:
        if self.coordinator.last_update_success and self.coordinator.data is not None:
            self._last = self.coordinator.data
        return self._last
