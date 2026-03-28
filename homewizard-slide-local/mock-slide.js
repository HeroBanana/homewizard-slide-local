#!/usr/bin/env node

/**
 * Mock Slide device for testing.
 * Emulates a Slide's HTTP RPC API and advertises via mDNS.
 *
 * Usage: node mock-slide.js [port] [name]
 *   port: HTTP port (default 8888)
 *   name: device name (default "Living Room")
 */

const http = require('http');
const { Bonjour } = require('bonjour-service');

const PORT = parseInt(process.argv[2]) || 8888;
const NAME = process.argv[3] || 'Living Room';
// Generate a unique MAC based on the port so multiple instances don't collide
const MAC = 'aabbccdd' + PORT.toString(16).padStart(4, '0');

let pos = 0.3; // start 70% open
let touchGo = true;
let moving = false;
let targetPos = null;

// Simulate motor movement
setInterval(() => {
    if (targetPos === null) return;
    const step = 0.05;
    if (Math.abs(pos - targetPos) < step) {
        pos = targetPos;
        targetPos = null;
        moving = false;
        console.log(`  Reached position ${pos.toFixed(2)} (${Math.round((1 - pos) * 100)}% open)`);
    } else {
        pos += pos < targetPos ? step : -step;
        moving = true;
    }
}, 500);

const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        const url = req.url;
        let data = {};
        try { data = body ? JSON.parse(body) : {}; } catch {}

        console.log(`[Mock] ${req.method} ${url} ${body || ''}`);

        res.setHeader('Content-Type', 'application/json');

        if (url === '/rpc/Slide.GetInfo') {
            res.end(JSON.stringify({
                slide_id: `slide_${MAC}`,
                mac: MAC,
                board_rev: 2,
                device_name: NAME,
                zone_name: '',
                curtain_type: 0,
                calib_time: 10000,
                pos,
                touch_go: touchGo,
            }));
        } else if (url === '/rpc/Slide.SetPos') {
            targetPos = Math.max(0, Math.min(1, data.pos || 0));
            console.log(`  Moving to ${targetPos.toFixed(2)} (${Math.round((1 - targetPos) * 100)}% open)`);
            res.end(JSON.stringify({ response: 'ok' }));
        } else if (url === '/rpc/Slide.Stop') {
            targetPos = null;
            moving = false;
            console.log(`  Stopped at ${pos.toFixed(2)}`);
            res.end(JSON.stringify({ response: 'ok' }));
        } else if (url === '/rpc/Slide.Calibrate') {
            console.log('  Calibrating...');
            res.end(JSON.stringify({ response: 'ok' }));
        } else if (url === '/rpc/Slide.touchGo') {
            touchGo = !!data.touch_go;
            console.log(`  Touch&Go: ${touchGo}`);
            res.end(JSON.stringify({ response: 'ok' }));
        } else {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'not found' }));
        }
    });
});

server.listen(PORT, () => {
    console.log(`Mock Slide "${NAME}" running on port ${PORT}`);
    console.log(`  MAC: ${MAC}`);
    console.log(`  Position: ${pos.toFixed(2)} (${Math.round((1 - pos) * 100)}% open)`);
    console.log('');

    // Advertise via mDNS
    const bonjour = new Bonjour();
    bonjour.publish({
        name: `slide_${MAC}`,
        type: 'http',
        port: PORT,
        txt: { id: `slide_${MAC}` },
    });
    console.log('mDNS: advertising as slide_' + MAC + ' on _http._tcp.local.');
    console.log('');
    console.log('Waiting for connections...');
});
