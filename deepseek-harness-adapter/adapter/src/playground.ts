import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { AcpRuntime, RuntimeError, type RuntimeConfig, type TurnHandle } from '@agentarts/harness-dsh-runtime'
import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service'
import { DataToolsHttpClient } from '@huaweicloud/agentarts-sdk/sdk/service/tools-http'
import { resolveRegion, waitForCredentialSetup, type CredentialProvider } from './credential.js'
import { modelProviderRows } from './patch.js'
import { endpointUrl, modelEndpoint, toolEndpoint } from './playground-resources.js'
import { clearToolEnvironment } from './tool-env.js'

interface InterpreterSession {
    name: string
    endpoint: string
    key?: string
    region: string
    sessionFile: string
    timeout: number
}

async function stopInterpreterSession(session: InterpreterSession): Promise<void> {
    try {
        const file = await lstat(session.sessionFile)
        if (!file.isFile() || file.size > 256) throw new Error('Invalid code interpreter session record')
        const id = await readFile(session.sessionFile, 'utf8')
        if (!/^[a-zA-Z0-9_-]{1,256}$/.test(id)) throw new Error('Invalid code interpreter session ID')
        // Use the specific authorized endpoint even when the Adapter has an SDK-wide default.
        const client = new DataToolsHttpClient(session.region, session.endpoint, session.key ? 'API_KEY' : 'IAM')
        await waitForCredentialSetup(client.stopSession(session.name, id, session.key), AbortSignal.timeout(3000))
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            console.warn('Could not stop the Playground code interpreter session before its service timeout')
        }
    }
}

