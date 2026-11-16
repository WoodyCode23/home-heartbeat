"""Constants for Home Heartbeat."""
import time

DOMAIN = "home_heartbeat"

# When this Home Assistant process started (ms). Set once at import, so reloading the
# integration does not change it. The watcher uses it to tell a restart from a lost connection.
PROCESS_STARTED_MS = int(time.time() * 1000)

# The hosted watcher. Self-hosters change it in the setup form (Advanced mode).
DEFAULT_SERVER = "https://heartbeat.woodlinetechnologies.com"

BEAT_INTERVAL_SECONDS = 60

CONF_SERVER = "server"
CONF_TOKEN = "token"
CONF_MONITOR_ID = "monitor_id"
CONF_HOME_NAME = "home_name"
CONF_CHANNEL_TYPE = "channel_type"
CONF_DESTINATION = "destination"
CONF_GRACE_MINUTES = "grace_minutes"
CONF_INVITE_KEY = "invite_key"

CHANNEL_DISCORD = "discord"
CHANNEL_NTFY = "ntfy"
CHANNEL_TYPES = [CHANNEL_DISCORD, CHANNEL_NTFY]

DEFAULT_GRACE_MINUTES = 5
MIN_GRACE_MINUTES = 2
MAX_GRACE_MINUTES = 1440
