import { mkdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service'
import { AcpRuntime, normalizePayload, project, RuntimeError, toRuntimeError } from '@agentarts/harness-dsh-runtime'
import { requireDeploymentWorkloadAccessToken, type HostedDshConfig } from './acp-config.js'
import {
    directChannelBusy,
    dispatchChannelBatch as sendChannelBatch,
    dispatchWorkSessionBatch as sendWorkSessionBatch,
    type ChannelDispatchRequest,
    type ChannelDispatchReceipt,
} from './channel-dispatch.js'
import { SdkCredentialProvider, waitForCredentialSetup, type CredentialProvider } from './credential.js'
import { managedChatSessionKey } from './managed-chat-sessions.js'
import { runPlaygroundTurn } from './playground.js'
import { hasPlaygroundResourceOverrides } from './playground-resources.js'
import type { ProtocolAuthMode } from './protocol-options.js'
import type { HarnessRequest, HarnessRunner } from './runner.js'
import { readScopeLayout, scopeDirectory, type BoundScope, type ScopeLayout } from './scope-layout.js'

interface ManagedChatTurn {
    principal: ExecutionPrincipal
    sessionId: string
    requestId: string
    query: string
    /** X-HW-AgentGateway-User-Id, used only for memory in trusted gateway mode. */
    userId?: string
    /** Authentication mode of the current Managed Chat transport. */
    authMode?: ProtocolAuthMode
    skills?: readonly string[]
    /** Requested project directory, resolved within the configured workspace. */
    cwd?: string
}

async function resolveProjectDir(root: string, requested: string): Promise<string> {
    const [workspace, candidate] = await Promise.all([realpath(root), realpath(requested)]).catch(() => {
        throw new RuntimeError('Workspace or project directory does not exist', { code: 'INVALID_PROJECT_DIR', statusCode: 400 })
    })
    const fromRoot = relative(workspace, candidate)
    if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
        throw new RuntimeError('Project directory is outside the configured workspace', { code: 'INVALID_PROJECT_DIR', statusCode: 400 })
    }
    const info = await stat(candidate).catch(() => undefined)
    if (!info?.isDirectory()) {
        throw new RuntimeError('Project path must be a directory', { code: 'INVALID_PROJECT_DIR', statusCode: 400 })
    }
    return candidate
}

export class DshRunner implements HarnessRunner {
    readonly runtime: AcpRuntime
    readonly scopeLayout: ScopeLayout | undefined
    private prepareCredentials: HostedDshConfig['prepareCredentials']
    private readonly preparePlaygroundDefaults: HostedDshConfig['preparePlaygroundDefaults']
    private credentialSetup?: Promise<void>
    private readonly memoryUserIsolationEnabled: boolean
    private readonly memoryActorIdLocked: boolean
    private readonly shutdown = new AbortController()
    private scopeRoot?: string
    private scopeBinding?: BoundScope
    private layoutStarted = false
    private dshAttempted = false
    private projectWarmup?: Promise<void>
    private retryWarmupAfter = 0

    constructor({ prepareCredentials, preparePlaygroundDefaults, memoryUserIsolationEnabled = false,
        memoryActorIdLocked = false, ...config }: HostedDshConfig,
        private readonly playgroundCredentials: CredentialProvider = SdkCredentialProvider.fromRegion()) {
        this.prepareCredentials = prepareCredentials
        this.preparePlaygroundDefaults = preparePlaygroundDefaults
        this.scopeLayout = readScopeLayout(process.env, config.acpEnv.AGENTRUN_DIR ?? '')
        // Scope layout starts DSH on the first real turn, so the bootstrap
        // plugin is still warming up then. Give bootstrap more room than the
        // normal five seconds; later sessions reuse the warmed child.
        this.runtime = new AcpRuntime(config, true,
            this.scopeLayout === undefined ? undefined : { timeoutMs: 30_000 })
        this.memoryUserIsolationEnabled = memoryUserIsolationEnabled
        this.memoryActorIdLocked = memoryActorIdLocked
    }

