#!/usr/bin/env node

/**
 * HomeWizard Slide Local
 * Auto-discovers and controls HomeWizard Slide curtain motors on the local network.
 * Uses mDNS/Zeroconf to find Slides, communicates via their local HTTP RPC API.
 * Publishes MQTT discovery so each Slide appears as a cover entity in Home Assistant.
 */

const http = require('http');
const crypto = require('crypto');
const axios = require('axios');
const mqtt = require('mqtt');
const { Bonjour } = require('bonjour-service');

// ============================================
// CONFIGURATION
// ============================================

const CONFIG = {
    slidePasswords: parseSlidePasswords(process.env.SLIDE_PASSWORDS || '[]'),
    pollInterval: parseInt(process.env.POLL_INTERVAL) || 15000,
    apiPort: parseInt(process.env.API_PORT) || 8099,
    mqtt: {
        host: process.env.MQTT_HOST || '',
        port: parseInt(process.env.MQTT_PORT) || 1883,
        username: process.env.MQTT_USERNAME || '',
        password: process.env.MQTT_PASSWORD || '',
    },
    debug: process.env.DEBUG === 'true',
};

/**
 * Parse slide_passwords JSON array into a normalized lookup map.
 * Each entry has { id, password } where id can be a MAC, IP, or hostname.
 * Returns a Map keyed by normalized id (lowercase, colons/dashes stripped).
 */
function parseSlidePasswords(jsonStr) {
    const map = new Map();
    try {
        const entries = JSON.parse(jsonStr);
        for (const entry of entries) {
            if (entry.id && entry.password) {
                const key = normalizeId(entry.id);
                map.set(key, entry.password);
            }
        }
    } catch (e) {
        console.error('Failed to parse SLIDE_PASSWORDS:', e.message);
    }
    return map;
}

function normalizeId(id) {
    return id.toLowerCase().replace(/[:\-]/g, '');
}

/**
 * Get the password for a specific device.
 * Checks the per-device map (by MAC, host/IP) then falls back to the global password.
 */
function getDevicePassword(device) {
    const byMac = CONFIG.slidePasswords.get(normalizeId(device.mac));
    if (byMac) return byMac;

    const byHost = CONFIG.slidePasswords.get(normalizeId(device.host));
    if (byHost) return byHost;

    return '';
}

const MQTT_PREFIX = 'homewizard-slide';
const HA_DISCOVERY_PREFIX = 'homeassistant';

// ============================================
// SLIDE DEVICE REGISTRY
// ============================================

/** @type {Map<string, SlideDevice>} keyed by MAC address */
const devices = new Map();

/**
 * @typedef {Object} SlideDevice
 * @property {string} mac
 * @property {string} host
 * @property {string} name
 * @property {number} apiVersion - 1 or 2
 * @property {number} pos - 0.0 (open) to 1.0 (closed)
 * @property {string} state - open, closed, opening, closing
 * @property {boolean} touchGo
 * @property {number} boardRev
 * @property {string|null} lastError
 * @property {number} lastSeen - timestamp
 * @property {boolean} discoveryPublished - whether MQTT discovery has been sent
 */

function createDevice(mac, host) {
    return {
        mac,
        host,
        name: '',
        apiVersion: 2,
        pos: 0,
        state: 'unknown',
        touchGo: false,
        boardRev: 0,
        lastError: null,
        lastSeen: Date.now(),
        discoveryPublished: false,
    };
}

// ============================================
// SLIDE LOCAL API (v1 digest auth + v2 no auth)
// ============================================

function parseDigestChallenge(header) {
    const parts = {};
    const regex = /(\w+)="([^"]+)"/g;
    let match;
    while ((match = regex.exec(header)) !== null) {
        parts[match[1]] = match[2];
    }
    const qopMatch = header.match(/qop=([^,\s]+)/);
    if (qopMatch && !parts.qop) parts.qop = qopMatch[1];
    return parts;
}

