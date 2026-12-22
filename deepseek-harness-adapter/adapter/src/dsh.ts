import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import type { ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service'
import { AcpRuntime, normalizePayload, project, RuntimeError, toRuntimeError } from '@agentarts/harness-dsh-runtime'
import { requireDeploymentWorkloadAccessToken, type HostedDshConfig } from './acp-config.js'
import { SdkCredentialProvider, waitForCredentialSetup, type CredentialProvider } from './credential.js'
import { managedChatSessionKey } from './managed-chat-sessions.js'
import { runPlaygroundTurn } from './playground.js'
import { hasPlaygroundResourceOverrides } from './playground-resources.js'
import type { ProtocolAuthMode } from './protocol-options.js'
import type { HarnessRequest, HarnessRunner } from './runner.js'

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
    private prepareCredentials: HostedDshConfig['prepareCredentials']
    private readonly preparePlaygroundDefaults: HostedDshConfig['preparePlaygroundDefaults']
    private credentialSetup?: Promise<void>
    private readonly memoryUserIsolationEnabled: boolean
    private readonly memoryActorIdLocked: boolean
    private readonly shutdown = new AbortController()

    constructor({ prepareCredentials, preparePlaygroundDefaults, memoryUserIsolationEnabled = false,
        memoryActorIdLocked = false, ...config }: HostedDshConfig,
        private readonly playgroundCredentials: CredentialProvider = SdkCredentialProvider.fromRegion()) {
        this.prepareCredentials = prepareCredentials
        this.preparePlaygroundDefaults = preparePlaygroundDefaults
        this.memoryUserIsolationEnabled = memoryUserIsolationEnabled
        this.memoryActorIdLocked = memoryActorIdLocked
        this.runtime = new AcpRuntime(config, true)
    }

    async start() {
        if (!this.prepareCredentials) await this.runtime.start()
    }

    // A deployment waiting for its first authenticated turn must be able to receive it.
    get ready() { return !this.shutdown.signal.aborted && (this.prepareCredentials !== undefined || this.runtime.ready) }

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
    async runManagedTurn(request: ManagedChatTurn, signal: AbortSignal) {
        const workspace = this.runtime.config.workspaceCwd
        const cwd = request.cwd === undefined ? undefined : await resolveProjectDir(workspace, request.cwd)
        await this.ensureCredentials(signal)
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

    private async ensureCredentials(signal?: AbortSignal): Promise<void> {
        if (!this.prepareCredentials) return
        this.shutdown.signal.throwIfAborted()
        const cancelled = () => new RuntimeError('round cancelled before prompt', { code: 'cancelled', statusCode: 499 })
        if (signal?.aborted) throw cancelled()

        const workloadAccessToken = requireDeploymentWorkloadAccessToken()
        // Concurrent authenticated turns share the attempt. A failed attempt leaves the next turn free to retry.
        this.credentialSetup ??= this.prepareCredentials(workloadAccessToken, this.shutdown.signal)
            .then(config => {
                this.shutdown.signal.throwIfAborted()
                Object.assign(this.runtime.config, config)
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