    async start() {
        if (this.scopeLayout) {
            this.layoutStarted = true
            if (this.scopeRoot !== undefined && this.prepareCredentials === undefined) await this.startDsh()
            return
        }
        if (!this.prepareCredentials) await this.runtime.start()
    }

    // A deployment waiting for its first authenticated turn must be able to receive it.
    get ready() {
        if (this.shutdown.signal.aborted) return false
        if (this.scopeLayout) return this.layoutStarted && (!this.dshAttempted || this.runtime.ready)
        return this.prepareCredentials !== undefined || this.runtime.ready
    }

    /**
     * Fix this sandbox to one installation/scope. In scope layout mode the DSH
     * child has not started yet, so this is the one moment its session-store
     * root can be chosen.
     */
    async bindScope(scope: BoundScope): Promise<void> {
        if (this.scopeLayout === undefined) {
            throw new RuntimeError('scope binding requires DSH_DATA_LAYOUT=installs', { code: 'scope_layout_disabled', statusCode: 400 })
        }
        const root = scopeDirectory(this.scopeLayout, scope.scopeId)
        if (this.scopeRoot !== undefined) {
            if (this.scopeRoot !== root) {
                throw new RuntimeError('this sandbox is already bound to another scope', { code: 'scope_mismatch', statusCode: 409 })
            }
            if (this.scopeBinding !== undefined &&
                (this.scopeBinding.scopeId !== scope.scopeId ||
                    this.scopeBinding.scopeKind !== scope.scopeKind ||
                    this.scopeBinding.installationId !== scope.installationId)) {
                throw new RuntimeError('this sandbox is already bound to another installation', { code: 'installation_mismatch', statusCode: 409 })
            }
            return
        }
        await mkdir(root, { recursive: true, mode: 0o700 })
        await mkdir(join(root, 'workspace'), { recursive: true, mode: 0o700 })
        this.scopeRoot = root
        this.scopeBinding = scope
        this.applyScopeRoot()
    }

    /** Scope/installation bound to this sandbox, when scope layout is active. */
    get boundScope(): BoundScope | undefined {
        return this.scopeBinding
    }

    /** Current DSH run-data root. Scope layout calls this after binding. */
    get dataRoot(): string {
        if (this.scopeLayout !== undefined) {
            if (this.scopeRoot === undefined) {
                throw new RuntimeError('the sandbox scope is not bound', { code: 'scope_not_bound', statusCode: 503 })
            }
            return this.scopeRoot
        }
        return this.runtime.config.acpEnv.AGENTRUN_DIR ?? '.'
    }

    private applyScopeRoot(): void {
        if (this.scopeRoot === undefined) return
        this.runtime.config.acpEnv.AGENTRUN_DIR = this.scopeRoot
        this.runtime.config.workspaceCwd = join(this.scopeRoot, 'workspace')
        this.runtime.config.acpEnv.DSH_AGENT_CWD = this.runtime.config.workspaceCwd
    }

    /** Prepare only ACP for an authenticated, configured project. No session or prompt. */
    async warmProjectAssistant(): Promise<void> {
        if (this.projectWarmup) return this.projectWarmup
        if (!this.layoutStarted || this.scopeBinding?.scopeKind !== 'project' || this.shutdown.signal.aborted ||
            this.runtime.ready || this.dshAttempted || this.credentialSetup || Date.now() < this.retryWarmupAfter) return

        this.projectWarmup = this.ensureCredentials(undefined, true)
            .then(() => this.ensureScopeReady(true))
            .catch(() => {
                // A later foreground turn retries immediately with its own request context.
                this.retryWarmupAfter = Date.now() + 30_000
                if (!this.shutdown.signal.aborted) console.warn('[project-assistant-state] ACP warmup failed')
            })
            .finally(() => { this.projectWarmup = undefined })
        return this.projectWarmup
    }

