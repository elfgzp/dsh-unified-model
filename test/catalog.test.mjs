import { test } from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

/**
 * Minimal fake webServer/connection pair that captures the route handlers the
 * plugin registers, so a single GET can drive the real /state handler.
 *
 * `legacy` builds a pre-0.2.3 context: no modelController service, and the
 * catalog lives on sessionController.modelCatalog() instead.
 */
function harness({ legacy = false } = {}) {
  const routes = new Map()
  const effects = []
  const catalog = {
    default: { provider: 'p', model: 'm' },
    routableProviders: ['p'],
    groups: [
      {
        id: 'p',
        name: 'Provider P',
        models: [
          { id: 'm', name: 'Model M', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
        ],
      },
    ],
    failures: [],
  }
  let catalogCalls = 0
  const source = {
    async catalog() {
      catalogCalls += 1
      return catalog
    },
  }
  const modelController = legacy ? undefined : source
  const sessionController = {
    async list() {
      return { items: [] }
    },
    ...(legacy ? { modelCatalog: source.catalog } : {}),
  }
  const agentDefaultModel = {
    currentSelection() {
      return { provider: 'p', model: 'm' }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'connection') return connection
      if (name === 'sessionController') return sessionController
      if (name === 'modelController') return modelController
      if (name === 'agentDefaultModel') return agentDefaultModel
      return undefined
    },
    effect(disposable, label) {
      // Cordis ctx.effect invokes the callback and keeps its disposer.
      const result = disposable()
      effects.push({ result, label })
      return result
    },
    logger: { warn() {} },
  }
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const connection = {
    authentication: {
      authenticate() {
        return { peer: { kind: 'browser' } }
      },
    },
  }
  return { ctx, routes, effects, catalog, catalogCalls: () => catalogCalls }
}

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    writeHead(code, headers) {
      this.statusCode = code
      Object.assign(this.headers, headers)
    },
    end(body) {
      this.body = body
    },
  }
}

async function getState(h) {
  apply(h.ctx)
  const route = h.routes.get('/unified-model/state')
  assert.ok(route, 'the /state route must be registered')
  const res = response()
  await route.handler({ method: 'GET', headers: {}, url: '/unified-model/state' }, res)
  return res
}

test('/state reads the model catalog from modelController.catalog() on DSH 0.3', async () => {
  const h = harness()
  const res = await getState(h)
  assert.equal(res.statusCode, 200, `state route failed: ${res.body}`)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.catalog.groups[0].id, 'p')
  assert.equal(h.catalogCalls(), 1, 'catalog must come from modelController.catalog()')
})

test('/state falls back to sessionController.modelCatalog() on older DSH', async () => {
  const h = harness({ legacy: true })
  const res = await getState(h)
  assert.equal(res.statusCode, 200, `state route failed: ${res.body}`)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.catalog.groups[0].id, 'p')
  assert.equal(h.catalogCalls(), 1, 'catalog must come from the legacy sessionController call')
})
