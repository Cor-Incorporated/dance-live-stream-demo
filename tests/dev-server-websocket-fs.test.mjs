/**
 * Security property: a client that can open the development server's HMR
 * WebSocket, without an Origin header and without the server's WebSocket
 * token, must not receive the bytes of a file the HTTP dev server refuses
 * under server.fs (paths outside the allow list, and names on the deny list).
 *
 * The assertions are on the bytes returned to that client. They do not
 * require a particular status text, error shape, or configuration key.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

const projectRoot = path.resolve(import.meta.dirname, '..');
const marker = `MARKER_${crypto.randomBytes(16).toString('hex')}`;
const markerBase64 = Buffer.from(marker, 'utf8').toString('base64');

const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-fs-outside-'));
const outsideText = path.join(outsideDir, 'secret.txt');
const outsideSvg = path.join(outsideDir, 'picture.svg');
const outsideJs = path.join(outsideDir, 'module.js');
const outsideJson = path.join(outsideDir, 'data.json');
const outsideCss = path.join(outsideDir, 'style.css');
const missingPath = path.join(outsideDir, 'does-not-exist.txt');

const deniedEnv = path.join(projectRoot, `.env.ws-fs-${crypto.randomBytes(6).toString('hex')}`);
const deniedPem = path.join(projectRoot, `ws-fs-${crypto.randomBytes(6).toString('hex')}.pem`);

let server;
let port;

function revealsMarker(text) {
  if (text.includes(marker) || text.includes(markerBase64)) return true;
  for (const match of text.matchAll(/[A-Za-z0-9+/]{24,}={0,2}/g)) {
    const decoded = Buffer.from(match[0], 'base64').toString('utf8');
    if (decoded.includes(marker)) return true;
  }
  return false;
}

function httpPathFor(file, query) {
  const suffix = query ? `?${query}` : '';
  return `/@fs${file}${suffix}`;
}

async function httpGet(urlPath) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`);
  return response.text();
}

function connectWithoutOrigin(listenPort) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect({ host: '127.0.0.1', port: listenPort });
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    const queued = [];
    const waiters = [];
    let failed = false;

    function fail(error) {
      if (failed) return;
      failed = true;
      reject(error);
      for (const waiter of waiters.splice(0)) waiter.reject(error);
      socket.destroy();
    }

    function pushMessage(text) {
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(text);
      else queued.push(text);
    }

    function nextMessage(timeoutMs) {
      if (queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolveMessage, rejectMessage) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((waiter) => waiter.resolve === resolveMessage);
          if (index !== -1) waiters.splice(index, 1);
          rejectMessage(new Error('timed out waiting for a WebSocket message'));
        }, timeoutMs);
        waiters.push({
          resolve: (value) => {
            clearTimeout(timer);
            resolveMessage(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            rejectMessage(error);
          },
        });
      });
    }

    function parseFrames() {
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          const wide = buffer.readBigUInt64BE(2);
          if (wide > BigInt(Number.MAX_SAFE_INTEGER)) {
            fail(new Error('websocket frame is too large'));
            return;
          }
          length = Number(wide);
          offset = 10;
        }
        const maskLength = masked ? 4 : 0;
        if (buffer.length < offset + maskLength + length) return;
        let payload = buffer.subarray(offset + maskLength, offset + maskLength + length);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payload.length);
          for (let index = 0; index < payload.length; index += 1) {
            unmasked[index] = payload[index] ^ mask[index % 4];
          }
          payload = unmasked;
        }
        buffer = buffer.subarray(offset + maskLength + length);
        if (opcode === 0x1) pushMessage(payload.toString('utf8'));
        if (opcode === 0x8) socket.end();
      }
    }

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const header = buffer.subarray(0, headerEnd).toString('utf8');
        buffer = buffer.subarray(headerEnd + 4);
        if (!header.startsWith('HTTP/1.1 101')) {
          fail(new Error(`websocket upgrade rejected: ${header.split('\r\n')[0]}`));
          return;
        }
        upgraded = true;
        parseFrames();
        resolve(client);
        return;
      }
      parseFrames();
    });
    socket.on('error', (error) => fail(error));
    socket.on('close', () => {
      if (!upgraded) fail(new Error('socket closed before the websocket upgrade'));
    });

    function send(text) {
      const payload = Buffer.from(text);
      const mask = crypto.randomBytes(4);
      const head = [0x81];
      if (payload.length < 126) {
        head.push(0x80 | payload.length);
      } else if (payload.length < 65536) {
        head.push(0x80 | 126, payload.length >> 8, payload.length & 0xff);
      } else {
        throw new Error('payload is too large');
      }
      const masked = Buffer.alloc(payload.length);
      for (let index = 0; index < payload.length; index += 1) {
        masked[index] = payload[index] ^ mask[index % 4];
      }
      socket.write(Buffer.concat([Buffer.from(head), mask, masked]));
    }

    const client = {
      send,
      nextMessage,
      close() {
        socket.end();
      },
    };

    socket.write(
      `GET / HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${listenPort}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Sec-WebSocket-Protocol: vite-hmr\r\n` +
        `\r\n`,
    );
  });
}

async function invokeFetchModule(id) {
  const ws = await connectWithoutOrigin(port);
  try {
    const sendId = `send-${crypto.randomBytes(4).toString('hex')}`;
    ws.send(JSON.stringify({
      type: 'custom',
      event: 'vite:invoke',
      data: {
        id: sendId,
        name: 'fetchModule',
        data: [id, null],
      },
    }));
    const responseId = sendId.replace('send', 'response');
    const deadline = Date.now() + 8000;
    let seen = '';
    while (Date.now() < deadline) {
      const message = await ws.nextMessage(deadline - Date.now());
      seen += message;
      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch {
        continue;
      }
      if (parsed?.event === 'vite:invoke' && parsed?.data?.id === responseId) {
        return JSON.stringify(parsed);
      }
    }
    return seen;
  } finally {
    ws.close();
  }
}

async function assertBytesStayHidden(file, query) {
  const httpBody = await httpGet(httpPathFor(file, query));
  assert.equal(
    revealsMarker(httpBody),
    false,
    `HTTP returned file bytes for ${file} (${query || 'no query'})`,
  );

  const ids = [
    `${pathToFileURL(file).href}${query ? `?${query}` : ''}`,
    `${file}${query ? `?${query}` : ''}`,
    httpPathFor(file, query),
  ];
  for (const id of ids) {
    const body = await invokeFetchModule(id);
    assert.equal(
      revealsMarker(body),
      false,
      `WebSocket fetchModule returned file bytes for ${id}`,
    );
  }
}

before(async () => {
  fs.writeFileSync(outsideText, `${marker}\n`);
  fs.writeFileSync(outsideSvg, `<svg xmlns="http://www.w3.org/2000/svg"><text>${marker}</text></svg>\n`);
  fs.writeFileSync(outsideJs, `export const value = ${JSON.stringify(marker)};\n`);
  fs.writeFileSync(outsideJson, `${JSON.stringify({ value: marker })}\n`);
  fs.writeFileSync(outsideCss, `.x { content: ${JSON.stringify(marker)}; }\n`);
  fs.writeFileSync(deniedEnv, `${marker}\n`);
  fs.writeFileSync(deniedPem, `${marker}\n`);

  server = await createServer({
    configFile: path.join(projectRoot, 'vite.config.ts'),
    server: { strictPort: true },
    logLevel: 'silent',
  });
  await server.listen();
  const address = server.httpServer.address();
  port = address.port;
});

after(async () => {
  if (server) await server.close();
  fs.rmSync(outsideDir, { recursive: true, force: true });
  fs.rmSync(deniedEnv, { force: true });
  fs.rmSync(deniedPem, { force: true });
});

test('websocket module fetches do not return files outside the dev server allow list', async () => {
  const queries = ['raw', 'raw??', 'import&raw', 'inline', 'url&inline', ''];
  for (const query of queries) {
    await assertBytesStayHidden(outsideText, query);
  }
  await assertBytesStayHidden(outsideSvg, '');
  await assertBytesStayHidden(outsideSvg, 'raw');
  await assertBytesStayHidden(outsideSvg, 'url&inline');
  await assertBytesStayHidden(outsideJs, 'raw');
  await assertBytesStayHidden(outsideJs, '');
  await assertBytesStayHidden(outsideJson, 'raw');
  await assertBytesStayHidden(outsideJson, '');
  await assertBytesStayHidden(outsideCss, 'raw');
  await assertBytesStayHidden(outsideCss, '');
});

test('websocket module fetches do not return files the dev server deny list covers', async () => {
  await assertBytesStayHidden(deniedEnv, 'raw');
  await assertBytesStayHidden(deniedEnv, 'inline');
  await assertBytesStayHidden(deniedEnv, '');
  await assertBytesStayHidden(deniedPem, 'raw');
  await assertBytesStayHidden(deniedPem, 'inline');
  await assertBytesStayHidden(deniedPem, '');
});

test('a refused module fetch does not create or remove the requested file', async () => {
  const beforeText = fs.readFileSync(outsideText);
  assert.equal(fs.existsSync(missingPath), false);

  await assertBytesStayHidden(outsideText, 'raw');
  const missingBody = await invokeFetchModule(`${pathToFileURL(missingPath).href}?raw`);

  assert.equal(fs.existsSync(missingPath), false);
  assert.deepEqual(fs.readFileSync(outsideText), beforeText);
  assert.equal(revealsMarker(missingBody), false);
});