    private async startDsh(warming = false): Promise<void> {
        // Speculative startup must not change health or cause /ping to retry a failed warmup.
        if (!warming) this.dshAttempted = true
        if (!this.runtime.ready) await this.runtime.start()
    }

    private async ensureScopeReady(warming = false): Promise<void> {
        if (this.scopeLayout === undefined) return
        if (this.scopeRoot === undefined) {
            throw new RuntimeError('the sandbox scope is not bound', { code: 'scope_not_bound', statusCode: 503 })
        }
        if (!warming && this.projectWarmup) await this.projectWarmup
        // SFS can be mounted late and hide boot-time directories. Re-assert the
        // bound root before each turn instead of trusting its boot-time state.
        await mkdir(this.scopeRoot, { recursive: true, mode: 0o700 })
        await mkdir(join(this.scopeRoot, 'sessions'), { recursive: true, mode: 0o700 })
        await mkdir(join(this.scopeRoot, 'workspace'), { recursive: true, mode: 0o700 })
        this.applyScopeRoot()
        if (this.prepareCredentials === undefined) await this.startDsh(warming)
    }

    dispose() {
        this.shutdown.abort(new RuntimeError('runtime is shutting down', { code: 'shutting_down', statusCode: 503 }))
        return this.runtime.dispose()
    }

    async runTurn(request: HarnessRequest, signal?: AbortSignal) {
        let input
        try {
            const merged: Record<string, unknown> = { ...request.options, ...request }
            // Only transports assign DSH IDs. Never accept one from payload options.
            if (request.assignedSessionId === undefined) delete merged.assignedSessionId
            else merged.assignedSessionId = request.assignedSessionId
            input = normalizePayload(merged)
        } catch (cause) {
            throw new RuntimeError(cause instanceof Error ? cause.message : 'Invalid turn request',
                { code: 'invalid_request', statusCode: 400, cause })
        }
        await this.ensureCredentials(signal)
        await this.ensureScopeReady()
        const turn = await this.runtime.runTurn(input, signal).catch(error => { throw toRuntimeError(error) })
        return {
            ...turn,
            events: (async function* () {
                for await (const event of turn.events) {
                    if (event.type !== 'error' && event.type !== 'run_finished') yield project(event)
                }
            })(),
        }
    }

    /** Start one Managed Chat execution. The signal is owned by the execution, not the SSE response. */
    async runManagedTurn(request: ManagedChatTurn, signal: AbortSignal, onPrepared?: () => void) {
        const workspace = this.runtime.config.workspaceCwd
        const cwd = request.cwd === undefined ? undefined : await resolveProjectDir(workspace, request.cwd)
        await this.ensureCredentials(signal)
        // Credential and request validation failures stay HTTP errors. Once
        // those pass, the caller may flush the response before the cold DSH
        // start and session bootstrap.
        onPrepared?.()
        await this.ensureScopeReady()
        const key = managedChatSessionKey(request.principal, request.sessionId)
        // userId never changes the DSH conversation. It only selects this turn's
        // memory actor when a trusted gateway has authenticated the caller.
        const memoryActorId = !this.memoryActorIdLocked && this.memoryUserIsolationEnabled &&
            request.authMode === 'trusted_gateway' ? request.userId : undefined
        return this.runtime.runTurn({ sessionId: key, assignedSessionId: request.sessionId, prompt: request.query, cwd },
            signal, { requestId: request.requestId,
                resolveCwd: async directory => directory === cwd ? cwd : resolveProjectDir(workspace, directory),
                committedTextOnly: true,
                interactivePermissions: true, turnControl: true, skills: request.skills, memoryActorId })
            .catch(error => { throw toRuntimeError(error) })
    }