function buildDigestHeader(method, uri, challenge, username, password) {
    const nc = '00000001';
    const cnonce = crypto.randomBytes(8).toString('hex');
    const ha1 = crypto.createHash('md5').update(`${username}:${challenge.realm}:${password}`).digest('hex');
    const ha2 = crypto.createHash('md5').update(`${method}:${uri}`).digest('hex');
    const response = crypto.createHash('md5')
        .update(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${challenge.qop || 'auth'}:${ha2}`)
        .digest('hex');

    return `Digest username="${username}", realm="${challenge.realm}", nonce="${challenge.nonce}", ` +
        `uri="${uri}", qop=${challenge.qop || 'auth'}, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
}

async function slideRpc(host, endpoint, body, apiVersion, password) {
    const url = `http://${host}${endpoint}`;
    const data = body ? JSON.stringify(body) : undefined;

    if (apiVersion === 2) {
        try {
            const res = await axios.post(url, data, {
                headers: { 'Content-Type': 'application/json' },
                timeout: 5000,
                validateStatus: (s) => s < 500,
            });
            if (res.status === 401) {
                return slideRpc(host, endpoint, body, 1, password);
            }
            return { data: res.data, apiVersion: 2 };
        } catch (err) {
            throw new Error(`Slide RPC failed (v2): ${err.message}`);
        }
    }

    if (!password) {
        throw new Error('Slide requires authentication but no password configured');
    }

    try {
        const challengeRes = await axios.post(url, data, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 5000,
            validateStatus: () => true,
        });

        if (challengeRes.status !== 401) {
            return { data: challengeRes.data, apiVersion: 1 };
        }

        const wwwAuth = challengeRes.headers['www-authenticate'];
        if (!wwwAuth) throw new Error('No WWW-Authenticate header in 401 response');

        const challenge = parseDigestChallenge(wwwAuth);
        const authHeader = buildDigestHeader('POST', endpoint, challenge, 'user', password);

        const authRes = await axios.post(url, data, {
            headers: {
                'Content-Type': 'application/json',
                'Authorization': authHeader,
            },
            timeout: 5000,
        });

        return { data: authRes.data, apiVersion: 1 };
    } catch (err) {
        throw new Error(`Slide RPC failed (v1): ${err.message}`);
    }
}

async function slideGetInfo(host, apiVersion, password) {
    return slideRpc(host, '/rpc/Slide.GetInfo', null, apiVersion, password);
}

async function slideSetPos(host, pos, apiVersion, password) {
    return slideRpc(host, '/rpc/Slide.SetPos', { pos }, apiVersion, password);
}

async function slideOpen(host, apiVersion, password) {
    return slideSetPos(host, 0.0, apiVersion, password);
}

async function slideClose(host, apiVersion, password) {
    return slideSetPos(host, 1.0, apiVersion, password);
}

async function slideStop(host, apiVersion, password) {
    return slideRpc(host, '/rpc/Slide.Stop', null, apiVersion, password);
}

async function slideCalibrate(host, apiVersion, password) {
    return slideRpc(host, '/rpc/Slide.Calibrate', null, apiVersion, password);
}

async function slideSetTouchGo(host, enabled, apiVersion, password) {
    return slideRpc(host, '/rpc/Slide.touchGo', { touch_go: enabled }, apiVersion, password);
}

// ============================================
// DEVICE STATE MANAGEMENT
// ============================================

const DEFAULT_OFFSET = 0.15;

// Slide native: 0 = open, 1 = closed
// pos decreasing = moving toward open, pos increasing = moving toward closed
function deriveState(pos, prevPos) {
    if (prevPos === undefined || prevPos === null) {
        return pos > (1 - DEFAULT_OFFSET) ? 'closed' : 'open';
    }
    if (pos < prevPos) {
        return pos < DEFAULT_OFFSET ? 'open' : 'opening';
    }
    if (pos > prevPos) {
        return pos > (1 - DEFAULT_OFFSET) ? 'closed' : 'closing';
    }
    return pos > (1 - DEFAULT_OFFSET) ? 'closed' : 'open';
}

/** Convert Slide native pos (0=open, 1=closed) to HA percentage (0=closed, 100=open) */
function posToPercent(pos) {
    const pct = Math.round((1 - pos) * 100);
    if (pct <= DEFAULT_OFFSET * 100) return 0;
    if (pct >= (1 - DEFAULT_OFFSET) * 100) return 100;
    return pct;
}

