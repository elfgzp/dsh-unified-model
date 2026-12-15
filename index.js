/**
 * Host half of the unified model/effort control.
 *
 * DeepSeek Harness keeps the model choice **per session** (`modelSelection`
 * projection), and `/model` only ever writes the session you are in. The
 * shipped default-model setting covers sessions that have not chosen yet, so
 * there is no built-in way to move a whole session history onto one
 * model/effort pair at once.
 *
 * This plugin owns exactly that missing operation. It does not patch a shipped
 * plugin, rewrite session logs, or touch projection caches: it calls the same
 * public host API the built-in `/model` dialog calls
 * (`sessionController.selectModel`), which appends a `model/selection` event —
 * a durable event whose schema carries `reasoningEffort`, so effort does travel
 * with the model and survives a restart.
 *
 * Batch runs execute on the Host, so closing the browser tab does not interrupt
 * them. The client half only starts a run and polls its progress.
 *
 * @module dsh-unified-model
 */

/** Cordis plugin name; stable per composition. */
export const name = 'unified-model'

/** Hard dependencies of the web composition. */
export const inject = ['webServer', 'connection', 'sessionController']

/** Route prefix owned by this plugin. */
const PREFIX = '/unified-model'

/** How many sessions are written concurrently. */
const CONCURRENCY = 8

/** Upper bound on a single run's failure detail. */
const MAX_FAILURES = 50

/**
 * One structured, client-displayable failure.
 */
export class UnifiedModelError extends Error {
  /**
   * @param {string} code - stable machine code the browser half maps to copy.
   * @param {string} message - human-readable reason.
   */
  constructor(code, message) {
    super(message)
    this.name = 'UnifiedModelError'
    this.code = code
  }
}

