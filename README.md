# HomeWizard Slide Local

A Home Assistant add-on that auto-discovers and controls [HomeWizard Slide](https://www.homewizard.com/slide) curtain motors on your local network. Uses mDNS/Zeroconf for discovery, communicates via the Slide's local HTTP RPC API, and publishes MQTT discovery so each Slide appears as a native cover entity in Home Assistant.

## Features

- **Auto-discovery** — finds Slide devices on your network via mDNS (no cloud needed)
- **MQTT integration** — each Slide appears as a cover entity with open/close/stop/position controls
- **Touch & Go switch** — exposed as a separate switch entity in Home Assistant
- **Calibration button** — trigger recalibration from the HA UI
- **Dual API support** — handles both API v1 (digest auth) and v2 (no auth) automatically
- **Per-device passwords** — configure passwords by IP or MAC address
- **REST API** — built-in HTTP API on port 8099 for direct control
- **Multi-arch** — runs on amd64, aarch64, armv7, armhf, and i386

## Installation

Add this repository to your Home Assistant add-on store, then install the **HomeWizard Slide Local** add-on.

## Configuration

```yaml
slide_passwords:
  - id: "192.168.1.160"    # IP address or MAC of your Slide
    password: "your-password"
poll_interval: 15000         # Polling interval in ms (default: 15000)
api_port: 8099               # REST API port (default: 8099)
mqtt_host: ""                # Leave empty to auto-detect from HA
mqtt_port: 1883
mqtt_username: ""
mqtt_password: ""
```

### MQTT

If you're running the Mosquitto add-on, the MQTT broker is auto-detected — no configuration needed. Set `mqtt_host` manually only if you use an external broker.

### Passwords

Slide devices with firmware v1 require digest authentication. Add an entry to `slide_passwords` for each device that needs a password. The `id` field can be an IP address or MAC address.

## REST API

The add-on exposes an HTTP API on the configured port (default `8099`):

| Endpoint | Method | Description |
|---|---|---|
| `/api/slides` | GET | List all discovered devices |
| `/api/slides/:mac` | GET | Get a single device |
| `/api/slides/:mac/open` | POST | Open the curtain |
| `/api/slides/:mac/close` | POST | Close the curtain |
| `/api/slides/:mac/stop` | POST | Stop movement |
| `/api/slides/:mac/position` | POST | Set position (`{ "position": 0-100 }`) |
| `/api/slides/:mac/calibrate` | POST | Trigger calibration |
| `/api/slides/:mac/touchgo` | POST | Set Touch & Go (`{ "enabled": true }`) |

## Mock Device

A mock Slide device is included for development and testing:

```bash
node mock-slide.js [port] [name]
# Example: node mock-slide.js 8888 "Living Room"
```

This emulates the Slide HTTP RPC API and advertises via mDNS so the add-on can discover it.

## Development

```bash
npm install
MQTT_HOST=localhost node index.js
```

### Environment Variables

| Variable | Description |
|---|---|
| `SLIDE_PASSWORDS` | JSON array of `{ id, password }` objects |
| `POLL_INTERVAL` | Polling interval in ms |
| `API_PORT` | REST API port |
| `MQTT_HOST` | MQTT broker hostname |
| `MQTT_PORT` | MQTT broker port |
| `MQTT_USERNAME` | MQTT username |
| `MQTT_PASSWORD` | MQTT password |
| `DEBUG` | Set to `true` for verbose logging |

## License

MIT