/** Convert HA percentage (0=closed, 100=open) to Slide native pos (0=open, 1=closed) */
function percentToPos(pct) {
    return 1 - (Math.max(0, Math.min(100, pct)) / 100);
}

async function pollDevice(device) {
    try {
        const result = await slideGetInfo(device.host, device.apiVersion, getDevicePassword(device));
        const info = result.data;
        device.apiVersion = result.apiVersion;

        const pos = Math.max(0, Math.min(1, info.pos || 0));
        const prevPos = device.pos;
        device.pos = pos;
        device.state = deriveState(pos, prevPos);
        device.touchGo = !!info.touch_go;
        device.boardRev = info.board_rev || 0;
        device.name = info.device_name || info.slide_id || `Slide ${device.mac}`;
        device.lastError = null;
        device.lastSeen = Date.now();

        if (CONFIG.debug) {
            console.log(`[${device.name}] ${device.state} (${posToPercent(pos)}% open)`);
        }

        // Publish MQTT discovery + state
        if (mqttClient && mqttConnected) {
            if (!device.discoveryPublished) {
                publishDiscovery(device);
            }
            publishState(device);
        }
    } catch (err) {
        device.lastError = err.message;
        console.error(`[${device.mac}] Poll failed: ${err.message}`);
        // Mark unavailable over MQTT
        if (mqttClient && mqttConnected) {
            mqttClient.publish(`${MQTT_PREFIX}/${device.mac}/availability`, 'offline', { retain: true });
        }
    }
}

async function pollAllDevices() {
    const promises = Array.from(devices.values()).map(pollDevice);
    await Promise.allSettled(promises);
}

// ============================================
// MQTT DISCOVERY + STATE
// ============================================

let mqttClient = null;
let mqttConnected = false;

function mqttDeviceInfo(device) {
    return {
        identifiers: [`slide_${device.mac}`],
        name: device.name || `Slide ${device.mac}`,
        manufacturer: 'Innovation in Motion',
        model: 'Slide',
        sw_version: `API v${device.apiVersion}`,
        hw_version: `rev ${device.boardRev}`,
        connections: [['mac', device.mac.match(/.{1,2}/g)?.join(':') || device.mac]],
        configuration_url: `http://${device.host}`,
    };
}

function publishDiscovery(device) {
    const mac = device.mac;
    const nodeId = `slide_${mac}`;

    // Cover entity (main curtain control)
    const coverConfig = {
        name: null, // Use device name
        unique_id: `${nodeId}_cover`,
        object_id: `slide_${mac}`,
        device_class: 'curtain',
        device: mqttDeviceInfo(device),
        availability_topic: `${MQTT_PREFIX}/${mac}/availability`,
        state_topic: `${MQTT_PREFIX}/${mac}/state`,
        position_topic: `${MQTT_PREFIX}/${mac}/position`,
        command_topic: `${MQTT_PREFIX}/${mac}/cover/set`,
        set_position_topic: `${MQTT_PREFIX}/${mac}/cover/set_position`,
        payload_open: 'OPEN',
        payload_close: 'CLOSE',
        payload_stop: 'STOP',
        state_open: 'open',
        state_closed: 'closed',
        state_opening: 'opening',
        state_closing: 'closing',
        position_open: 100,
        position_closed: 0,
        optimistic: false,
    };
    mqttClient.publish(
        `${HA_DISCOVERY_PREFIX}/cover/${nodeId}/config`,
        JSON.stringify(coverConfig),
        { retain: true },
    );

    // TouchGo switch entity
    const switchConfig = {
        name: 'Touch & Go',
        unique_id: `${nodeId}_touchgo`,
        object_id: `slide_${mac}_touchgo`,
        icon: 'mdi:gesture-tap',
        entity_category: 'config',
        device: mqttDeviceInfo(device),
        availability_topic: `${MQTT_PREFIX}/${mac}/availability`,
        state_topic: `${MQTT_PREFIX}/${mac}/touchgo/state`,
        command_topic: `${MQTT_PREFIX}/${mac}/touchgo/set`,
        payload_on: 'ON',
        payload_off: 'OFF',
    };
    mqttClient.publish(
        `${HA_DISCOVERY_PREFIX}/switch/${nodeId}_touchgo/config`,
        JSON.stringify(switchConfig),
        { retain: true },
    );

    // Calibrate button entity
    const buttonConfig = {
        name: 'Calibrate',
        unique_id: `${nodeId}_calibrate`,
        object_id: `slide_${mac}_calibrate`,
        icon: 'mdi:tape-measure',
        entity_category: 'config',
        device: mqttDeviceInfo(device),
        availability_topic: `${MQTT_PREFIX}/${mac}/availability`,
        command_topic: `${MQTT_PREFIX}/${mac}/calibrate/set`,
        payload_press: 'PRESS',
    };
    mqttClient.publish(
        `${HA_DISCOVERY_PREFIX}/button/${nodeId}_calibrate/config`,
        JSON.stringify(buttonConfig),
        { retain: true },
    );

    device.discoveryPublished = true;
    console.log(`[MQTT] Published discovery for ${device.name} (${mac})`);
}

