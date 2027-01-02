/**
 * Session orchestration inside one DSH process.
 *
 * One AA runtime instance may host many DSH sessions. In v2 the platform root
 * session directly acts as the project Router; this class creates/reuses/
 * resumes the internal channel-router and worker sessions, keyed by
 * installation + role + caller-provided session key. v1 legacy entry dispatch
 * still uses it for the internal project-router session. It keeps only live
 * handles and the current turn's binding in memory.
 *
 * @module dsh-project-assistant/sessions
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { dispatchPrompt } from './prompts.js'

const BUSY_WAIT_MS = 5_000
const MIN_TURN_TIMEOUT_MS = 5_000

/**
 * Build the deterministic DSH session id.
 *
 * @param {{ prefix: string, role: string, installationId?: string | null, sessionKey: string }} options
 */
export function buildSessionKey({ prefix, role, installationId, sessionKey }) {
  const scope = installationId ? `${installationId}:` : ''
  return `${prefix}:${role}:${scope}${sessionKey}`
}

/**
 * A relayed user message. DSH requires a unique id and a source; role remains
 * `user` so the text reaches the model history.
 */
export function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'dsh-project-assistant', form: 'relay' },
    content: [{ type: 'text', text }],
  }
}

function recordOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function extractText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function readEvents(session, fromSeq) {
  if (typeof session?.readEvents === 'function') {
    return session.readEvents(fromSeq)
  }
  if (typeof session?.snapshotEvents === 'function') {
    return session.snapshotEvents(fromSeq)
  }
  return []
}

// A model can finish by emitting plain assistant text. It is invisible on
// the direct channel. Only a completed turn with *no tool calls* can be
// reminded once. Never replay an ambiguous delivery or interrupted turn.
async function skippedReply(agent, binding, fromSeq) {
  const source = binding.sourceEventId
  if (typeof fromSeq !== 'number' || !source || binding.deliveredSourceEventId ||
      binding.replyAttempted || (binding.quickReportSource !== source && binding.quickBriefSource !== source)) return false
  try {
    const events = await readEvents(agent.session, fromSeq)
    if (!Array.isArray(events) || events.some(event => event.type === 'tool/call' || event.type === 'tool/result')) return false
    const ended = events.filter(event => event.type === 'turn/end')
    return ended.length === 1 && ended[0].data?.reason?.kind === 'completed' &&
      events.some(event => event.type === 'assistant/message' && extractText(event.data?.message).trim())
  } catch {
    return false
  }
}

export class ProjectSessions {
  #ctx
  #config
  #setup
  #preview
  #resolve
  #beginTurn
  #onEvict
  #log
  #sessions = new Map()
  #bindings = new Map()
  #locks = new Map()
  #pending = new Map()
  #evicting = new Map()
  #roomLock = null
  #prepared = new WeakSet()
  #lastError = null

  /**
   * @param {{
   *   ctx: object,
   *   config: { sessionPrefix: string, workspaceRoot: string, turnTimeoutMs: number },
   *   setup?: (agentCtx: object, binding: Record<string, unknown>) => unknown,
   *   preview?: (binding: object, signal?: AbortSignal) => Promise<string>,
   *   resolve?: (key: string) => unknown,
   *   beginTurn?: (key: string) => void,
   *   onEvict?: (key: string) => void,
   *   log?: (message: string) => void,
   * }} options
   */
  constructor({
    ctx,
    config,
    setup,
    preview,
    resolve = () => null,
    beginTurn = () => {},
    onEvict = () => {},
    log = () => {},
  }) {
    this.#ctx = ctx
    this.#config = config
    this.#setup = setup
    this.#preview = preview
    this.#resolve = resolve
    this.#beginTurn = beginTurn
    this.#onEvict = onEvict
    this.#log = log
  }

  describe() {
    const agents = this.#agentRegistry()
    return {
      available: Boolean(agents?.create),
      live: this.#sessions.size,
      lastError: this.#lastError,
    }
  }

