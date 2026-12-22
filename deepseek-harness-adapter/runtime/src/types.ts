export type JsonObject = Record<string, unknown>

export interface AcpMcpServer extends JsonObject {
    name: string
    type?: 'http'
    command?: string
    args?: string[]
    env?: Array<{ name: string; value: string }>
    url?: string
    headers?: Array<{ name: string; value: string }>
}

export interface PermissionConfig {
    mode: 'allow' | 'reject' | 'cancel' | 'callback'
    callbackUrl: string | null
    headers: Record<string, string>
    timeoutMs: number
    fallback: 'allow' | 'reject' | 'cancel'
}

export interface GatewayAuthConfig {
    apiKey?: string
    apiKeyHeader?: string
    bearerToken?: string
    accessToken?: string
    accessTokenHeader?: string
    userId?: string
    userIdHeader?: string
}

export interface GatewayConfig extends GatewayAuthConfig {
    enabled?: boolean
    mcpUrl?: string
    gatewayId?: string
    targetId?: string
    targetName?: string
    serverName?: string
    serverType?: string
    transport?: 'auto' | 'http' | 'sse'
    headers?: Record<string, string>
    cacheTtlMs?: number
    useAuthorizerKey?: boolean
}

export interface SystemPromptConfig {
    text?: string
    mode?: 'append' | 'replace' | 'replace-all'
}

export interface RuntimeConfig {
    acpCommand: string
    acpArgs: string[]
    /** Session workspace/default cwd. The child process itself uses an isolated cwd. */
    workspaceCwd: string
    acpEnv: Record<string, string>
    requestTimeoutMs: number
    verbose: boolean
    /** Capture-only by default; forward also writes DSH child stderr to the parent. */
    childStderr: 'capture' | 'forward'
    model?: string
    modelProvider?: string
    deployedMcpServers?: AcpMcpServer[]
    reasoningEffort?: string
    systemPrompt?: SystemPromptConfig
    permission: PermissionConfig
    gateway: GatewayConfig
    tokenStream: boolean
    sessionTtlMs: number
    promptTimeoutMs: number
    queueTimeoutMs: number
    maxConcurrency: number
    host: string | null
    port: number
    logLevel: string
}

export interface TurnRequest {
    stream?: boolean
    eventId?: string
    attempt?: number
    /** AgentArts-side session key; the runtime entry is keyed by this. */
    sessionId: string
    prompt: string
    cwd?: string
    /**
     * DSH session id to resume (the persistence key, as returned by
     * `session/list`). When set, the runtime runs `session/resume` instead of
     * `session/new`; the resume response carries no id, so this value is kept
     * as-is. The cwd must match the persisted session, otherwise the turn fails
     * 409, and a missing session fails 404: this is an explicit resume and is
     * never materialized.
     */
    acpSessionId?: string
    /**
     * DSH session id assigned by the transport for a new session. Unlike
     * {@link acpSessionId}, a missing session may be materialized once before
     * `session/resume`; an existing session is resumed as-is. Ignored when
     * {@link acpSessionId} explicitly selects the same id for resume.
     */
    assignedSessionId?: string
    mcpServers?: AcpMcpServer[]
    gateway?: GatewayConfig
    systemPrompt?: string
    systemPromptMode?: 'append' | 'replace' | 'replace-all'
    permission?: Partial<PermissionConfig>
    timeoutMs?: number
}

export interface SessionEntry {
    key: string
    /** DSH session id; used for ACP calls, event routing and prompt-file naming. */
    acpSessionId: string
    /** Remember whether the transport assigned this id, including an absent header. */
    assignedSessionId?: string
    cwd: string
    mcpServers: AcpMcpServer[]
    createdAt: number
    lastUsedAt: number
    quarantined?: boolean
    current?: PromptRunLike
}

export interface PromptRunLike {
    cancel(): void
}

export type TextChannel = 'message' | 'thought' | 'user'

export type RuntimeEvent =
    | {
          type: 'session'
          sessionId: string
          acpSessionId: string
          cwd: string
          reused: boolean
          mcpServers: Array<Record<string, unknown>>
      }
    | { type: 'run_started'; runId: string; requestId: string; sessionId: string; acpSessionId: string }
    | { type: 'invocation_paused' }
    | { type: 'model_usage'; model: string; usage: ModelUsage; latency?: number; firstToken?: number; resultType: 'answer' | 'interrupt' }
    | { type: 'managed_question'; id: string; source: 'confirm_interrupt' | 'ask_user_interrupt'; questions: ManagedQuestion[] }
    | { type: 'text_start'; channel: TextChannel; messageId: string; token: boolean }
    | {
          type: 'text_delta'
          channel: TextChannel
          delta: string
          /** Position in the committed text for consumers that suppress previews. */
          offset?: number
          attemptId?: string
          revision?: number
          messageId: string
          token: boolean
      }
    | { type: 'text_end'; channel: TextChannel; messageId: string }
    | {
          type: 'text_correction'
          channel: TextChannel
          text: string
          messageId: string
          reason: string
      }
    | Record<string, unknown> & { type: 'tool_call' | 'tool_call_update' | 'usage' | 'update' }
    | {
          type: 'permission_request'
          requestId: string
          sessionId: string
          acpSessionId: string
          toolCall: unknown
          options: unknown[]
          expiresAt: number
      }
    | {
          type: 'permission_resolved'
          requestId: string
          decision: string
          optionId: string | null
          source: string
      }
    | { type: 'error'; code: string; message: string; statusCode?: number; data?: unknown }
    | { type: 'event_dropped'; eventType: string; reason: 'event_exceeds_buffer_limit' }
    | { type: 'run_finished'; stopReason: string; output: string; thought: string }

export interface TurnResult {
    ok: boolean
    output: string
    thought: string
    stopReason: string
    sessionId: string
    acpSessionId: string
    cwd: string
    error: { code: string; message: string; statusCode?: number; data?: unknown } | null
}

export interface TurnOptions {
    /** Wait for explicit answers to ACP tool permission requests for this turn. */
    interactivePermissions?: boolean
    turnControl?: boolean
    skills?: readonly string[]
    /** Fully resolved memory actor for this turn; bound to the DSH session by turn-control. */
    memoryActorId?: string
    requestId?: string
    /** Apply the transport's workspace rules to requested and persisted directories. */
    resolveCwd?: (cwd: string) => Promise<string>
    /** Suppress retractable text previews while still emitting committed ACP chunks. */
    committedTextOnly?: boolean
}

export interface TurnHandle {
    events: AsyncIterable<RuntimeEvent>
    result: Promise<TurnResult>
    cancel(): void
    interrupt?(intent: TurnInterruptIntent, signal: AbortSignal): Promise<TurnInterruptResult>
    answerQuestion?(id: string, answers: ManagedQuestionAnswer[], signal: AbortSignal): Promise<boolean>
    /** Accept one advertised ACP option, or null to cancel the permission request. */
    answerPermission(requestId: string, optionId: string | null): boolean
}

export type TurnInterruptIntent = 'cancel' | 'supplement' | 'pause' | 'resume'
export type TurnInterruptResult = { ok: true } | { ok: false; message: string; code?: string }
export interface ManagedQuestion {
    question: string
    header?: string
    multi_select?: boolean
    options?: Array<{ label: string; description?: string }>
}
export interface ManagedQuestionAnswer {
    selected_options: string[]
    custom_input?: string
}
export interface ModelUsage {
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    reasoningTokens?: number
}