function publishState(device) {
    const mac = device.mac;
    const pct = posToPercent(device.pos);

    mqttClient.publish(`${MQTT_PREFIX}/${mac}/availability`, 'online', { retain: true });
    mqttClient.publish(`${MQTT_PREFIX}/${mac}/state`, device.state, { retain: true });
    mqttClient.publish(`${MQTT_PREFIX}/${mac}/position`, String(pct), { retain: true });
    mqttClient.publish(`${MQTT_PREFIX}/${mac}/touchgo/state`, device.touchGo ? 'ON' : 'OFF', { retain: true });
}

function subscribeToCommands() {
    // Subscribe to all command topics
    mqttClient.subscribe(`${MQTT_PREFIX}/+/cover/set`);
    mqttClient.subscribe(`${MQTT_PREFIX}/+/cover/set_position`);
    mqttClient.subscribe(`${MQTT_PREFIX}/+/touchgo/set`);
    mqttClient.subscribe(`${MQTT_PREFIX}/+/calibrate/set`);
}

async function handleMqttMessage(topic, message) {
    const payload = message.toString().trim();
    const parts = topic.split('/');
    // Expected: homewizard-slide/<mac>/<entity>/<action>
    if (parts.length < 4 || parts[0] !== MQTT_PREFIX) return;

    const mac = parts[1];
    const entity = parts[2];
    const action = parts[3];

    const device = getDeviceByParam(mac);
    if (!device) {
        console.error(`[MQTT] Unknown device: ${mac}`);
        return;
    }

    try {
        if (entity === 'cover' && action === 'set') {
            switch (payload.toUpperCase()) {
                case 'OPEN':
                    await slideOpen(device.host, device.apiVersion, getDevicePassword(device));
                    device.state = 'opening';
                    break;
                case 'CLOSE':
                    await slideClose(device.host, device.apiVersion, getDevicePassword(device));
                    device.state = 'closing';
                    break;
                case 'STOP':
                    await slideStop(device.host, device.apiVersion, getDevicePassword(device));
                    break;
            }
            publishState(device);
        } else if (entity === 'cover' && action === 'set_position') {
            const pct = parseInt(payload);
            if (!isNaN(pct)) {
                const pos = percentToPos(pct);
                await slideSetPos(device.host, pos, device.apiVersion, getDevicePassword(device));
                if (pos < device.pos) device.state = 'opening';
                else if (pos > device.pos) device.state = 'closing';
                publishState(device);
            }
        } else if (entity === 'touchgo' && action === 'set') {
            const enabled = payload.toUpperCase() === 'ON';
            await slideSetTouchGo(device.host, enabled, device.apiVersion, getDevicePassword(device));
            device.touchGo = enabled;
            publishState(device);
        } else if (entity === 'calibrate' && action === 'set') {
            await slideCalibrate(device.host, device.apiVersion, getDevicePassword(device));
            console.log(`[${device.name}] Calibration started`);
        }
    } catch (err) {
        console.error(`[MQTT] Command failed for ${device.name}: ${err.message}`);
    }
}