  /**
   * Run one turn of an internal session and return the captured structured
   * tool result plus the final assistant text.
   */
  async dispatch({
    role,
    sessionKey,
    prompt,
    installationId = null,
    context = {},
    entrySessionId = null,
    timeoutMs,
    signal,
  }) {
    const key = buildSessionKey({
      prefix: this.#config.sessionPrefix,
      role,
      installationId,
      sessionKey,
    })
    // Reserve this key before waiting for an in-flight eviction, so another
    // session's room-making cannot select it while we wait.
    this.#pending.set(key, (this.#pending.get(key) ?? 0) + 1)
    try {
      const eviction = this.#evicting.get(key)
      if (eviction) await eviction
      const binding = this.#identityBindingOf(key, {
        role,
        sessionKey,
        installationId,
        entrySessionId,
      })
      this.#beginTurn(key)
      const result = await this.#turn(binding, {
        prompt,
        context: recordOf(context),
        timeoutMs,
        signal,
      })
      return {
        ok: result.ok,
        role,
        sessionKey,
        sessionId: key,
        result: this.#resolve(key) ?? null,
        finalText: result.finalText ?? null,
        ...(result.error ? { error: result.error } : {}),
      }
    } finally {
      const pending = (this.#pending.get(key) ?? 0) - 1
      if (pending > 0) this.#pending.set(key, pending)
      else this.#pending.delete(key)
    }
  }

  /**
   * Start one internal turn and return as soon as it is queued, without
   * waiting for the model to finish. Direct CCE -> channel-router delivery uses
   * this to acknowledge admission while the channel Router and its Worker keep
   * running in the background. A busy session is reported instead of queued.
   */
  async start({
    role,
    sessionKey,
    prompt,
    installationId = null,
    context = {},
    entrySessionId = null,
    timeoutMs,
    setupBatch,
    beforeStart,
  }) {
    const key = buildSessionKey({
      prefix: this.#config.sessionPrefix,
      role,
      installationId,
      sessionKey,
    })
    this.#pending.set(key, (this.#pending.get(key) ?? 0) + 1)
    try {
      const eviction = this.#evicting.get(key)
      if (eviction) await eviction
      const binding = this.#identityBindingOf(key, {
        role,
        sessionKey,
        installationId,
        entrySessionId,
      })
      const release = await this.#acquire(key)
      if (!release) {
        const error = `会话 ${key} 的上一轮仍未结束，暂不投递新消息`
        this.#lastError = error
        return { ok: false, busy: true, error, role, sessionKey, sessionId: key }
      }
      let released = false
      const done = () => {
        if (released) return
        released = true
        release()
      }
      try {
        const entry = await this.#session(binding, setupBatch ? { ...context, setupBatch } : context)
        entry.lastUsedAt = Date.now()
        if (entry.busy) {
          const error = `会话 ${binding.key} 的上一轮仍未结束，暂不投递新消息`
          this.#lastError = error
          return { ok: false, busy: true, error, role, sessionKey, sessionId: key }
        }
        this.#beginTurn(key)
        if (typeof beforeStart === 'function') await beforeStart()
        this.#applyTurnContext(binding, { context: recordOf(context) })
        const text = await this.#turnPrompt(prompt, binding)
        const agent = entry.agent
        const restore = this.#turnModel(agent, binding, true)
        const fromSeq = agent.session?.seq
        let expired = false
        try {
          agent.followup?.(userMessage(text))
        } catch (error) {
          restore?.()
          const message = error?.message ?? String(error)
          this.#lastError = message
          this.#log(`会话 ${binding.key} 启动失败：${message}`)
          return { ok: false, error: message, role, sessionKey, sessionId: key }
        }
        const idle = (async () => {
          try {
            await (agent.whenIdle ? agent.whenIdle() : Promise.resolve())
            if (!expired && await skippedReply(agent, binding, fromSeq) && !expired) {
              agent.followup(userMessage(
                '刚才的普通文本没有发到原话题。请直接调用 reply，sourceEventId 使用 ' +
                binding.sourceEventId + '，message 填核对后的完整正文。成功后才用 worker_report 报 ready。',
              ))
              await agent.whenIdle()
            }
          } finally {
            restore?.()
          }
        })()
        const busy = idle.then(() => {}, (error) => {
          this.#log(`会话 ${binding.key} 回合失败：${error?.message ?? error}`)
        })
        entry.busy = busy
        // The turn now owns the entry. Later dispatches must see the busy flag
        // before touching the shared binding or current-batch files.
        done()
        busy.then(() => {
          if (entry.busy === busy) {
            entry.busy = null
            entry.lastUsedAt = Date.now()
          }
        })
        const budget = Math.max(
          MIN_TURN_TIMEOUT_MS,
          Number(timeoutMs) || this.#config.turnTimeoutMs,
        )
        const timer = setTimeout(() => {
          expired = true
          try {
            agent.cancel?.({
              kind: 'hook',
              reason: `project-assistant: 会话回合超时（${budget}ms）`,
            })
          } catch (cancelError) {
            this.#log(`取消会话 ${binding.key} 失败：${cancelError?.message ?? cancelError}`)
          }
        }, budget)
        timer.unref?.()
        busy.finally(() => clearTimeout(timer)).catch(() => {})
        return {
          ok: true,
          role,
          sessionKey,
          sessionId: key,
          started: true,
          done: busy,
        }
      } catch (error) {
        const message = error?.message ?? String(error)
        this.#lastError = message
        this.#log(`会话 ${binding.key} 启动失败：${message}`)
        return { ok: false, error: message, role, sessionKey, sessionId: key }
      } finally {
        done()
      }
    } finally {
      const pending = (this.#pending.get(key) ?? 0) - 1
      if (pending > 0) this.#pending.set(key, pending)
      else this.#pending.delete(key)
    }
  }

  #identityBindingOf(key, request) {
    const binding = this.#bindings.get(key) ?? {}
    Object.assign(binding, {
      key,
      sessionId: key,
      role: request.role,
      kind: request.role,
      sessionKey: request.sessionKey,
      installationId: request.installationId ?? null,
      entrySessionId: request.entrySessionId ?? null,
    })
    this.#bindings.set(key, binding)
    return binding
  }

  #applyTurnContext(binding, request) {
    // A binding is shared with the session's tool closures. Only update it
    // after any previous turn has settled; otherwise the old turn's tools could
    // read the new batch's ticket/sender fields.
    const identity = {
      key: binding.key,
      role: binding.role,
      sessionKey: binding.sessionKey,
      installationId: binding.installationId,
      entrySessionId: binding.entrySessionId,
    }
    for (const name of Object.keys(binding)) delete binding[name]
    Object.assign(binding, recordOf(request.context))
    Object.assign(binding, {
      key: identity.key,
      sessionId: identity.key,
      role: identity.role,
      kind: identity.role,
      sessionKey: identity.sessionKey,
      installationId: identity.installationId,
      entrySessionId: identity.entrySessionId,
    })
  }

  #turnModel(agent, binding, allowQuick = false) {
    // DSH persists model selection. Never leave an interrupted turn's
    // provider selected for a subsequent question on the same ticket.
    if (binding.role !== 'worker' || typeof agent.model?.select !== 'function') return
    const selected = agent.model.current?.()
    if (!selected) return
    if (selected.provider === 'agentarts-quick' || selected.provider === 'agentarts-draft') {
      agent.model.select({ provider: 'agentarts-model', model: selected.model })
      return
    }
    const source = binding.sourceEventId
    let configured
    if (binding.personalDraft) configured = process.env.DSH_QUICK_DRAFT_MODEL
    else if (source && binding.quickReportSource === source) configured = process.env.DSH_QUICK_REPORT_MODEL
    else if (source && binding.quickBriefSource === source) configured = process.env.DSH_QUICK_BRIEF_MODEL
    if (!allowQuick || !selected.model || selected.model !== configured ||
        selected.provider !== 'agentarts-model' || selected.reasoningEffort !== undefined) return
    agent.model.select({ provider: 'agentarts-quick', model: selected.model })
    return () => agent.model.select(selected)
  }

  async #turnPrompt(prompt, binding, signal) {
    const text = dispatchPrompt(prompt, binding)
    if (!this.#preview || binding.role !== 'worker') return text
    try {
      const preview = await this.#preview(binding, signal)
      return preview ? text + '\n\n' + preview : text
    } catch {
      // Optional enrichment must never prevent dispatch or grant extra tools.
      return text
    }
  }

  async #turn(binding, request) {
    const { prompt, timeoutMs, signal } = request
    const agents = this.#agentRegistry()
    if (!agents?.create) {
      const error = '宿主没有提供 agents 会话工厂（ctx.agents.create 不存在）'
      this.#lastError = error
      return { ok: false, error }
    }

    const release = await this.#acquire(binding.key)
    if (!release) {
      const error = `会话 ${binding.key} 的上一轮仍未结束，暂不投递新消息`
      this.#lastError = error
      return { ok: false, error }
    }

    let released = false
    const done = () => {
      if (released) return
      released = true
      release()
    }

    try {
      const entry = await this.#session(binding, request.context)
      entry.lastUsedAt = Date.now()
      const agent = entry.agent
      if (entry.busy) {
        const settled = await Promise.race([
          entry.busy.then(() => true, () => true),
          new Promise((resolveLater) => {
            const timer = setTimeout(() => resolveLater(false), BUSY_WAIT_MS)
            timer.unref?.()
          }),
        ])
        if (!settled) {
          const error = `会话 ${binding.key} 的上一轮仍未结束，暂不投递新消息`
          this.#lastError = error
          return { ok: false, error }
        }
      }

      // Safe now: no previous turn of this session is using the shared binding.
      this.#applyTurnContext(binding, request)
      const text = await this.#turnPrompt(prompt, binding, signal)
      signal?.throwIfAborted()
      const fromSeq = typeof agent.session?.seq === 'number' ? agent.session.seq : undefined
      const budget = Math.max(
        MIN_TURN_TIMEOUT_MS,
        Number(timeoutMs) || this.#config.turnTimeoutMs,
      )
      const run = (async () => {
        this.#turnModel(agent, binding)
        agent.followup?.(userMessage(text))
        await (agent.whenIdle ? agent.whenIdle() : Promise.resolve())
        const summary = await this.#turnSummary(agent, fromSeq)
        return summary.failure
          ? { ok: false, error: summary.failure, finalText: summary.finalText }
          : { ok: true, finalText: summary.finalText }
      })()
      const busy = run.then(() => {}, () => {})
      entry.busy = busy
      // The turn is now owned by the entry. Later callers wait on entry.busy;
      // holding the short acquisition lock any longer would only cause false
      // "busy" errors during long model turns.
      done()
      busy.then(() => {
        if (entry.busy === busy) {
          entry.busy = null
          entry.lastUsedAt = Date.now()
        }
      })

      let timedOut = false
      let timer
      let onAbort
      const timeoutPromise = new Promise((resolveLater) => {
        timer = setTimeout(() => {
          timedOut = true
          resolveLater({ ok: false, error: `会话回合超时（${budget}ms）`, timeout: true })
        }, budget)
        timer.unref?.()
      })
      const abortPromise = new Promise((resolveLater) => {
        if (!signal) return
        onAbort = () => resolveLater({ ok: false, error: '会话回合已取消', cancelled: true })
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })

      let outcome
      try {
        outcome = await Promise.race([run, timeoutPromise, abortPromise])
      } finally {
        clearTimeout(timer)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }
      if (outcome.timeout || outcome.cancelled) {
        try {
          agent.cancel?.({
            kind: 'hook',
            reason: outcome.timeout ? 'project-assistant: 会话回合超时' : 'project-assistant: 调用方已取消',
          })
        } catch (cancelError) {
          this.#log(`取消会话 ${binding.key} 失败：${cancelError?.message ?? cancelError}`)
        }
      }
      if (!outcome.ok) {
        this.#lastError = outcome.error
        this.#log(`会话 ${binding.key} 回合失败：${outcome.error}`)
      }
      return outcome
    } catch (error) {
      const message = error?.message ?? String(error)
      this.#lastError = message
      this.#log(`会话 ${binding.key} 失败：${message}`)
      return { ok: false, error: message }
    } finally {
      done()
    }
  }

  async #session(binding, context) {
    const key = binding.key
    const agents = this.#agentRegistry()
    if (typeof agents?.create !== 'function') throw new Error('宿主没有提供 agents 会话工厂')

    const existing = this.#sessions.get(key)
    if (existing && typeof agents.get !== 'function') return existing
    // MCP discovery runs during create/resume. A live turn still owns its
    // binding until it settles, so leave a busy Worker's context untouched.
    if (binding.role === 'worker' && !existing?.busy) {
      this.#applyTurnContext(binding, { context })
    }
    const live = await this.#liveAgent(key, agents)
    if (live) return this.#adopt(key, live, binding)
    if (existing) this.#sessions.delete(key)

    await this.#makeRoom()
    this.#ensureWorkspaceDir(binding.role)
    const agentOptions = this.#agentOptions()
    let setupRan = false
    const setup = this.#setup
      ? async (agentCtx) => {
          await this.#setup(agentCtx, binding)
          setupRan = true
        }
      : undefined
    const options = {
      sessionId: key,
      meta: { cwd: join(this.#config.workspaceRoot, binding.role) },
      ...(agentOptions ? { agentOptions } : {}),
      ...(setup ? { setup } : {}),
    }

    let agent
    let handle = null
    try {
      const created = await agents.create(options)
      agent = created?.agent ?? created
      if (created?.agent && typeof created.dispose === 'function') handle = created
    } catch (error) {
      if (this.#isOwnedRace(error)) {
        const raced = await this.#liveAgent(key, agents)
        if (raced) return this.#adopt(key, raced, binding)
      }
      if (error?.name !== 'SessionAlreadyExistsError' || typeof agents.resume !== 'function') throw error
      this.#log(`会话 ${key} 已存在，改为恢复`)
      try {
        const resumed = await agents.resume({
          resumeSessionId: key,
          ...(agentOptions ? { agentOptions } : {}),
          ...(setup ? { setup } : {}),
        })
        agent = resumed?.agent ?? resumed
        if (resumed?.agent && typeof resumed.dispose === 'function') handle = resumed
      } catch (resumeError) {
        if (this.#isOwnedRace(resumeError)) {
          const raced = await this.#liveAgent(key, agents)
          if (raced) return this.#adopt(key, raced, binding)
        }
        throw resumeError
      }
    }
    if (!agent) throw new Error(`宿主没有返回会话 ${key} 的 agent`)
    // DSH can wrap the same registry in different setup and agent.ctx proxies.
    // Register once per live agent, including after a successful resume.
    if (setupRan) this.#prepared.add(agent)
    else await this.#prepare(agent, binding, true)
    const entry = { agent, binding, busy: null, handle, lastUsedAt: Date.now() }
    this.#sessions.set(key, entry)
    return entry
  }

  async #liveAgent(key, agents = this.#agentRegistry()) {
    if (typeof agents?.get !== 'function') return null
    try {
      return (await agents.get(key)) ?? null
    } catch (error) {
      this.#log(`查询活会话 ${key} 失败：${error?.message ?? error}`)
      return null
    }
  }

  async #adopt(key, agent, binding) {
    const entry = this.#sessions.get(key)
    const target = entry && entry.agent === agent
      ? entry
      : { agent, binding, busy: null, handle: null, lastUsedAt: Date.now() }
    target.binding = binding
    target.lastUsedAt = Date.now()
    this.#sessions.set(key, target)
    await this.#prepare(agent, binding, false)
    return target
  }

  /**
   * Bound the number of live internal sessions in one DSH process. AgentArts
   * runs many sandboxes for a large deployment; within each sandbox this keeps
   * memory proportional to the configured working set instead of the number of
   * sessions ever touched. Evicted sessions stay on disk and are resumed by the
   * next dispatch. Active or claimed sessions are never selected.
   */
  async #makeRoom() {
    const max = this.#config.maxLiveSessions
    if (!(max > 0) || this.#sessions.size < max) return

    while (this.#roomLock) await this.#roomLock
    let unlock
    this.#roomLock = new Promise((resolve) => {
      unlock = resolve
    })
    try {
      while (this.#sessions.size >= max) {
        let candidate = null
        for (const [key, entry] of this.#sessions) {
          if (!entry.handle || entry.busy) continue
          if (this.#locks.has(key) || this.#pending.has(key) || this.#evicting.has(key)) continue
          if (!candidate || (entry.lastUsedAt ?? 0) < (candidate.entry.lastUsedAt ?? 0)) {
            candidate = { key, entry }
          }
        }
        if (!candidate) break

        const { key, entry } = candidate
        const eviction = Promise.resolve()
          .then(() => entry.handle.dispose())
          .catch((error) => {
            this.#log(`释放空闲会话 ${key} 失败：${error?.message ?? error}`)
          })
        this.#evicting.set(key, eviction)
        this.#sessions.delete(key)
        this.#bindings.delete(key)
        this.#onEvict(key)
        try {
          await eviction
        } finally {
          if (this.#evicting.get(key) === eviction) this.#evicting.delete(key)
        }
      }
    } finally {
      this.#roomLock = null
      unlock()
    }
  }

  async #prepare(agent, binding, fresh) {
    if (!this.#setup) return
    const agentCtx = agent?.ctx && typeof agent.ctx === 'object' ? agent.ctx : null
    if (this.#prepared.has(agent)) return
    if (!agentCtx) {
      if (fresh) return
      throw new Error('宿主返回的活会话没有 agent.ctx，无法挂载项目助手工具')
    }
    await this.#setup(agentCtx, binding)
    this.#prepared.add(agent)
  }

  #agentOptions() {
    let defaults = null
    try {
      defaults = this.#ctx.get?.('agentDefaultModel') ?? this.#ctx.agentDefaultModel ?? null
    } catch {
      defaults = null
    }
    if (typeof defaults?.currentSelection !== 'function') return undefined
    const selected = defaults.currentSelection()
    if (!selected?.provider || !selected?.model) return undefined
    return {
      get provider() {
        return defaults.currentSelection()?.provider
      },
      get model() {
        return defaults.currentSelection()?.model
      },
      get reasoningEffort() {
        return defaults.currentSelection()?.reasoningEffort
      },
    }
  }

  #ensureWorkspaceDir(role) {
    try {
      mkdirSync(join(this.#config.workspaceRoot, role), { recursive: true })
    } catch (error) {
      this.#log(`创建 ${role} 工作目录失败：${error?.message ?? error}`)
    }
  }

  #isOwnedRace(error) {
    return (
      error?.name === 'SessionAlreadyOwnedError' ||
      error?.name === 'SessionAlreadyExistsError' ||
      /already owned by an active write handle|already exists/i.test(String(error?.message ?? ''))
    )
  }

  async #turnSummary(agent, fromSeq) {
    const session = agent?.session
    let events = []
    try {
      events = (await readEvents(session, fromSeq)) ?? []
    } catch (error) {
      this.#log(`读取会话 ${agent?.id ?? ''} 的事件失败：${error?.message ?? error}`)
    }
    let failure = null
    let finalText = null
    let sawTurnEnd = false
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (!sawTurnEnd && event?.type === 'turn/end') {
        sawTurnEnd = true
        const reason = event.data?.reason
        if (reason?.kind === 'error') {
          const error = reason.error
          failure = error?.message || error?.code || '会话回合失败'
        }
      }
      if (!finalText && event?.type === 'assistant/message') {
        const text = extractText(event.data?.message)
        if (text) finalText = text
      }
      if (failure && finalText) break
    }
    return { failure, finalText }
  }

  async #acquire(key) {
    const deadline = Date.now() + BUSY_WAIT_MS
    for (;;) {
      const held = this.#locks.get(key)
      if (!held) break
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      const settled = await Promise.race([
        held.then(() => true, () => true),
        new Promise((resolveLater) => {
          const timer = setTimeout(() => resolveLater(false), remaining)
          timer.unref?.()
        }),
      ])
      if (!settled) return null
    }
    let unlock
    const gate = new Promise((resolve) => {
      unlock = resolve
    })
    this.#locks.set(key, gate)
    return () => {
      if (this.#locks.get(key) === gate) this.#locks.delete(key)
      unlock()
    }
  }

  #agentRegistry() {
    try {
      return this.#ctx.get?.('agents') ?? this.#ctx.agents ?? null
    } catch {
      return null
    }
  }
}
