#!/usr/bin/env node
/*
 * Minimal mock of the Andromote backend for agent development (no Phoenix needed).
 * Implements POST /andromote/enroll, POST /andromote/poll and the relay WebSocket, and acts as a
 * scripted viewer that exercises the protocol (video, ping, clipboard, input, files, codec switch).
 *
 *   node scripts/mock-server.cjs [--port 4000] [--out mock-out]
 *   scripts/run-agent-adb.sh --base-url http://10.0.2.2:4000
 *
 * Writes <out>/viewer.h264 and <out>/report.json and exits after the scripted session.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const PORT = Number(opt('--port', 4000));
const OUT = opt('--out', 'mock-out');
fs.mkdirSync(OUT, { recursive: true });

const report = { enroll: [], polls: 0, session: {} };
const DEVICE_TOKEN = crypto.randomBytes(32).toString('base64url');
const SESSION_ID = crypto.randomUUID();
const RELAY_TOKEN = crypto.randomBytes(16).toString('hex');
let enrollCalls = 0;
let sessionDone = false;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let data = {};
    try {
      data = JSON.parse(body || '{}');
    } catch (_) {
      return json(res, 400, { error: 'bad_json' });
    }
    if (req.method === 'POST' && req.url === '/andromote/enroll') {
      enrollCalls++;
      const fields = Object.keys(data).sort();
      report.enroll.push({
        fields,
        hardware_id: data.hardware_id,
        root_mode: data.root_mode,
        sdk_int: data.sdk_int,
      });
      log('enroll', JSON.stringify({ fields, hardware_id: data.hardware_id }));
      if (!data.hardware_id || !data.enrollment_secret)
        return json(res, 422, { error: 'invalid' });
      // First call: pending (operator approval), then active.
      if (enrollCalls === 1)
        return json(res, 202, { status: 'pending', device_id: 'mock-device' });
      return json(res, 200, {
        status: 'active',
        device_id: 'mock-device',
        token: DEVICE_TOKEN,
      });
    }
    if (req.method === 'POST' && req.url === '/andromote/poll') {
      if (req.headers.authorization !== `Bearer ${DEVICE_TOKEN}`)
        return json(res, 401, { error: 'unauthorized' });
      report.polls++;
      report.poll_body = {
        ...data,
        capabilities: data.capabilities,
        screen: data.screen,
      };
      log(
        'poll',
        report.polls,
        JSON.stringify({
          wait: data.wait,
          screen: data.screen,
          id_source: data.id_source,
        })
      );
      if (report.polls >= 2 && !sessionDone) {
        return json(res, 200, {
          session: {
            id: SESSION_ID,
            token: RELAY_TOKEN,
            relay_path: '/andromote/relay/websocket',
            video: { codec: 'h264', max_size: 1280, bitrate: 2000000, fps: 24 },
          },
        });
      }
      return setTimeout(
        () => json(res, 200, { session: null, poll_interval: 1 }),
        sessionDone ? 1000 : 2000
      );
    }
    json(res, 404, { error: 'not_found' });
  });
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (
    url.pathname !== '/andromote/relay/websocket' ||
    url.searchParams.get('token') !== RELAY_TOKEN
  ) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => viewer(ws));
});

function frame(type, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  return Buffer.concat([Buffer.from([type]), body]);
}
const CONTROL = (o) => frame(0x10, o);
const SYSTEM = (o) => frame(0x40, o);

function fileData(transfer, offset, chunk) {
  const h = Buffer.alloc(13);
  h[0] = 0x20;
  h.writeUInt32BE(transfer, 1);
  h.writeBigUInt64BE(BigInt(offset), 5);
  return Buffer.concat([h, chunk]);
}

function viewer(ws) {
  log('device connected to relay');
  const s = report.session;
  s.configs = [];
  s.frames = { h264: 0, key: 0, jpeg: 0, bytes: 0 };
  s.events = [];
  const h264 = fs.createWriteStream(path.join(OUT, 'viewer.h264'));
  let codec = 'h264';
  let jpegSaved = false;
  const waiters = [];
  const waitFor = (pred, ms = 10000) =>
    new Promise((resolve, reject) => {
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error('timeout')), ms);
    });
  const download = [];
  const uploadPayload = crypto.randomBytes(300 * 1024 + 17);

  ws.on('message', (buf, isBinary) => {
    if (!isBinary) return;
    const type = buf[0];
    if (type === 0x01) {
      const cfg = JSON.parse(buf.subarray(1).toString('utf8'));
      codec = cfg.codec;
      s.configs.push(cfg);
      log('VIDEO_CONFIG', JSON.stringify(cfg));
    } else if (type === 0x02) {
      const flags = buf[1];
      const data = buf.subarray(10);
      // The agent paces video by viewer acknowledgements, as the dashboard sends them.
      ws.send(CONTROL({ t: 'ack', pts: Number(buf.readBigInt64BE(2)) }));
      s.frames.bytes += data.length;
      if (codec === 'jpeg') {
        s.frames.jpeg++;
        if (!jpegSaved) {
          fs.writeFileSync(path.join(OUT, 'viewer.jpg'), data);
          jpegSaved = true;
        }
      } else {
        s.frames.h264++;
        if (flags & 1) s.frames.key++;
        h264.write(data);
      }
    } else if (type === 0x11) {
      const ev = JSON.parse(buf.subarray(1).toString('utf8'));
      const shown = { ...ev };
      if ('text' in shown) shown.text = `<${String(shown.text).length} chars>`;
      if (shown.entries) shown.entries = `<${shown.entries.length} entries>`;
      s.events.push(shown);
      log('EVENT', JSON.stringify(shown));
      for (const w of waiters.splice(0)) {
        if (w.pred(ev)) w.resolve(ev);
        else waiters.push(w);
      }
    } else if (type === 0x20) {
      const transfer = buf.readUInt32BE(1);
      const offset = Number(buf.readBigUInt64BE(5));
      const chunk = buf.subarray(13);
      download.push(chunk);
      const total = download.reduce((a, c) => a + c.length, 0);
      ws.send(
        CONTROL({ t: 'fs_ack', transfer, offset: offset + chunk.length })
      );
      if (total !== offset + chunk.length) s.download_offset_error = true;
    }
  });

  const step = async () => {
    const hello = await waitFor((e) => e.t === 'hello');
    s.hello = hello;
    ws.send(SYSTEM({ t: 'peer', role: 'viewer', state: 'connected' }));
    await new Promise((r) => setTimeout(r, 3000));

    ws.send(CONTROL({ t: 'ping', ts: 42 }));
    s.pong = (await waitFor((e) => e.t === 'pong')).ts === 42;

    ws.send(CONTROL({ t: 'keyframe' }));
    ws.send(CONTROL({ t: 'touch', action: 'down', id: 0, x: 0.5, y: 0.5 }));
    ws.send(CONTROL({ t: 'touch', action: 'up', id: 0, x: 0.5, y: 0.5 }));
    ws.send(CONTROL({ t: 'nav', action: 'home' }));
    ws.send(CONTROL({ t: 'key', action: 'down', code: 224, meta: 0 }));
    ws.send(CONTROL({ t: 'key', action: 'up', code: 224, meta: 0 }));

    const clip = 'mock clipboard ' + Date.now();
    ws.send(CONTROL({ t: 'clipboard_set', text: clip }));
    ws.send(CONTROL({ t: 'clipboard_get' }));
    s.clipboard_roundtrip =
      (await waitFor((e) => e.t === 'clipboard')).text === clip;

    ws.send(CONTROL({ t: 'fs_list', req: 1, path: '/sdcard' }));
    const list = await waitFor((e) => e.t === 'fs_result' && e.req === 1);
    s.fs_list = list.ok ? list.entries.length : list;

    ws.send(CONTROL({ t: 'fs_mkdir', req: 2, path: '/sdcard/andromote-mock' }));
    await waitFor((e) => e.t === 'fs_result' && e.req === 2);
    ws.send(
      CONTROL({
        t: 'fs_upload',
        req: 3,
        transfer: 8,
        path: '/sdcard/andromote-mock/u.bin',
        size: uploadPayload.length,
        overwrite: true,
      })
    );
    await waitFor((e) => e.t === 'fs_upload_ready' && e.transfer === 8);
    for (let off = 0; off < uploadPayload.length; off += 65536) {
      ws.send(fileData(8, off, uploadPayload.subarray(off, off + 65536)));
    }
    ws.send(CONTROL({ t: 'fs_upload_end', transfer: 8 }));
    await waitFor(
      (e) =>
        (e.t === 'fs_upload_done' || e.t === 'fs_transfer_error') &&
        e.transfer === 8
    );

    ws.send(
      CONTROL({
        t: 'fs_download',
        req: 4,
        transfer: 9,
        path: '/sdcard/andromote-mock/u.bin',
      })
    );
    await waitFor((e) => e.t === 'fs_download_end' && e.transfer === 9, 20000);
    s.file_roundtrip = Buffer.concat(download).equals(uploadPayload);

    ws.send(
      CONTROL({ t: 'fs_delete', req: 5, path: '/sdcard/andromote-mock' })
    );
    s.fs_delete = (await waitFor((e) => e.t === 'fs_result' && e.req === 5)).ok;
    ws.send(CONTROL({ t: 'fs_delete', req: 6, path: '/' }));
    s.fs_delete_root_refused = (
      await waitFor((e) => e.t === 'fs_result' && e.req === 6)
    ).error;

    ws.send(CONTROL({ t: 'video', codec: 'jpeg', fps: 5 }));
    await new Promise((r) => setTimeout(r, 3000));
    ws.send(
      CONTROL({ t: 'video', codec: 'h264', max_size: 720, bitrate: 1000000 })
    );
    await new Promise((r) => setTimeout(r, 3000));

    ws.send(SYSTEM({ t: 'ended', reason: 'stopped' }));
    sessionDone = true;
    setTimeout(() => ws.close(), 200);
  };
  step().catch((e) => {
    s.error = String(e);
    log('viewer script failed', e);
    ws.close();
  });
  ws.on('close', () => {
    h264.end();
    log('relay closed');
    setTimeout(() => {
      fs.writeFileSync(
        path.join(OUT, 'report.json'),
        JSON.stringify(report, null, 2)
      );
      log('report written; polls after session continue to', report.polls);
      if (!argv.includes('--keep'))
        setTimeout(() => process.exit(s.error ? 1 : 0), 4000);
    }, 500);
  });
}

server.listen(PORT, () =>
  log(`mock Andromote server on :${PORT}, output ${OUT}`)
);