    /**
     * CCE channel-targeted batches bypass the platform root project Router.
     * Start DSH (so the project-assistant plugin can publish its loopback
     * endpoint) and hand the batch straight to the internal channel Router.
     */
    async dispatchChannelBatch(
        request: ChannelDispatchRequest,
        signal?: AbortSignal,
    ): Promise<ChannelDispatchReceipt> {
        await this.ensureCredentials(signal)
        await this.ensureScopeReady()
        return sendChannelBatch({
            baseDir: this.runtime.config.acpEnv.DSH_AGENT_CWD ?? this.runtime.config.workspaceCwd,
            request,
            signal,
        })
    }

    /**
     * Timer batches are delivered straight to an existing work session instead
     * of creating a new channel Router turn.
     */
    async dispatchWorkSessionBatch(
        request: ChannelDispatchRequest,
        signal?: AbortSignal,
    ): Promise<ChannelDispatchReceipt> {
        await this.ensureCredentials(signal)
        await this.ensureScopeReady()
        return sendWorkSessionBatch({
            baseDir: this.runtime.config.acpEnv.DSH_AGENT_CWD ?? this.runtime.config.workspaceCwd,
            request,
            signal,
        })
    }

    /** Whether the plugin's direct channel Router turn still owns the batch context. */
    async isDirectChannelBusy(signal?: AbortSignal): Promise<boolean> {
        return directChannelBusy({
            baseDir: this.runtime.config.acpEnv.DSH_AGENT_CWD ?? this.runtime.config.workspaceCwd,
            signal,
        })
    }

    async runPlayground(body: ManagedAgentPlaygroundRequest, requestId: string, signal: AbortSignal,
        authMode: ProtocolAuthMode = 'bearer_token') {
        const execution = AbortSignal.any([signal, this.shutdown.signal])
        execution.throwIfAborted()
        // Only the deployment's Managed Chat mode can delegate resource authorization to the gateway.
        if (authMode !== 'trusted_gateway' && hasPlaygroundResourceOverrides(body)) {
            throw new RuntimeError('Playground resource overrides require a trusted gateway', {
                code: 'playground_gateway_authorization_required', statusCode: 403,
            })
        }
        return runPlaygroundTurn(body, {
            defaults: async () => {
                const inherited = this.prepareCredentials && await this.preparePlaygroundDefaults?.({
                    model: body.model_config === undefined,
                    mcp: body.tools?.mcp_config === undefined,
                    browser: body.tools?.browser === undefined,
                    // The general interpreter plugin is disabled in Playground.
                    codeInterpreter: false,
                }, execution)
                return { ...this.runtime.config, ...inherited }
            },
            provider: this.playgroundCredentials,
            requestId,
            signal: execution,
        })
    }

    private async ensureCredentials(signal?: AbortSignal, warming = false): Promise<void> {
        if (!this.prepareCredentials) return
        if (!warming && this.projectWarmup) {
            if (signal) await waitForCredentialSetup(this.projectWarmup, signal)
            else await this.projectWarmup
            if (!this.prepareCredentials) return
        }
        this.shutdown.signal.throwIfAborted()
        const cancelled = () => new RuntimeError('round cancelled before prompt', { code: 'cancelled', statusCode: 499 })
        if (signal?.aborted) throw cancelled()

        const workloadAccessToken = requireDeploymentWorkloadAccessToken()
        // Concurrent authenticated turns share the attempt. A failed attempt leaves the next turn free to retry.
        this.credentialSetup ??= this.prepareCredentials(workloadAccessToken, this.shutdown.signal)
            .then(config => {
                this.shutdown.signal.throwIfAborted()
                Object.assign(this.runtime.config, config)
                this.applyScopeRoot()
                this.prepareCredentials = undefined
            })
            .finally(() => { this.credentialSetup = undefined })

        try {
            if (signal) await waitForCredentialSetup(this.credentialSetup, signal)
            else await this.credentialSetup
        } catch (error) {
            if (signal?.aborted) throw cancelled()
            throw error
        }
    }
}
