"""Home Heartbeat: setup, check-ins, self-repair, settings, removal."""
from datetime import timedelta
import json
from pathlib import Path

import aiohttp
import pytest

from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import HomeAssistantError
from homeassistant.util import dt as dt_util

from pytest_homeassistant_custom_component.common import async_fire_time_changed

from custom_components.home_heartbeat.const import DOMAIN, PROCESS_STARTED_MS

from .conftest import HOOK, SERVER, calls, entry

COMPONENT = Path(__file__).parent.parent / "custom_components" / "home_heartbeat"
FORM = {
    "home_name": " Wood House ",
    "channel_type": "discord",
    "destination": f" {HOOK} ",
    "grace_minutes": 5,
}


def service_up(mock, *, register=201, configure=200, test=200, beat=200):
    mock.post(f"{SERVER}/v1/monitors", status=register, json={"id": "mon-1", "token": "tok-1"} if register == 201 else {"error": "closed"})
    mock.patch(f"{SERVER}/v1/monitor", status=configure, json={"ok": True} if configure == 200 else {"error": "bad_channel", "message": "nope"})
    mock.post(f"{SERVER}/v1/test", status=test, json={"ok": True} if test == 200 else {"error": "too_many_tests"})
    mock.post(f"{SERVER}/v1/beat", status=beat, json={"ok": True, "grace_s": 300})
    mock.delete(f"{SERVER}/v1/monitor", json={"ok": True})


async def start_flow(hass, values, advanced=True):
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": "user", "show_advanced_options": advanced}
    )
    assert result["type"] is FlowResultType.FORM
    return await hass.config_entries.flow.async_configure(result["flow_id"], values)


async def tick(hass, freezer, seconds=61):
    freezer.tick(timedelta(seconds=seconds))
    async_fire_time_changed(hass, dt_util.utcnow())
    await hass.async_block_till_done()


# ---------- setting it up ----------


async def test_setup_signs_up_configures_tests_and_starts_checking_in(hass, aioclient_mock):
    service_up(aioclient_mock)
    result = await start_flow(hass, {**FORM, "server": SERVER + "/"})
    await hass.async_block_till_done()

    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "Wood House"
    assert result["data"] == {
        "server": SERVER,
        "token": "tok-1",
        "monitor_id": "mon-1",
        "invite_key": "",
        "home_name": "Wood House",
        "channel_type": "discord",
        "destination": HOOK,
        "grace_minutes": 5,
    }
    (signup, signup_headers), = calls(aioclient_mock, "POST", "/v1/monitors")
    assert signup == {"name": "Wood House", "tz": "America/New_York"}
    assert "X-Registration-Key" not in signup_headers
    (settings, settings_headers), = calls(aioclient_mock, "PATCH", "/v1/monitor")
    assert settings == {
        "name": "Wood House",
        "tz": "America/New_York",
        "grace_s": 300,
        "channels": [{"type": "discord", "url": HOOK}],
    }
    assert settings_headers["Authorization"] == "Bearer tok-1"
    assert len(calls(aioclient_mock, "POST", "/v1/test")) == 1
    (beat, _), = calls(aioclient_mock, "POST", "/v1/beat")
    assert beat == {"started_at": PROCESS_STARTED_MS}

    assert hass.states.get("binary_sensor.home_heartbeat_watcher_connected").state == "on"
    assert hass.states.get("sensor.home_heartbeat_last_check_in").state not in ("unknown", "unavailable")
    assert hass.states.get("button.home_heartbeat_send_test_alert") is not None


async def test_ntfy_topic_and_invite_key_are_sent(hass, aioclient_mock):
    service_up(aioclient_mock)
    result = await start_flow(
        hass,
        {**FORM, "channel_type": "ntfy", "destination": "wood-house-7fK2q", "invite_key": " key-123 ", "server": SERVER},
    )
    await hass.async_block_till_done()
    assert result["type"] is FlowResultType.CREATE_ENTRY and result["data"]["invite_key"] == "key-123"
    assert calls(aioclient_mock, "POST", "/v1/monitors")[0][1]["X-Registration-Key"] == "key-123"
    assert calls(aioclient_mock, "PATCH", "/v1/monitor")[0][0]["channels"] == [
        {"type": "ntfy", "topic": "wood-house-7fK2q"}
    ]