async function preparePlayground(
    body: ManagedAgentPlaygroundRequest,
    defaults: RuntimeConfig,
    directory: string,
    provider: CredentialProvider,
    signal: AbortSignal,
): Promise<{ config: RuntimeConfig; interpreterSession?: InterpreterSession }> {
    const mcps = body.tools?.mcp_config
    const browser = body.tools?.browser
    const interpreter = body.tools?.code_interpreter
    const names = new Set<string>()
    const ids = new Set<string>()
    for (const mcp of mcps ?? []) {
        if (names.has(mcp.name) || ids.has(mcp.id.toLowerCase())) {
            throw new RuntimeError('Duplicate Playground MCP gateway', { statusCode: 400 })
        }
        if (mcp.auth_type === 'api_key' && !mcp.credential_provider_name) {
            throw new RuntimeError('Playground MCP API key authentication requires a credential provider', { statusCode: 400 })
        }
        names.add(mcp.name)
        ids.add(mcp.id.toLowerCase())
    }
    const skillNames = new Set<string>()
    for (const { obs } of body.skills ?? []) {
        endpointUrl(obs.obs_url, 'skill')
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(obs.name) || obs.name.includes('..') ||
            obs.name.endsWith('.') || skillNames.has(obs.name.toLowerCase())) {
            throw new RuntimeError('Invalid or duplicate Playground skill name', { statusCode: 400 })
        }
        skillNames.add(obs.name.toLowerCase())
    }

    const providerNames = new Set(
        [body.model_config, ...(mcps ?? []), browser, interpreter]
            .flatMap(resource => resource?.credential_provider_name ? [resource.credential_provider_name] : []),
    )
    const credentials = new Map<string, string>()
    if (providerNames.size) {
        const wat = AgentArtsRuntimeContext.getWorkloadAccessToken()
        if (!wat) throw new RuntimeError('A workload access token is required for Playground credentials', { statusCode: 401 })
        const deadline = AbortSignal.timeout(10_000)
        const lookup = AbortSignal.any([signal, deadline])
        try {
            await waitForCredentialSetup(Promise.all([...providerNames].map(async name => {
                const key = await provider.resolveApiKey(name, wat, lookup)
                if (!key.trim() || /[\x00-\x1f\x7f]/u.test(key)) throw new Error('Invalid Agent Identity API key')
                credentials.set(name, key)
            })), lookup)
        } catch {
            signal.throwIfAborted()
            throw new RuntimeError('Could not resolve Playground credentials', { statusCode: deadline.aborted ? 504 : 502 })
        }
    }
    const keyFor = (resource: { credential_provider_name?: string }) =>
        resource.credential_provider_name ? credentials.get(resource.credential_provider_name) : undefined
    // Playground owns a short-lived interpreter through its dedicated plugin below.
    // Never mount the general deployment plugin beside it under the same tool name.
    const acpEnv: Record<string, string> = { ...defaults.acpEnv }
    clearToolEnvironment(acpEnv, { browser: browser !== undefined, codeInterpreter: true })
    // The short-lived Playground interpreter uses a separate config below.
    delete acpEnv.AGENTARTS_PLAYGROUND_INTERPRETER
    Object.assign(acpEnv, { AGENTRUN_DIR: directory, DSH_ACP_CHILD_STDERR: 'capture',
        DSH_AGENTARTS_CODE_INTERPRETER_ENABLED: 'false' })
    const rows: Record<string, unknown>[] = []
    acpEnv.AGENTARTS_PLAYGROUND_ALLOWED_TOOLS = JSON.stringify(body.allowed_tools ?? ['*'])
    if (body.skills !== undefined) {
        const skillRoot = join(directory, 'skills')
        if (body.skills.length) {
            const modulePath = new URL('../../plugins/dsh-agentarts-skill/src/playground.js', import.meta.url)
            const { preparePlaygroundSkills, PlaygroundSkillError } = await import(modulePath.href)
            try {
                await preparePlaygroundSkills(body.skills.map(({ obs }) => obs), skillRoot, { signal })
            } catch (error) {
                signal.throwIfAborted()
                throw new RuntimeError('Could not prepare a Playground skill', {
                    code: error instanceof PlaygroundSkillError ? (error as { code: string }).code : 'playground_skill_prepare_failed',
                    statusCode: 502,
                })
            }
        }
        rows.push({ id: 'dsh-agentarts-skill', disabled: true },
            { id: 'skill-filesystem', config: { includeDefaultRoots: true, customSkillDirs: [skillRoot], watch: false } })
    }
    const modelConfig = body.model_config
    const model = modelConfig && {
        provider: 'agentarts-model', name: modelConfig.name, protocol: 'openai-completions',
        baseUrl: modelEndpoint(modelConfig.base_url, modelConfig.use_model_proxy, modelConfig.credential_provider_name !== undefined),
    } as const
    if (model && modelConfig) {
        delete acpEnv.DEEPSEEK_API_KEY
        delete acpEnv.DEEPSEEK_BASE_URL
        acpEnv.MODEL_API_KEY = keyFor(modelConfig) ?? 'no-api-key'
        rows.push(...modelProviderRows(model),
            { id: 'agent-default-model', config: { provider: model.provider, model: model.name } },
            { id: 'acp', config: { provider: model.provider, model: model.name } })
    }
    if (browser) {
        const endpoint = toolEndpoint(browser.endpoint, 'browser')
        acpEnv.DSH_AGENTARTS_BROWSER_ENABLED = 'true'
        acpEnv.DSH_AGENTARTS_BROWSER_PLAYGROUND = 'true'
        acpEnv.DSH_AGENTARTS_BROWSER_NAME = browser.name
        acpEnv.DSH_AGENTARTS_BROWSER_DATA_ENDPOINT = endpoint
        acpEnv.AGENTARTS_BROWSER_DATA_ENDPOINT = endpoint
        const key = keyFor(browser)
        acpEnv.DSH_AGENTARTS_BROWSER_AUTH_TYPE = key ? 'API_KEY' : 'IAM'
        acpEnv.DSH_AGENTARTS_BROWSER_API_KEY = key ?? ''
    }
    const interpreterSession = interpreter && {
        name: interpreter.name, endpoint: toolEndpoint(interpreter.endpoint, 'code_interpreter'),
        key: keyFor(interpreter), region: resolveRegion(), sessionFile: join(directory, 'interpreter-session'),
        timeout: Math.min(86_400, Math.max(120, Math.ceil(defaults.promptTimeoutMs / 1000) + 300)),
    }
    if (interpreterSession) {
        acpEnv.AGENTARTS_PLAYGROUND_INTERPRETER = JSON.stringify(interpreterSession)
        rows.push({ insert: [{ id: 'agentarts-code-interpreter',
            name: new URL('../../runtime/plugins/playground-code-interpreter.mjs', import.meta.url).href }] })
    }
    if (mcps !== undefined) {
        for (const key of Object.keys(acpEnv)) {
            if (/^(MCP_[A-Z0-9_]+_URL|AGENTRUN_DSH_MCP_[A-Z0-9_]+_HEADERS)$/i.test(key)) delete acpEnv[key]
        }
    }
    const acpArgs = [...defaults.acpArgs]
    if (rows.length) {
        const patch = join(directory, 'playground.patch.yml')
        await writeFile(patch, stringify(rows), { mode: 0o600 })
        acpArgs.push('--patch', patch)
    }
    const config: RuntimeConfig = {
        ...defaults, acpArgs, acpEnv, childStderr: 'capture', verbose: false,
        ...(model ? { model: model.name, modelProvider: model.provider } : {}),
        ...(mcps === undefined ? {} : {
            gateway: { ...defaults.gateway, enabled: false },
            deployedMcpServers: mcps.map(mcp => {
                const key = keyFor(mcp)
                return { name: mcp.name, type: 'http', url: endpointUrl(mcp.endpoint, 'mcp').href,
                    headers: key ? [{ name: 'Authorization', value: `Bearer ${key}` }] : [] }
            }),
        }),
    }
    return { config, interpreterSession }
}

interface PlaygroundTurnOptions {
    defaults: () => Promise<RuntimeConfig>
    provider: CredentialProvider
    requestId: string
    signal: AbortSignal
}

/** A debug turn owns its child and files until it completes, including while it awaits an answer. */
export async function runPlaygroundTurn(
    body: ManagedAgentPlaygroundRequest,
    { defaults, provider, requestId, signal }: PlaygroundTurnOptions,
): Promise<TurnHandle> {
    signal.throwIfAborted()
    const inherited = await defaults()
    signal.throwIfAborted()
    const directory = await mkdtemp(join(tmpdir(), 'agentarts-playground-'))
    let runtime: AcpRuntime | undefined
    let interpreter: InterpreterSession | undefined
    const cleanup = async () => {
        try { await runtime?.dispose() }
        finally {
            if (interpreter) await stopInterpreterSession(interpreter)
            await rm(directory, { recursive: true, force: true, maxRetries: 3 })
        }
    }
    try {
        const { config, interpreterSession } = await preparePlayground(body, inherited, directory, provider, signal)
        interpreter = interpreterSession
        signal.throwIfAborted()
        runtime = new AcpRuntime(config, true)
        const turn = await runtime.runTurn({
            sessionId: requestId, prompt: body.query, systemPrompt: body.system_prompt,
        }, signal, { requestId, interactivePermissions: true, turnControl: true, committedTextOnly: true })
        return { ...turn, result: turn.result.finally(cleanup) }
    } catch (error) {
        await cleanup()
        throw error
    }
}
