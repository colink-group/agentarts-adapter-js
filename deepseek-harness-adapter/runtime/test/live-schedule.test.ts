import { expect, it, vi } from 'vitest'
import { apply } from '../plugins/live-schedule.mjs'

it('registers the live session resolver before allowing Schedule to start', async () => {
    const root = { session: { header: { origin: 'user' } } }
    const child = { session: { header: { origin: 'subagent' } } }
    const agents = new Map([['root', root], ['child', child]])
    const on = vi.fn()
    const provide = vi.fn()
    apply({ agents, on, provide })
    expect(on).toHaveBeenCalledWith('schedule/resolve-agent', expect.any(Function))
    expect(provide).toHaveBeenCalledWith('acpLiveSessionActivation', { ready: true })
    expect(on).toHaveBeenCalledBefore(provide)

    const resolveAgent = on.mock.calls[0][1]
    const next = vi.fn(async () => 'fallback')
    expect(await resolveAgent('root', next)).toBe(root)
    expect(next).not.toHaveBeenCalled()
    agents.delete('root')
    expect(await resolveAgent('root', next)).toBe('fallback')
    expect(await resolveAgent('child', next)).toBe('fallback')
    expect(next).toHaveBeenCalledTimes(2)
})
