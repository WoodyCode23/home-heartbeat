"""Shared fixtures."""
import sys

import pytest

if sys.platform == "win32":
    # The harness blocks sockets, but the Windows event loop needs a loopback pair.
    import pytest_socket

    pytest_socket.disable_socket = lambda *a, **k: None
    pytest_socket.socket_allow_hosts = lambda *a, **k: None

from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.home_heartbeat.const import DOMAIN

SERVER = "https://hb.test"
HOOK = "https://discord.com/api/webhooks/123456789012345678/" + "a" * 68


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations):
    yield


@pytest.fixture(autouse=True)
async def home(hass):
    await hass.config.async_set_time_zone("America/New_York")
    hass.config.location_name = "Wood House"


def entry(**overrides):
    return MockConfigEntry(
        domain=DOMAIN,
        title="Wood House",
        data={
            "server": SERVER,
            "token": "tok-1",
            "monitor_id": "mon-1",
            "invite_key": "",
            "home_name": "Wood House",
            "channel_type": "discord",
            "destination": HOOK,
            "grace_minutes": 5,
            **overrides,
        },
    )


def calls(aioclient_mock, method, path):
    """Recorded requests to one endpoint as (json body, headers)."""
    return [
        (c[2], c[3])
        for c in aioclient_mock.mock_calls
        if c[0].upper() == method and str(c[1]) == SERVER + path
    ]
