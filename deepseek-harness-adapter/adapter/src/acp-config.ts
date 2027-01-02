import { loadConfig, parseAcpChildEnv, RuntimeError, type RuntimeConfig } from '@agentarts/harness-dsh-runtime'
import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { buildChildEnv, loadAdapterConfig } from './config.js'
import {
    needsDeploymentCredentials, resolveCredentials, resolveRegion, SdkCredentialProvider,
    waitForCredentialSetup, type CredentialProvider, type DeploymentCredentialSelection, type ResolvedCredentials,
} from './credential.js'
import { ADAPTER_ENV } from './adapter-env.js'
import type { AdapterConfig } from './types.js'
import { clearToolEnvironment } from './tool-env.js'

type DeploymentCredentials = Pick<RuntimeConfig, 'acpEnv' | 'deployedMcpServers'>

export interface HostedDshConfig extends RuntimeConfig {
    prepareCredentials?: (workloadAccessToken: string, signal: AbortSignal,
        selection?: DeploymentCredentialSelection) => Promise<DeploymentCredentials>
    preparePlaygroundDefaults?: (selection: DeploymentCredentialSelection, signal: AbortSignal) =>
        Promise<DeploymentCredentials | undefined>
    /** Whether a trusted Chat user may override the deployment memory actor. */
    memoryUserIsolationEnabled?: boolean
    /** An explicit AGENTARTS_MEMORY_USER_ID overrides every per-request user id. */
    memoryActorIdLocked?: boolean
}

function memoryActorLock(env: NodeJS.ProcessEnv, childEnvOverrides: Record<string, string> = {},
    parentActorForwarded = false): Pick<HostedDshConfig, 'memoryActorIdLocked'> {
    // DSH_ACP_CHILD_ENV is applied last in the child, so it is also the final
    // explicit environment value for priority purposes (including an empty override).
    const hasOverride = Object.prototype.hasOwnProperty.call(childEnvOverrides, 'AGENTARTS_MEMORY_USER_ID')
    const explicit = (hasOverride
        ? childEnvOverrides.AGENTARTS_MEMORY_USER_ID
        : parentActorForwarded ? env.AGENTARTS_MEMORY_USER_ID : undefined)?.trim() || undefined
    return { memoryActorIdLocked: explicit !== undefined }
}

function hasMemoryConfiguration(config: AdapterConfig | undefined, childEnvOverrides: Record<string, string>): boolean {
    // The generated profile uses memory_config. Custom profiles may instead
    // mount the plugin themselves and supply its coordinates through child env.
    return config?.memory !== undefined || Boolean(childEnvOverrides.AGENTARTS_MEMORY_SPACE_ID?.trim())
}

export function requireDeploymentWorkloadAccessToken(): string {
    const wat = AgentArtsRuntimeContext.getWorkloadAccessToken()
    if (!wat) throw new RuntimeError('A workload access token is required to resolve deployment credentials', {
        code: 'missing_workload_access_token', statusCode: 401,
    })
    return wat
}

/** Prepare the DSH-specific deployment config before assembling the shared protocol adapter. */
export async function loadHostedDshConfig(
    env: NodeJS.ProcessEnv = process.env,
    provider: CredentialProvider = SdkCredentialProvider.fromRegion(resolveRegion(env)),
): Promise<HostedDshConfig> {
    const configFile = env.AGENTRUN_CONFIG_FILE || env.AGENT_METADATA_FILE
    const childEnvOverrides = parseAcpChildEnv(env.DSH_ACP_CHILD_ENV)
    if (!configFile && !env.agent_metadata && !env.AGENT_METADATA) {
        return {
            ...loadConfig(env),
            ...memoryActorLock(env, childEnvOverrides),
            memoryUserIsolationEnabled: hasMemoryConfiguration(undefined, childEnvOverrides),
        }
    }

    const config = loadAdapterConfig({ env })

    // This alias only exists if the generated model profile contains it.
    // A raw child environment override must not opt in a different model.
    delete childEnvOverrides.DSH_QUICK_DRAFT_MODEL
    delete childEnvOverrides.DSH_QUICK_REPORT_MODEL
    delete childEnvOverrides.DSH_QUICK_BRIEF_MODEL
    const runtimeConfig = buildRuntimeConfig(config, env, childEnvOverrides)
    if (!needsDeploymentCredentials(config)) return runtimeConfig
    const timeoutMs = env[ADAPTER_ENV.dshTimeoutMs] ? config.dsh.timeoutMs : 10_000

    const prepareCredentials = async (workloadAccessToken: string, signal: AbortSignal,
        selection?: DeploymentCredentialSelection): Promise<DeploymentCredentials> => {
        const credentials = await resolveDeploymentCredentials(config, provider, workloadAccessToken, signal, timeoutMs, selection)
        const { acpEnv, deployedMcpServers } = buildRuntimeConfig(config, env, childEnvOverrides, credentials)
        return { acpEnv, deployedMcpServers }
    }
    return {
        ...runtimeConfig,
        prepareCredentials,
        async preparePlaygroundDefaults(selection, signal) {
            if (!needsDeploymentCredentials(config, selection)) return
            return prepareCredentials(requireDeploymentWorkloadAccessToken(), signal, selection)
        },
    }
}

