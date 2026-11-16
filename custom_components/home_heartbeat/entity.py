"""Shared base for Home Heartbeat entities."""
from __future__ import annotations

from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from . import HeartbeatCoordinator
from .const import DOMAIN


class HeartbeatEntity(CoordinatorEntity[HeartbeatCoordinator]):
    _attr_has_entity_name = True

    def __init__(self, coordinator: HeartbeatCoordinator, key: str) -> None:
        super().__init__(coordinator)
        entry = coordinator.entry
        self._attr_translation_key = key
        self._attr_unique_id = f"{entry.entry_id}_{key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)},
            name="Home Heartbeat",
            manufacturer="Home Heartbeat",
            entry_type=DeviceEntryType.SERVICE,
        )