function connectMqtt() {
    if (!CONFIG.mqtt.host) {
        console.log('MQTT not configured — Slides will NOT appear as HA entities');
        console.log('  Set mqtt_host in add-on config or install Mosquitto broker');
        return;
    }

    const url = `mqtt://${CONFIG.mqtt.host}:${CONFIG.mqtt.port}`;
    const opts = {
        clientId: `homewizard-slide-local-${crypto.randomBytes(4).toString('hex')}`,
        will: {
            topic: `${MQTT_PREFIX}/bridge/availability`,
            payload: 'offline',
            retain: true,
        },
    };
    if (CONFIG.mqtt.username) {
        opts.username = CONFIG.mqtt.username;
        opts.password = CONFIG.mqtt.password;
    }

    console.log(`Connecting to MQTT broker at ${url}...`);
    mqttClient = mqtt.connect(url, opts);

    mqttClient.on('connect', () => {
        mqttConnected = true;
        console.log('MQTT connected');
        mqttClient.publish(`${MQTT_PREFIX}/bridge/availability`, 'online', { retain: true });
        subscribeToCommands();

        // Publish discovery for any already-known devices
        for (const device of devices.values()) {
            publishDiscovery(device);
            publishState(device);
        }
    });

    mqttClient.on('message', (topic, message) => {
        handleMqttMessage(topic, message).catch((err) => {
            console.error(`[MQTT] Message handler error: ${err.message}`);
        });
    });

    mqttClient.on('error', (err) => {
        console.error(`MQTT error: ${err.message}`);
    });

    mqttClient.on('close', () => {
        mqttConnected = false;
        console.log('MQTT disconnected — will reconnect');
    });

    mqttClient.on('reconnect', () => {
        console.log('MQTT reconnecting...');
    });
}

// ============================================
// mDNS / ZEROCONF DISCOVERY
// ============================================

let bonjour;

function startDiscovery() {
    bonjour = new Bonjour();

    console.log('Starting mDNS discovery for Slide devices...');

    const browser = bonjour.find({ type: 'http' });

    browser.on('up', async (service) => {
        const name = (service.name || '').toLowerCase();
        if (!name.startsWith('slide')) return;

        // Prefer IPv4 address; bracket IPv6
        let host = service.referer?.address
            || service.addresses?.find(a => !a.includes(':'))
            || service.addresses?.[0];
        if (!host) return;
        if (host.includes(':')) host = `[${host}]`;
        // Include port from mDNS service if not default HTTP port
        const port = service.port;
        if (port && port !== 80) host = `${host}:${port}`;

        let mac = '';
        if (service.txt && service.txt.id) {
            mac = service.txt.id.replace(/^slide_/i, '').toLowerCase();
        } else {
            mac = name.replace(/^slide[_-]?/i, '').toLowerCase();
        }

        // Normalize MAC: strip non-hex chars, keep only first 12 hex digits
        mac = mac.replace(/[^a-f0-9]/g, '');
        if (!mac) {
            mac = host.replace(/\./g, '');
        }
        if (mac.length > 12) mac = mac.substring(0, 12);

        const formattedMac = mac.match(/.{1,2}/g)?.join(':') || mac;

        if (devices.has(mac)) {
            const existing = devices.get(mac);
            if (existing.host !== host) {
                console.log(`[${mac}] IP changed: ${existing.host} -> ${host}`);
                existing.host = host;
            }
            return;
        }

        console.log(`Discovered Slide: ${name} at ${host} (MAC: ${formattedMac})`);

        const device = createDevice(mac, host);
        devices.set(mac, device); // Reserve slot immediately to prevent race

        try {
            const result = await slideGetInfo(host, 2, getDevicePassword(device));
            const info = result.data;
            device.apiVersion = result.apiVersion;
            device.pos = Math.max(0, Math.min(1, info.pos || 0));
            device.state = device.pos > (1 - DEFAULT_OFFSET) ? 'closed' : 'open';
            device.touchGo = !!info.touch_go;
            device.boardRev = info.board_rev || 0;
            device.name = info.device_name || info.slide_id || `Slide ${mac}`;
            device.lastSeen = Date.now();

            console.log(`Connected to ${device.name} (API v${device.apiVersion}, board rev ${device.boardRev})`);

            // Publish MQTT discovery immediately
            if (mqttClient && mqttConnected) {
                publishDiscovery(device);
                publishState(device);
            }
        } catch (err) {
            console.error(`Failed to connect to Slide at ${host}: ${err.message}`);
            device.lastError = err.message;
        }
    });

    browser.on('down', (service) => {
        const name = (service.name || '').toLowerCase();
        if (!name.startsWith('slide')) return;
        console.log(`Slide went offline: ${service.name}`);
    });

    setInterval(() => {
        browser.update();
    }, 60000);
}