function buildRuntimeConfig(config: AdapterConfig, env: NodeJS.ProcessEnv,
    childEnvOverrides: Record<string, string>, credentials?: ResolvedCredentials): HostedDshConfig {
    const childEnv = buildChildEnv(config, env, credentials)
    childEnv.agent_metadata = JSON.stringify({
        skills: config.skills,
        skills_config: config.metadata.skills_config,
        user_bucket: config.metadata.user_bucket,
    })
    if (config.allowedTools !== null) {
        childEnv.AGENTARTS_ALLOWED_TOOLS = JSON.stringify(config.allowedTools)
    }

    const deployedServers = config.mcps.map(mcp => ({
        name: mcp.serverName,
        type: 'http',
        url: mcp.endpoint,
        headers: Object.entries(credentials?.mcpHeaders[mcp.serverName] ?? mcp.headers)
            .map(([name, value]) => ({ name, value })),
    }))
    const model = config.metadata.model_config as { name?: string; base_url?: string } | undefined
    const modelName = typeof model?.name === 'string' ? model.name : undefined
    // The profile embeds the normalized AgentArts endpoint. The legacy provider still reads its own base URL.
    const legacyBaseUrl = env.DEEPSEEK_BASE_URL || model?.base_url
    if (typeof legacyBaseUrl === 'string' && legacyBaseUrl) childEnv.DEEPSEEK_BASE_URL = legacyBaseUrl
    const runtimeParentEnv = { ...env }
    // buildChildEnv removes stale keys from its own overlay. Remove them from
    // the parent read by loadConfig too, or childEnvironment resurrects them.
    clearToolEnvironment(runtimeParentEnv, {
        browser: config.browser !== undefined,
        codeInterpreter: config.codeInterpreter !== undefined,
    })
    return {
        ...loadConfig({
            ...runtimeParentEnv,
            // Runtime credentials are resolved above; do not re-read managed metadata here.
            agent_metadata: '{}',
            DSH_ACP_MODEL: env.DSH_ACP_MODEL || modelName,
            DSH_AGENT_CWD: env.DSH_AGENT_CWD || env.DSH_ACP_CWD || env.AGENTRUN_DSH_CWD,
            DSH_SYSTEM_PROMPT: env.DSH_SYSTEM_PROMPT || config.systemPrompt,
            DSH_ACP_CHILD_ENV: JSON.stringify({ ...childEnv, ...childEnvOverrides }),
            AGENTRUN_ACP_MCP_SERVERS: env.AGENTRUN_ACP_MCP_SERVERS || JSON.stringify(deployedServers),
        }),
        ...memoryActorLock(env, childEnvOverrides, config.memory !== undefined),
        memoryUserIsolationEnabled: hasMemoryConfiguration(config, childEnvOverrides),
    }
}

async function resolveDeploymentCredentials(config: AdapterConfig, provider: CredentialProvider,
    workloadAccessToken: string, shutdown: AbortSignal, timeoutMs: number,
    selection?: DeploymentCredentialSelection): Promise<ResolvedCredentials> {
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([shutdown, deadline])
    try {
        return await waitForCredentialSetup(resolveCredentials(config, provider, workloadAccessToken, signal, selection), signal)
    } catch (cause) {
        if (shutdown.aborted) throw shutdown.reason
        if (deadline.aborted) {
            throw new RuntimeError('Agent Identity credential resolution timed out', {
                code: 'credential_resolution_timeout', statusCode: 504, cause,
            })
        }
        throw new RuntimeError('Agent Identity could not resolve deployment credentials', {
            code: 'credential_resolution_failed', statusCode: 502, cause,
        })
    }
}