/** Write one JSON response, never throwing into the route. */
function sendJson(res, status, payload) {
  let body
  try {
    body = JSON.stringify(payload)
  } catch {
    body = JSON.stringify({ ok: false, code: 'serialize-failed', message: 'the response could not be serialized' })
    status = 500
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Read one bounded request body. */
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new UnifiedModelError('body-too-large', 'the request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Extract the selection a listed session currently carries.
 *
 * `list()` returns the client-visible `modelSelection` view — `{ lastUsed, next }` —
 * whose entries are validated against a schema that includes `reasoningEffort`.
 * A session with no recorded selection yields `undefined`: "unknown", which the
 * caller must treat as "write it" rather than "already equal".
 *
 * @param {object} item - one `SessionSummary` from `sessionController.list()`.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined} the selection.
 */
export function selectionOf(item) {
  const value = item?.projections?.values?.modelSelection
  if (value === null || typeof value !== 'object') return undefined
  const pick = value.next ?? value.lastUsed
  if (pick === null || typeof pick !== 'object') return undefined
  if (typeof pick.provider !== 'string' || typeof pick.model !== 'string') return undefined
  return {
    provider: pick.provider,
    model: pick.model,
    ...typeof pick.reasoningEffort !== 'string' || pick.reasoningEffort === ''
      ? {}
      : { reasoningEffort: pick.reasoningEffort },
  }
}

/** Whether a listed session is owned by subagent routing and cannot hold its own model. */
export function isSubagentOwned(item) {
  return item?.origin === 'subagent' || typeof item?.parentSessionId === 'string'
}

/**
 * Whether a session already carries the target selection.
 *
 * Compares all three components. When the session's effort is unknown while the
 * target pins one, the answer is `false` — a one-time rewrite is cheaper than
 * silently leaving effort unapplied. After that write the effort is durably
 * recorded, so later runs of the same target short-circuit.
 *
 * @param {object} current - selection read from the list, or `undefined`.
 * @param {object} target - the requested `{ provider, model, reasoningEffort? }`.
 * @returns {boolean} true when a write would be a no-op.
 */
export function alreadyMatches(current, target) {
  if (current === undefined) return false
  if (current.provider !== target.provider || current.model !== target.model) return false
  return (current.reasoningEffort ?? '') === (target.reasoningEffort ?? '')
}

/**
 * Write one session's selection through the official channel.
 *
 * `selectModel` resumes a cold session, which is the expensive part of a batch,
 * and can reject for reasons that are per-session (a foreign write handle, a
 * model the adapter refuses). Those are reported, never thrown past the batch.
 *
 * The model catalog is read through `readCatalog()`: DSH 0.2.3 moved it from
 * `sessionController.modelCatalog()` to `ctx.modelController.catalog()`, so the
 * helper picks whichever API the running host exposes.
 *
 * @param {object} sessionController - the host session controller.
 * @param {string} sessionId - target session identity.
 * @param {object} target - `{ provider, model, reasoningEffort? }`.
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>} per-session outcome.
 */
async function applyToOne(sessionController, sessionId, target) {
  try {
    const result = await sessionController.selectModel({ sessionId, ...target })
    if (result !== null && typeof result === 'object' && result.ok === false) {
      const error = result.error ?? {}
      return { ok: false, reason: `${error.code ?? 'error'}: ${error.message ?? ''}`.trim() }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Run one batch to completion, updating `run` in place.
 *
 * Two orderings matter here:
 *
 * 1. **Read before write.** `list()` already carries each session's selection, so
 *    matching sessions are skipped instead of being resumed and rewritten. A
 *    repeat click on an already-unified history finishes immediately.
 * 2. **Subagent sessions are excluded entirely.** They follow their parent's
 *    routing and the host rejects per-session selection for them; counting them
 *    as failures would be noise, so they are simply not targets.
 *
 * @param {object} sessionController - the host session controller.
 * @param {object} target - `{ provider, model, reasoningEffort? }`.
 * @param {{ scope: 'all' | 'others', excludeSessionId?: string }} options - which sessions to touch.
 * @param {object} run - mutable progress record.
 * @returns {Promise<void>} after every target has settled.
 */
async function runBatch(sessionController, target, options, run) {
  const listed = await sessionController.list({}, new AbortController().signal)
  const all = Array.isArray(listed?.items) ? listed.items : []

  /** @type {Array<{ sessionId: string, current?: object }>} */
  const targets = []
  for (const item of all) {
    if (isSubagentOwned(item)) {
      run.subagentCount += 1
      continue
    }
    if (options.scope === 'others' && item.sessionId === options.excludeSessionId) continue
    targets.push({ sessionId: item.sessionId, current: selectionOf(item) })
  }

  run.total = targets.length

  // Split up front so the reported totals are honest before any write lands.
  /** @type {Array<string>} */
  const pending = []
  for (const entry of targets) {
    if (alreadyMatches(entry.current, target)) run.already += 1
    else pending.push(entry.sessionId)
  }

  let cursor = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= pending.length) return
      const sessionId = pending[index]
      const outcome = await applyToOne(sessionController, sessionId, target)
      if (outcome.ok) run.ok += 1
      else if (run.failed.length < MAX_FAILURES) run.failed.push({ sessionId, reason: outcome.reason })
      else run.failedOverflow += 1
      run.done += 1
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker))
}

/** The public view of a run, detached from the mutable record. */
function snapshot(run) {
  if (run === null) return null
  return {
    runId: run.runId,
    running: run.running,
    model: run.model,
    reasoningEffort: run.reasoningEffort,
    scope: run.scope,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    total: run.total,
    done: run.done,
    ok: run.ok,
    already: run.already,
    skippedSubagents: run.subagentCount,
    failed: run.failed.slice(),
    failedOverflow: run.failedOverflow,
    error: run.error,
  }
}

/**
 * Validate the requested target selection out of one request body.
 * @param {unknown} body - decoded JSON body.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }} normalized target.
 */
function parseTarget(body) {
  if (typeof body !== 'object' || body === null) {
    throw new UnifiedModelError('bad-request', 'the request body must be an object')
  }
  const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (provider === '' || model === '') {
    throw new UnifiedModelError('bad-request', 'provider and model are required')
  }
  const effort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
  return {
    provider,
    model,
    ...effort === '' ? {} : { reasoningEffort: effort },
  }
}

/** Require a JSON content type for a mutating route. */
function requireJson(req) {
  const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (essence !== 'application/json') {
    throw new UnifiedModelError('bad-request', 'content-type must be application/json')
  }
}

/**
 * Project one catalog model into the wire shape the browser half reads.
 *
 * The catalog is the authority on which thinking levels a model publishes: an
 * unknown effort id would make the adapter reject the request, so the browser
 * half offers exactly this list and the Host validates against the same list
 * before writing anything.
 *
 * @param {object} model - one `ModelCatalogModel`.
 * @returns {object} the serializable description.
 */
function describeModel(model) {
  const description = {}
  if (model.description !== undefined) description.description = model.description
  if (model.reasoning !== undefined) {
    description.reasoning = {
      efforts: (model.reasoning.efforts ?? []).map((effort) => ({ id: effort.id, name: effort.name })),
      ...(model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
    }
  } else {
    description.reasoning = { efforts: [] }
  }
  return { id: model.id, name: model.name, ...description }
}

/**
 * Register the plugin's routes on the composition's web server.
 *
 * Every route runs behind the connection trust fence: trust is asked first, wire
 * validation second, the session service last.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 */
export function apply(ctx) {
  const webServer = ctx.get('webServer')
  const connection = ctx.get('connection')
  const sessionController = ctx.get('sessionController')
  if (webServer === undefined || connection === undefined || sessionController === undefined) {
    throw new Error('unified-model: the web composition (webServer, connection, sessionController) is required')
  }

  /** @type {object | null} */
  let activeRun = null

  /**
   * 取连接鉴权子服务。
   *
   * 必须用 ctx.get('connection.authentication') 而不是 connection.authentication：
   * Cordis 对**未在 inject 里声明**的服务访问会直接抛
   * `cannot get property "connection.authentication" without inject`，
   * 而这个异常发生在路由 handler 里，宿主只会回一个空 400 —— 面板上看到
   * 的就是「批量任务启动失败」。
   */
  const authenticationOf = () => {
    try {
      const direct = ctx.get('connection.authentication')
      if (direct !== undefined && direct !== null && typeof direct.authenticate === 'function') return direct
    } catch {
      // 旧宿主没有这个子服务。
    }
    try {
      const viaParent = connection?.authentication
      if (viaParent !== undefined && viaParent !== null && typeof viaParent.authenticate === 'function') return viaParent
    } catch {
      // 未 inject，不许直接读。
    }
    return undefined
  }

  /**
   * 判断请求是否应被信任栅栏拒绝，跨 DSH 版本兼容。
   *
   * | 版本 | API | 返回 |
   * | --- | --- | --- |
   * | ≤ 0.2.2 | connection.requestRejection({ headers }) | number \\| undefined |
   * | ≥ 0.2.3 | connection.authentication.authenticate({...}) | { peer } \\| { rejection } |
   *
   * @returns {number | undefined} 拒绝时的状态码；放行返回 undefined。
   */
  const rejectionOf = (req) => {
    const headers = req?.headers ?? {}

    // 新版：connection.authentication.authenticate(...)
    const authentication = authenticationOf()
    if (authentication !== undefined) {
      try {
        const admission = authentication.authenticate({
          headers,
          method: req?.method,
          url: req?.url,
          // node:http 的请求没有 AbortSignal，但要把 socket 断开状态传进去，
          // 否则已断开的 peer 会被当成活着的。
          socket: req?.socket === undefined || req.socket === null
            ? undefined
            : { destroyed: req.socket.destroyed === true },
        })
        if (admission !== null && typeof admission === 'object' && typeof admission.rejection === 'number') {
          return admission.rejection
        }
        return undefined
      } catch {
        // 落到旧 API。
      }
    }

    // 旧版：connection.requestRejection({ headers })
    if (typeof connection?.requestRejection === 'function') {
      try {
        const legacy = connection.requestRejection({ headers })
        return typeof legacy === 'number' ? legacy : undefined
      } catch {
        return undefined
      }
    }
    // 两个 API 都不在：宁可放行也不要把请求打死（宿主会回空 400）。
    return undefined
  }

  /** Reject a request the connection trust fence refuses. */
  const rejected = (req, res) => {
    const rejection = rejectionOf(req)
    if (rejection === undefined) return false
    sendJson(res, rejection, { ok: false, code: 'unauthorized', message: 'request rejected by the connection trust fence' })
    return true
  }

  /** Current default selection, tolerating a deployment without the service. */
  const readDefault = () => {
    const defaults = ctx.get('agentDefaultModel')
    if (defaults === undefined) return null
    try {
      return defaults.currentSelection()
    } catch {
      return null
    }
  }

  /**
   * Read the model catalog through the API the running DSH exposes.
   *
   * | 版本 | API |
   * | --- | --- |
   * | ≤ 0.2.2 | sessionController.modelCatalog() |
   * | ≥ 0.2.3 | ctx.modelController.catalog() |
   *
   * `modelCatalog` was removed from the session controller in 0.2.3 (the
   * `models-remote` upgrade guide); calling it on a current host throws
   * `sessionController.modelCatalog is not a function`. The service is read
   * with `ctx.get` rather than declared in `inject` so a host that predates
   * `modelController` still loads this plugin and uses the legacy call.
   */
  const readCatalog = () => {
    const models = ctx.get('modelController')
    if (models !== undefined && models !== null && typeof models.catalog === 'function') {
      return models.catalog()
    }
    if (typeof sessionController.modelCatalog === 'function') {
      return sessionController.modelCatalog()
    }
    throw new Error('unified-model: no model catalog API is available on this host')
  }

  // 1. Everything the client needs to render the panel: the model catalog (with
  //    each model's published effort levels), the current default, and every
  //    session's current selection.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: `${PREFIX}/state`,
    async handler(req, res) {
      if (rejected(req, res)) return
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'bad-request', message: 'GET required' })
        return
      }
      try {
        const signal = new AbortController().signal
        const [catalog, listed] = await Promise.all([
          readCatalog(),
          sessionController.list({}, signal),
        ])
        const sessions = []
        for (const item of listed?.items ?? []) {
          sessions.push({
            sessionId: item.sessionId,
            updatedAt: item.updatedAt,
            running: item.running === true,
            blank: item.blank === true,
            subagent: isSubagentOwned(item),
            selection: selectionOf(item) ?? null,
          })
        }
        sendJson(res, 200, {
          ok: true,
          default: readDefault(),
          catalog: {
            default: catalog?.default ?? null,
            groups: (catalog?.groups ?? []).map((group) => ({
              id: group.id,
              name: group.name,
              models: (group.models ?? []).map(describeModel),
            })),
            failures: catalog?.failures ?? [],
          },
          sessions,
          run: snapshot(activeRun),
        })
      } catch (error) {
        ctx.logger.warn?.(`unified-model: state failed: ${error instanceof Error ? error.message : String(error)}`)
        sendJson(res, 500, { ok: false, code: 'state-failed', message: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'unified-model: state route')

  // 2. Start one batch. Returns immediately; the loop keeps running on the Host.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: `${PREFIX}/apply`,
    async handler(req, res) {
      if (rejected(req, res)) return
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'bad-request', message: 'POST required' })
        return
      }
      let body
      try {
        requireJson(req)
        body = JSON.parse((await readBody(req)) || '{}')
      } catch (error) {
        sendJson(res, 400, { ok: false, code: 'bad-request', message: error instanceof Error ? error.message : String(error) })
        return
      }

      let target
      let options
      try {
        target = parseTarget(body)
        const scope = body.scope === 'others' ? 'others' : 'all'
        const excludeSessionId = typeof body.excludeSessionId === 'string' ? body.excludeSessionId : undefined
        if (scope === 'others' && excludeSessionId === undefined) {
          throw new UnifiedModelError('bad-request', 'scope "others" requires excludeSessionId')
        }
        options = { scope, excludeSessionId }
      } catch (error) {
        const known = error instanceof UnifiedModelError
        sendJson(res, known ? 400 : 500, {
          ok: false,
          code: known ? error.code : 'apply-failed',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }

      if (activeRun?.running === true) {
        sendJson(res, 409, {
          ok: false,
          code: 'busy',
          message: 'a previous batch is still running',
          run: snapshot(activeRun),
        })
        return
      }

      // Validate the target once through the official resolver before touching
      // any session: an unknown model or an unsupported effort must fail the
      // request, not 60 individual sessions.
      try {
        const probe = await readCatalog()
        const known = (probe?.groups ?? []).some((group) =>
          group.id === target.provider && (group.models ?? []).some((model) => model.id === target.model))
        if (!known) {
          sendJson(res, 400, {
            ok: false,
            code: 'model-unknown',
            message: `the catalog does not list ${target.provider}/${target.model}`,
          })
          return
        }
        if (target.reasoningEffort !== undefined) {
          const model = (probe?.groups ?? [])
            .find((group) => group.id === target.provider)
            ?.models?.find((entry) => entry.id === target.model)
          const published = (model?.reasoning?.efforts ?? []).map((effort) => effort.id)
          if (published.length > 0 && !published.includes(target.reasoningEffort)) {
            sendJson(res, 400, {
              ok: false,
              code: 'effort-unsupported',
              message: `${target.provider}/${target.model} publishes ${published.join(', ')}; ${target.reasoningEffort} is not one of them`,
            })
            return
          }
        }
      } catch (error) {
        ctx.logger.warn?.(`unified-model: target validation failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      const run = {
        runId: `run-${Date.now().toString(36)}`,
        running: true,
        model: `${target.provider}/${target.model}`,
        reasoningEffort: target.reasoningEffort ?? null,
        scope: options.scope,
        startedAt: Date.now(),
        finishedAt: null,
        total: 0,
        done: 0,
        ok: 0,
        already: 0,
        subagentCount: 0,
        failed: [],
        failedOverflow: 0,
        error: null,
      }
      activeRun = run

      runBatch(sessionController, target, options, run)
        .catch((error) => {
          run.error = error instanceof Error ? error.message : String(error)
        })
        .finally(() => {
          run.running = false
          run.finishedAt = Date.now()
        })

      sendJson(res, 200, { ok: true, runId: run.runId, run: snapshot(run) })
    },
  }), 'unified-model: apply route')

  // 3. Poll one run's progress.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: `${PREFIX}/status`,
    handler(req, res) {
      if (rejected(req, res)) return
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'bad-request', message: 'GET required' })
        return
      }
      sendJson(res, 200, { ok: true, run: snapshot(activeRun) })
    },
  }), 'unified-model: status route')

  // 4. Write the deployment default, so sessions created later start on the same
  //    model and effort instead of falling back to whatever was there before.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: `${PREFIX}/default`,
    async handler(req, res) {
      if (rejected(req, res)) return
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'bad-request', message: 'POST required' })
        return
      }
      const defaults = ctx.get('agentDefaultModel')
      if (defaults === undefined) {
        sendJson(res, 501, {
          ok: false,
          code: 'unsupported',
          message: 'this deployment mounts no agentDefaultModel service',
        })
        return
      }
      let target
      try {
        requireJson(req)
        const body = JSON.parse((await readBody(req)) || '{}')
        target = parseTarget(body)
      } catch (error) {
        sendJson(res, 400, { ok: false, code: 'bad-request', message: error instanceof Error ? error.message : String(error) })
        return
      }
      try {
        await defaults.saveSelection(target)
        sendJson(res, 200, { ok: true, default: readDefault() })
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          code: 'default-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    },
  }), 'unified-model: default route')
}
