/**
 * Security property: the Vite dev server this project starts must not return
 * the contents of a source-map file that resolves outside the optimized
 * dependency directory, even when the request URL begins with that
 * directory's public prefix and continues with parent-directory segments.
 *
 * These assertions fail while Vite reads that resolved path unconditionally.
 * They pass once those requests no longer yield the outside file.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)

function sourceMap(marker) {
  return JSON.stringify({
    version: 3,
    file: 'outside.js',
    sources: ['outside.ts'],
    sourcesContent: [marker],
    names: [],
    mappings: '',
  })
}

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: { host: `127.0.0.1:${port}` },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

/**
 * Build a request path that starts with the optimized-deps URL prefix and
 * then leaves that directory via parent segments. The path is not normalized
 * by the client; Node's HTTP `path` option is written on the request line
 * as given.
 */
function traversalUrl(prefix, fromDirectory, targetFile) {
  const relative = path.relative(fromDirectory, targetFile).split(path.sep).join('/')
  assert.ok(
    relative.startsWith('../'),
    `fixture ${targetFile} must sit outside ${fromDirectory}`,
  )
  return `${prefix}${relative}`
}

function encodeParentSegments(urlPath) {
  return urlPath.replaceAll('../', '%2e%2e/')
}

async function listen(inlineConfig) {
  const server = await createServer({
    configFile: path.join(projectRoot, 'vite.config.ts'),
    logLevel: 'silent',
    server: { port: 0, strictPort: true },
    ...inlineConfig,
  })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === 'string') {
    await server.close()
    throw new Error('dev server did not bind a TCP port')
  }
  return { server, port: address.port }
}

test(
  'optimized-dependency sourcemap URLs cannot read a source map outside the project',
  { timeout: 120_000 },
  async () => {
    const fixtureDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'vite-sourcemap-outside-'),
    )
    const outsideMarker = `outside-sourcemap-marker-${process.pid}-project`
    const insideMarker = `inside-deps-sourcemap-marker-${process.pid}`
    const outsideMap = path.join(fixtureDir, 'secret.map')
    await fs.writeFile(outsideMap, sourceMap(outsideMarker))

    const { server, port } = await listen({})
    const insideMap = path.join(
      server.config.cacheDir,
      'deps',
      'in-deps-fixture.map',
    )
    try {
      await fs.mkdir(path.dirname(insideMap), { recursive: true })
      await fs.writeFile(insideMap, sourceMap(insideMarker))

      const depsUrlPrefix = '/node_modules/.vite/deps/'
      const depsDirectory = path.join(server.config.root, 'node_modules/.vite/deps')
      const rawTraversal = traversalUrl(depsUrlPrefix, depsDirectory, outsideMap)
      const encodedTraversal = encodeParentSegments(rawTraversal)
      const directFsUrl = `/@fs${outsideMap.startsWith('/') ? outsideMap : `/${outsideMap}`}`
      const insideUrl = `${depsUrlPrefix}in-deps-fixture.map`

      const [raw, encoded, direct, inside] = await Promise.all([
        httpGet(port, rawTraversal),
        httpGet(port, encodedTraversal),
        httpGet(port, directFsUrl),
        httpGet(port, insideUrl),
      ])

      assert.ok(
        inside.body.includes(insideMarker),
        'a source map stored in the optimized deps directory is still served',
      )
      assert.ok(
        !direct.body.includes(outsideMarker),
        'a filesystem URL for the same outside source map must stay blocked',
      )
      const leaks = [
        ['parent-segment optimized-deps sourcemap URL', raw],
        ['percent-encoded parent segments in an optimized-deps sourcemap URL', encoded],
      ].filter(([, response]) => response.body.includes(outsideMarker))
      assert.deepEqual(
        leaks.map(([label]) => label),
        [],
        `outside source map contents were returned for: ${leaks.map(([label]) => label).join('; ')}`,
      )
    } finally {
      await server.close()
      await fs.rm(insideMap, { force: true })
      await fs.rm(fixtureDir, { recursive: true, force: true })
    }
  },
)

test(
  'optimized-dependency sourcemap URLs that use the /@fs prefix cannot leave the deps directory',
  { timeout: 120_000 },
  async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vite-sourcemap-fs-prefix-'))
    const cacheDir = path.join(scratch, 'cache')
    const outsideMarker = `outside-sourcemap-marker-${process.pid}-fs-prefix`
    const outsideMap = path.join(scratch, 'secret.map')
    await fs.writeFile(outsideMap, sourceMap(outsideMarker))

    const { server, port } = await listen({ cacheDir })
    try {
      const depsDirectory = path.join(server.config.cacheDir, 'deps')
      const prefixRoot = depsDirectory.startsWith('/')
        ? depsDirectory.slice(1)
        : depsDirectory
      const prefix = `/@fs/${prefixRoot.split(path.sep).join('/')}/`
      const rawTraversal = traversalUrl(prefix, depsDirectory, outsideMap)
      assert.ok(rawTraversal.startsWith('/@fs/'))

      const raw = await httpGet(port, rawTraversal)
      const encoded = await httpGet(port, encodeParentSegments(rawTraversal))
      const leaks = [
        ['/@fs optimized-deps sourcemap URL with parent segments', raw],
        ['percent-encoded parent segments on an /@fs optimized-deps sourcemap URL', encoded],
      ].filter(([, response]) => response.body.includes(outsideMarker))
      assert.deepEqual(
        leaks.map(([label]) => label),
        [],
        `outside source map contents were returned for: ${leaks.map(([label]) => label).join('; ')}`,
      )
    } finally {
      await server.close()
      await fs.rm(scratch, { recursive: true, force: true })
    }
  },
)
