"""Talks to the Home Heartbeat watcher service."""
from __future__ import annotations

import asyncio
from typing import Any

import aiohttp

from .const import CHANNEL_DISCORD

TIMEOUT = aiohttp.ClientTimeout(total=20)


class HeartbeatError(Exception):
    """The service answered with an error."""

    def __init__(self, status: int, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.status = status
        self.code = code


class HeartbeatUnreachable(Exception):
    """The service could not be reached at all."""


class HeartbeatAuthError(HeartbeatError):
    """The service does not know our token (the monitor was removed)."""


def channel_payload(channel_type: str, destination: str) -> dict[str, str]:
    """The service's shape for one alert channel."""
    if channel_type == CHANNEL_DISCORD:
        return {"type": "discord", "url": destination.strip()}
    return {"type": "ntfy", "topic": destination.strip()}


class HeartbeatClient:
    """One monitor on the watcher service."""

    def __init__(
        self, session: aiohttp.ClientSession, server: str, token: str | None = None
    ) -> None:
        self._session = session
        self._server = server.rstrip("/")
        self.token = token

    async def _call(
        self, method: str, path: str, body: dict | None = None, headers: dict | None = None
    ) -> dict[str, Any]:
        all_headers = dict(headers or {})
        if self.token:
            all_headers["Authorization"] = f"Bearer {self.token}"
        try:
            async with self._session.request(
                method, self._server + path, json=body, headers=all_headers, timeout=TIMEOUT
            ) as response:
                try:
                    data = await response.json(content_type=None)
                except ValueError:
                    data = {}
                if not isinstance(data, dict):
                    data = {}
                if response.status == 401:
                    raise HeartbeatAuthError(401, "unauthorized")
                if response.status >= 400:
                    raise HeartbeatError(
                        response.status,
                        str(data.get("error", "error")),
                        str(data.get("message", "")),
                    )
                return data
        except (aiohttp.ClientError, asyncio.TimeoutError) as err:
            raise HeartbeatUnreachable(str(err) or type(err).__name__) from err

    async def register(self, name: str, tz: str, invite_key: str = "") -> str:
        """Create the monitor. Remembers and returns its id; the token is kept on the client."""
        headers = {"X-Registration-Key": invite_key} if invite_key else None
        data = await self._call("POST", "/v1/monitors", {"name": name, "tz": tz}, headers)
        self.token = data["token"]
        return data["id"]

    async def configure(
        self, *, name: str, tz: str, grace_minutes: int, channel_type: str, destination: str
    ) -> dict[str, Any]:
        return await self._call(
            "PATCH",
            "/v1/monitor",
            {
                "name": name,
                "tz": tz,
                "grace_s": int(grace_minutes) * 60,
                "channels": [channel_payload(channel_type, destination)],
            },
        )

    async def beat(self, started_at_ms: int) -> dict[str, Any]:
        return await self._call("POST", "/v1/beat", {"started_at": started_at_ms})

    async def send_test(self) -> dict[str, Any]:
        return await self._call("POST", "/v1/test", {})

    async def delete(self) -> None:
        await self._call("DELETE", "/v1/monitor")