async def test_bad_destination_shows_on_the_field_and_leaves_nothing_behind(hass, aioclient_mock):
    service_up(aioclient_mock, configure=400)
    result = await start_flow(hass, {**FORM, "destination": "https://example.com/x", "server": SERVER})
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"destination": "bad_destination"}
    assert len(calls(aioclient_mock, "DELETE", "/v1/monitor")) == 1  # the half-made monitor is removed
    assert not hass.config_entries.async_entries(DOMAIN)


async def test_closed_signups_ask_for_an_invite(hass, aioclient_mock):
    service_up(aioclient_mock, register=403)
    result = await start_flow(hass, {**FORM, "server": SERVER})
    assert result["errors"] == {"invite_key": "invite_needed"}


async def test_service_unreachable_during_setup(hass, aioclient_mock):
    aioclient_mock.post(f"{SERVER}/v1/monitors", exc=aiohttp.ClientConnectionError("down"))
    result = await start_flow(hass, {**FORM, "server": SERVER})
    assert result["errors"] == {"base": "cannot_connect"}


async def test_grace_must_be_sensible(hass):
    from homeassistant.data_entry_flow import InvalidData

    for minutes in (1, 5000):
        with pytest.raises(InvalidData):
            await start_flow(hass, {**FORM, "grace_minutes": minutes})


async def test_only_one_can_be_set_up(hass, aioclient_mock):
    service_up(aioclient_mock)
    e = entry()
    e.add_to_hass(hass)
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": "user"})
    assert result["type"] is FlowResultType.ABORT and result["reason"] == "single_instance_allowed"


# ---------- running ----------


async def test_checks_in_every_minute(hass, aioclient_mock, freezer):
    service_up(aioclient_mock)
    e = entry()
    e.add_to_hass(hass)
    assert await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()
    assert len(calls(aioclient_mock, "POST", "/v1/beat")) == 1
    await tick(hass, freezer)
    await tick(hass, freezer)
    beats = calls(aioclient_mock, "POST", "/v1/beat")
    assert len(beats) == 3
    assert all(body == {"started_at": PROCESS_STARTED_MS} for body, _ in beats)
    assert all(headers["Authorization"] == "Bearer tok-1" for _, headers in beats)


async def test_loads_while_cut_off_and_recovers_by_itself(hass, aioclient_mock, freezer):
    """Being cut off is exactly when this must still load and keep trying."""
    aioclient_mock.post(f"{SERVER}/v1/beat", exc=aiohttp.ClientConnectionError("no internet"))
    e = entry()
    e.add_to_hass(hass)
    assert await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()
    assert e.state.value == "loaded"
    assert hass.states.get("binary_sensor.home_heartbeat_watcher_connected").state == "off"
    assert hass.states.get("sensor.home_heartbeat_last_check_in").state == "unknown"

    aioclient_mock.clear_requests()
    service_up(aioclient_mock)
    await tick(hass, freezer)
    assert hass.states.get("binary_sensor.home_heartbeat_watcher_connected").state == "on"
    good = hass.states.get("sensor.home_heartbeat_last_check_in").state
    assert good != "unknown"

    # Cut off again: the sensor keeps the last good time instead of going blank.
    aioclient_mock.clear_requests()
    aioclient_mock.post(f"{SERVER}/v1/beat", status=502, text="bad gateway")
    await tick(hass, freezer)
    assert hass.states.get("binary_sensor.home_heartbeat_watcher_connected").state == "off"
    assert hass.states.get("sensor.home_heartbeat_last_check_in").state == good


async def test_signs_up_again_when_the_service_forgot_this_home(hass, aioclient_mock):
    aioclient_mock.post(f"{SERVER}/v1/beat", status=401, json={"error": "unauthorized"})
    aioclient_mock.post(f"{SERVER}/v1/monitors", status=201, json={"id": "mon-2", "token": "tok-2"})
    aioclient_mock.patch(f"{SERVER}/v1/monitor", json={"ok": True})
    e = entry(invite_key="key-123")
    e.add_to_hass(hass)
    assert await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()

    assert e.data["token"] == "tok-2" and e.data["monitor_id"] == "mon-2"
    assert calls(aioclient_mock, "POST", "/v1/monitors")[0][1]["X-Registration-Key"] == "key-123"
    settings, headers = calls(aioclient_mock, "PATCH", "/v1/monitor")[0]
    assert headers["Authorization"] == "Bearer tok-2"
    assert settings["channels"] == [{"type": "discord", "url": HOOK}] and settings["grace_s"] == 300
    # The retried check-in used the new token. (It is refused again here only because the
    # mock always answers 401; no test message is sent on a silent re-sign-up.)
    assert calls(aioclient_mock, "POST", "/v1/beat")[-1][1]["Authorization"] == "Bearer tok-2"
    assert not calls(aioclient_mock, "POST", "/v1/test")


