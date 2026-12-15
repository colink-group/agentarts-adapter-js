import { protocolFingerprint, type ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'

const SCOPE = 'managed-chat-sessions'

export function managedChatSessionKey(principal: ExecutionPrincipal, sessionId: string) {
    return protocolFingerprint([SCOPE, principal.tenantId, principal.subject, sessionId])
}