// ============================================
// REST API + WEB UI
// ============================================

function serializeDevice(device) {
    return {
        mac: device.mac,
        host: device.host,
        name: device.name,
        apiVersion: device.apiVersion,
        position: posToPercent(device.pos),
        positionRaw: device.pos,
        state: device.state,
        touchGo: device.touchGo,
        boardRev: device.boardRev,
        lastError: device.lastError,
        lastSeen: device.lastSeen,
    };
}

function jsonResponse(res, statusCode, data) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data, null, 2));
}

function parseBody(req) {
    return new Promise((resolve) => {
        let body = '';
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > 102400) { // 100KB max
                req.destroy();
                resolve({});
                return;
            }
            body += chunk;
        });
        req.on('end', () => {
            try { resolve(JSON.parse(body)); }
            catch { resolve({}); }
        });
    });
}

function getDeviceByParam(mac) {
    if (devices.has(mac)) return devices.get(mac);
    for (const [key, dev] of devices) {
        if (key.toLowerCase() === mac.toLowerCase()) return dev;
    }
    return null;
}

const HTML_UI = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>HomeWizard Slide Local</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f5f5f5; color: #333; padding: 20px; }
  h1 { margin-bottom: 20px; color: #1a73e8; }
  .no-devices { padding: 40px; text-align: center; color: #666; background: white; border-radius: 12px; }
  .device { background: white; border-radius: 12px; padding: 20px; margin-bottom: 16px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
  .device-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
  .device-name { font-size: 18px; font-weight: 600; }
  .device-state { font-size: 14px; padding: 4px 12px; border-radius: 20px; background: #e8f5e9; color: #2e7d32; }
  .device-state.closed { background: #fce4ec; color: #c62828; }
  .device-state.opening, .device-state.closing { background: #fff3e0; color: #e65100; }
  .device-state.unknown { background: #eeeeee; color: #616161; }
  .device-info { font-size: 13px; color: #666; margin-bottom: 12px; }
  .device-info span { margin-right: 16px; }
  .slider-row { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
  .slider-row input[type=range] { flex: 1; }
  .slider-value { min-width: 40px; text-align: center; font-weight: 600; }
  .buttons { display: flex; gap: 8px; flex-wrap: wrap; }
  .btn { padding: 8px 16px; border: none; border-radius: 8px; cursor: pointer; font-size: 14px; font-weight: 500; }
  .btn-open { background: #1a73e8; color: white; }
  .btn-close { background: #e53935; color: white; }
  .btn-stop { background: #fb8c00; color: white; }
  .btn-cal { background: #7e57c2; color: white; }
  .btn-tg { background: #43a047; color: white; }
  .btn-tg.off { background: #9e9e9e; }
  .btn:hover { opacity: 0.85; }
  .error { color: #c62828; font-size: 13px; margin-top: 8px; }
  .mqtt-status { font-size: 13px; margin-bottom: 16px; padding: 8px 12px; border-radius: 8px; }
  .mqtt-status.connected { background: #e8f5e9; color: #2e7d32; }
  .mqtt-status.disconnected { background: #fff3e0; color: #e65100; }
</style>
</head>
<body>
<h1>HomeWizard Slide Local</h1>
<div id="mqtt-status"></div>
<div id="app"><div class="no-devices">Searching for Slide devices on your network...</div></div>
<script>
async function api(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch('/api' + path, opts);
  return res.json();
}

async function refresh() {
  const data = await api('GET', '/devices');
  const app = document.getElementById('app');
  const mqttEl = document.getElementById('mqtt-status');

  if (data.mqtt) {
    mqttEl.className = 'mqtt-status ' + (data.mqtt.connected ? 'connected' : 'disconnected');
    mqttEl.textContent = 'MQTT: ' + (data.mqtt.connected ? 'Connected to ' + data.mqtt.host : data.mqtt.host ? 'Disconnected' : 'Not configured');
  }

  if (!data.devices || data.devices.length === 0) {
    app.innerHTML = '<div class="no-devices">No Slide devices found yet. Searching...</div>';
    return;
  }
  app.innerHTML = data.devices.map(d => {
    const stateClass = d.state || 'unknown';
    return '<div class="device" data-mac="' + d.mac + '">' +
      '<div class="device-header">' +
        '<span class="device-name">' + esc(d.name) + '</span>' +
        '<span class="device-state ' + stateClass + '">' + d.state + ' (' + d.position + '%)</span>' +
      '</div>' +
      '<div class="device-info">' +
        '<span>IP: ' + d.host + '</span>' +
        '<span>API v' + d.apiVersion + '</span>' +
        '<span>Board: rev ' + d.boardRev + '</span>' +
      '</div>' +
      '<div class="slider-row">' +
        '<span>Closed</span>' +
        '<input type="range" min="0" max="100" value="' + d.position + '" ' +
          'onchange="setPos(\\'' + d.mac + '\\', this.value)">' +
        '<span>Open</span>' +
        '<span class="slider-value">' + d.position + '%</span>' +
      '</div>' +
      '<div class="buttons">' +
        '<button class="btn btn-open" onclick="cmd(\\'' + d.mac + '\\',\\'open\\')">Open</button>' +
        '<button class="btn btn-close" onclick="cmd(\\'' + d.mac + '\\',\\'close\\')">Close</button>' +
        '<button class="btn btn-stop" onclick="cmd(\\'' + d.mac + '\\',\\'stop\\')">Stop</button>' +
        '<button class="btn btn-cal" onclick="cmd(\\'' + d.mac + '\\',\\'calibrate\\')">Calibrate</button>' +
        '<button class="btn btn-tg ' + (d.touchGo ? '' : 'off') + '" ' +
          'onclick="toggleTg(\\'' + d.mac + '\\',' + !d.touchGo + ')">' +
          'Touch&Go: ' + (d.touchGo ? 'ON' : 'OFF') + '</button>' +
      '</div>' +
      (d.lastError ? '<div class="error">Error: ' + esc(d.lastError) + '</div>' : '') +
    '</div>';
  }).join('');
}

function esc(s) { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }

async function cmd(mac, action) {
  await api('POST', '/devices/' + mac + '/' + action);
  setTimeout(refresh, 1000);
}

async function setPos(mac, pct) {
  await api('POST', '/devices/' + mac + '/position', { position: parseInt(pct) });
  setTimeout(refresh, 1000);
}

async function toggleTg(mac, enabled) {
  await api('POST', '/devices/' + mac + '/touchgo', { enabled });
  setTimeout(refresh, 1000);
}

refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>`;

async function handleRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const path = url.pathname;
    const method = req.method;

    // Only allow same-origin requests (web UI is served from this same server)
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (path === '/' || path === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(HTML_UI);
        return;
    }

    if (path === '/api/devices' && method === 'GET') {
        const list = Array.from(devices.values()).map(serializeDevice);
        jsonResponse(res, 200, {
            devices: list,
            mqtt: {
                connected: mqttConnected,
                host: CONFIG.mqtt.host || null,
            },
        });
        return;
    }

    const deviceMatch = path.match(/^\/api\/devices\/([^/]+)\/(.+)$/);
    if (deviceMatch && method === 'POST') {
        const mac = decodeURIComponent(deviceMatch[1]);
        const action = deviceMatch[2];
        const device = getDeviceByParam(mac);

        if (!device) {
            jsonResponse(res, 404, { error: 'Device not found' });
            return;
        }

        try {
            switch (action) {
                case 'open':
                    await slideOpen(device.host, device.apiVersion, getDevicePassword(device));
                    device.state = 'opening';
                    if (mqttClient && mqttConnected) publishState(device);
                    jsonResponse(res, 200, { ok: true, action: 'open' });
                    break;
                case 'close':
                    await slideClose(device.host, device.apiVersion, getDevicePassword(device));
                    device.state = 'closing';
                    if (mqttClient && mqttConnected) publishState(device);
                    jsonResponse(res, 200, { ok: true, action: 'close' });
                    break;
                case 'stop':
                    await slideStop(device.host, device.apiVersion, getDevicePassword(device));
                    if (mqttClient && mqttConnected) publishState(device);
                    jsonResponse(res, 200, { ok: true, action: 'stop' });
                    break;
                case 'calibrate':
                    await slideCalibrate(device.host, device.apiVersion, getDevicePassword(device));
                    jsonResponse(res, 200, { ok: true, action: 'calibrate' });
                    break;
                case 'touchgo': {
                    const body = await parseBody(req);
                    const enabled = !!body.enabled;
                    await slideSetTouchGo(device.host, enabled, device.apiVersion, getDevicePassword(device));
                    device.touchGo = enabled;
                    if (mqttClient && mqttConnected) publishState(device);
                    jsonResponse(res, 200, { ok: true, action: 'touchgo', enabled });
                    break;
                }
                case 'position': {
                    const body = await parseBody(req);
                    const pct = Math.max(0, Math.min(100, parseInt(body.position) || 0));
                    const pos = percentToPos(pct);
                    await slideSetPos(device.host, pos, device.apiVersion, getDevicePassword(device));
                    if (pos < device.pos) device.state = 'opening';
                    else if (pos > device.pos) device.state = 'closing';
                    if (mqttClient && mqttConnected) publishState(device);
                    jsonResponse(res, 200, { ok: true, action: 'position', position: pct });
                    break;
                }
                default:
                    jsonResponse(res, 400, { error: `Unknown action: ${action}` });
            }
        } catch (err) {
            jsonResponse(res, 500, { error: err.message });
        }
        return;
    }

    const singleMatch = path.match(/^\/api\/devices\/([^/]+)$/);
    if (singleMatch && method === 'GET') {
        const mac = decodeURIComponent(singleMatch[1]);
        const device = getDeviceByParam(mac);
        if (!device) {
            jsonResponse(res, 404, { error: 'Device not found' });
            return;
        }
        jsonResponse(res, 200, serializeDevice(device));
        return;
    }

    jsonResponse(res, 404, { error: 'Not found' });
}

// ============================================
// START
// ============================================

console.log('HomeWizard Slide Local Controller');
console.log(`  API port: ${CONFIG.apiPort}`);
console.log(`  Poll interval: ${CONFIG.pollInterval}ms`);
console.log(`  Per-device passwords: ${CONFIG.slidePasswords.size} configured`);
console.log(`  MQTT: ${CONFIG.mqtt.host ? CONFIG.mqtt.host + ':' + CONFIG.mqtt.port : '(not configured)'}`);

// Start MQTT connection
connectMqtt();

// Start mDNS discovery
startDiscovery();

// Start HTTP server
const server = http.createServer(handleRequest);
server.listen(CONFIG.apiPort, '0.0.0.0', () => {
    console.log(`Web UI & REST API: http://localhost:${CONFIG.apiPort}`);
});

// Start polling (recursive setTimeout to prevent stacking)
async function pollLoop() {
    await pollAllDevices();
    setTimeout(pollLoop, CONFIG.pollInterval);
}
setTimeout(pollLoop, CONFIG.pollInterval);

// ============================================
// SHUTDOWN
// ============================================

function shutdown() {
    console.log('\nShutting down...');

    // Mark all devices offline and bridge unavailable, then close MQTT
    if (mqttClient && mqttConnected) {
        for (const device of devices.values()) {
            mqttClient.publish(`${MQTT_PREFIX}/${device.mac}/availability`, 'offline', { retain: true });
        }
        mqttClient.publish(`${MQTT_PREFIX}/bridge/availability`, 'offline', { retain: true });
        mqttClient.end(false); // false = wait for in-flight publishes to flush
    }

    if (bonjour) bonjour.destroy();
    server.close(() => {
        console.log('Goodbye!');
        process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (err) => { console.error('Uncaught:', err); shutdown(); });
process.on('unhandledRejection', (err) => { console.error('Unhandled:', err); shutdown(); });
