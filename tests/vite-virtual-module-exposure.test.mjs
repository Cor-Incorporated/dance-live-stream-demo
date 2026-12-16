/**
 * Security properties for the Vite dev server this repo starts with `npm run dev`.
 *
 * An unauthenticated client who can reach that server must not be able to use the
 * built-in `__vite-browser-external` or `__vite-optional-peer-dep` virtual modules
 * to read files outside the project or to run code in the dev-server process.
 *
 * These assertions fail while Vite embeds the request-derived module id into
 * generated JavaScript without escaping, and pass once that input can no longer
 * drive server-side import handling or Worker option evaluation.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function request(port, urlPath, host) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: {
          host: host ?? `127.0.0.1:${port}`,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function virtualModuleUrl(id) {
  // encodeURI keeps "/" and ":" so Vite's decodeURI rebuilds the same module id.
  // "?import" forces the dev server to transform the URL even when the id has a suffix.
  return `${encodeURI(`/@id/${id}`)}?import`;
}

async function withDevServer(fn) {
  const server = await createServer({
    root: projectRoot,
    configFile: path.join(projectRoot, 'vite.config.ts'),
    server: { port: 0 },
    logLevel: 'error',
  });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.equal(address.family, 'IPv4');
    // The shipped config binds every interface. Keep the test on that server.
    assert.equal(address.address, '0.0.0.0');
    await fn({
      port: address.port,
      // Any IPv4 Host is accepted by this Vite version, so a remote client
      // can address the server by the machine's network address.
      host: `192.0.2.10:${address.port}`,
    });
  } finally {
    await server.close();
  }
}

describe('network-exposed Vite dev server', { concurrency: 1 }, () => {
  test('a crafted __vite-browser-external request cannot disclose a file outside the project', async () => {
    const secret = path.join(
      os.tmpdir(),
      `vite-outside-${process.pid}-${Date.now()}.txt`,
    );
    const sentinel = `outside-file-sentinel-${process.pid}-${Date.now()}`;
    fs.writeFileSync(secret, sentinel);
    try {
      await withDevServer(async ({ port, host }) => {
        const before = await request(port, `/@fs${secret}?raw`, host);
        assert.equal(
          before.body.includes(sentinel),
          false,
          'file outside the project was readable before any virtual-module request',
        );

        const id = `__vite-browser-external:\`;import(${JSON.stringify(secret)});\`\``;
        await request(port, virtualModuleUrl(id), host);

        const after = await request(port, `/@fs${secret}?raw`, host);
        assert.equal(
          after.body.includes(sentinel),
          false,
          'virtual module request made a file outside the project readable',
        );
      });
    } finally {
      fs.unlinkSync(secret);
    }
  });

  test('a crafted __vite-browser-external request cannot run code in the dev-server process', async () => {
    const marker = path.join(
      os.tmpdir(),
      `vite-exec-browser-${process.pid}-${Date.now()}`,
    );
    fs.rmSync(marker, { force: true });
    try {
      await withDevServer(async ({ port, host }) => {
        const payload =
          '`;new Worker(new URL("./x.js", import.meta.url), {get type(){globalThis.process.getBuiltinModule("fs").writeFileSync(' +
          JSON.stringify(marker) +
          ',"executed");return "classic"}});``';
        await request(
          port,
          virtualModuleUrl(`__vite-browser-external:${payload}`),
          host,
        );
        assert.equal(
          fs.existsSync(marker),
          false,
          'dev-server process executed code from a __vite-browser-external request',
        );
      });
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  test('a crafted __vite-optional-peer-dep request cannot run code in the dev-server process', async () => {
    const marker = path.join(
      os.tmpdir(),
      `vite-exec-peer-${process.pid}-${Date.now()}`,
    );
    fs.rmSync(marker, { force: true });
    try {
      await withDevServer(async ({ port, host }) => {
        // The id is split on ":"; the payload must not contain another colon.
        const peer =
          '`;new Worker(new URL("./x.js", import.meta.url), {get type(){globalThis.process.getBuiltinModule("fs").writeFileSync(' +
          JSON.stringify(marker) +
          ',"executed");return "classic"}});//';
        await request(
          port,
          virtualModuleUrl(`__vite-optional-peer-dep:${peer}:parent`),
          host,
        );
        assert.equal(
          fs.existsSync(marker),
          false,
          'dev-server process executed code from a __vite-optional-peer-dep request',
        );
      });
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });
});