async def test_test_button(hass, aioclient_mock):
    service_up(aioclient_mock)
    e = entry()
    e.add_to_hass(hass)
    await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()
    await hass.services.async_call(
        "button", "press", {"entity_id": "button.home_heartbeat_send_test_alert"}, blocking=True
    )
    assert len(calls(aioclient_mock, "POST", "/v1/test")) == 1

    aioclient_mock.clear_requests()
    service_up(aioclient_mock, test=429)
    with pytest.raises(HomeAssistantError, match="Too many tests"):
        await hass.services.async_call(
            "button", "press", {"entity_id": "button.home_heartbeat_send_test_alert"}, blocking=True
        )


# ---------- settings and removal ----------


async def test_settings_change_is_sent_tested_and_saved(hass, aioclient_mock):
    service_up(aioclient_mock)
    e = entry()
    e.add_to_hass(hass)
    await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()
    aioclient_mock.mock_calls.clear()

    result = await hass.config_entries.options.async_init(e.entry_id)
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {"home_name": "Lake House", "channel_type": "ntfy", "destination": "lake-house-9xQ", "grace_minutes": 10},
    )
    await hass.async_block_till_done()
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert calls(aioclient_mock, "PATCH", "/v1/monitor")[0][0] == {
        "name": "Lake House",
        "tz": "America/New_York",
        "grace_s": 600,
        "channels": [{"type": "ntfy", "topic": "lake-house-9xQ"}],
    }
    assert len(calls(aioclient_mock, "POST", "/v1/test")) == 1
    assert e.title == "Lake House"
    assert (e.data["channel_type"], e.data["destination"], e.data["grace_minutes"]) == ("ntfy", "lake-house-9xQ", 10)
    assert e.data["token"] == "tok-1"


async def test_refused_settings_change_saves_nothing(hass, aioclient_mock):
    service_up(aioclient_mock)
    e = entry()
    e.add_to_hass(hass)
    await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()
    aioclient_mock.clear_requests()
    service_up(aioclient_mock, configure=400)
    result = await hass.config_entries.options.async_init(e.entry_id)
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {"home_name": "Wood House", "channel_type": "discord", "destination": "nope", "grace_minutes": 5},
    )
    assert result["errors"] == {"destination": "bad_destination"}
    assert e.data["destination"] == HOOK


async def test_removing_the_integration_deletes_the_monitor(hass, aioclient_mock):
    service_up(aioclient_mock)
    e = entry()
    e.add_to_hass(hass)
    await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()
    await hass.config_entries.async_remove(e.entry_id)
    await hass.async_block_till_done()
    (_, headers), = calls(aioclient_mock, "DELETE", "/v1/monitor")
    assert headers["Authorization"] == "Bearer tok-1"


async def test_removal_survives_an_unreachable_service(hass, aioclient_mock):
    service_up(aioclient_mock)
    e = entry()
    e.add_to_hass(hass)
    await hass.config_entries.async_setup(e.entry_id)
    await hass.async_block_till_done()
    aioclient_mock.clear_requests()
    aioclient_mock.delete(f"{SERVER}/v1/monitor", exc=aiohttp.ClientConnectionError("down"))
    assert (await hass.config_entries.async_remove(e.entry_id))["require_restart"] is False


def test_strings_match_translations_and_have_no_long_dash():
    strings = (COMPONENT / "strings.json").read_text(encoding="utf-8")
    english = (COMPONENT / "translations" / "en.json").read_text(encoding="utf-8")
    assert json.loads(strings) == json.loads(english)
    long_dash = chr(0x2014)
    files = [COMPONENT / "strings.json", *COMPONENT.glob("*.py")]
    assert not [f.name for f in files if long_dash in f.read_text(encoding="utf-8")]
