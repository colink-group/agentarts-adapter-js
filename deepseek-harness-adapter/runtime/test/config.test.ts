import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
    loadConfig,
    LIVE_SCHEDULE_PATCH,
    MCP_STARTUP_PATCH,
    OFFICE_PATCH,
    SESSIONS_PATCH,
    SKIP_UNUSED_OTEL_PATCH,
    SKILLS_PATCH,
    SYSTEM_PROMPT_PATCH,
    TOKEN_PATCH,
} from '../src/config.js'

function patchArgs(args: string[]): string[] {
    return args.flatMap((arg, index) => (arg === '--patch' ? [args[index + 1]] : []))
}

/** Read a `!!js` expression out of a patch file, without its YAML quoting. */
function readExpression(file: URL, pattern: RegExp): string {
    const patch = readFileSync(file, 'utf8')
    const expression = patch.match(pattern)?.[1]
    expect(expression, `${file.pathname} must carry a !!js expression`).toBeDefined()
    return expression as string
}

/** Evaluate a patch expression the way the DSH Loader does for `!!js` config. */
function evaluate(expression: string): unknown {
    const context = {
        dshHomePath: (...parts: string[]) => ['/dsh-home', ...parts].join('/'),
    }
    return new Function('ctx', 'expr', 'with (ctx) { return eval(expr) }')(context, expression)
}

const SESSIONS_FILE = new URL('../plugins/sessions-dir.patch.yml', import.meta.url)
const SKILLS_FILE = new URL('../plugins/skills-dir.patch.yml', import.meta.url)

describe('patch mount', () => {
    it('only drops the unused DSH exporter when opted in and session telemetry is already off', () => {
        const env = { DSH_TELEMETRY_DISABLED: '1', DSH_ACP_SKIP_UNUSED_OTEL: '1' }
        const args = loadConfig(env).acpArgs
        expect(args.slice(-2)).toEqual(['--patch', SKIP_UNUSED_OTEL_PATCH])
        expect(readFileSync(SKIP_UNUSED_OTEL_PATCH, 'utf8')).toContain('id: otel')
        for (const overrides of [
            { DSH_ACP_SKIP_UNUSED_OTEL: '0' },
            { DSH_TELEMETRY_DISABLED: '' },
            { DSH_ACP_CHILD_ENV: '{"DSH_TELEMETRY_DISABLED":""}' },
            { DSH_ACP_ARGS: '--profile custom' },
        ]) {
            expect(loadConfig({ ...env, ...overrides }).acpArgs).not.toContain(SKIP_UNUSED_OTEL_PATCH)
        }
    })

    it('mounts Office alongside the default ACP patches without activating schedules', () => {
        const config = loadConfig({ DSH_ACP_TOKEN_STREAM: '1' })
        expect(patchArgs(config.acpArgs)).toEqual([
            TOKEN_PATCH,
            SYSTEM_PROMPT_PATCH,
            SKILLS_PATCH,
            OFFICE_PATCH,
            SESSIONS_PATCH,
            MCP_STARTUP_PATCH,
        ])
    })

    it('skips only the token patch when token streaming is disabled', () => {
        const config = loadConfig({ DSH_ACP_TOKEN_STREAM: '0' })
        expect(patchArgs(config.acpArgs)).toEqual([
            SYSTEM_PROMPT_PATCH,
            SKILLS_PATCH,
            OFFICE_PATCH,
            SESSIONS_PATCH,
            MCP_STARTUP_PATCH,
        ])
    })

    it('keeps transport and question handling in the existing ACP plugins', () => {
        const office = readFileSync(OFFICE_PATCH, 'utf8')
        expect(office).not.toContain('id: tool-ask-user')
        expect(office).not.toContain('sdk-jsonrpc-server')
    })

    it('mounts live schedules only when requested and keeps the ACP transport', () => {
        const config = loadConfig({ DSH_ACP_LIVE_SCHEDULE: '1' })
        expect(config.acpArgs.slice(0, 2)).toEqual(['--profile', 'acp'])
        expect(patchArgs(config.acpArgs)).toContain(LIVE_SCHEDULE_PATCH)
        expect(readFileSync(LIVE_SCHEDULE_PATCH, 'utf8')).toContain('inject: [acpLiveSessionActivation]')
    })

    it('does not inject patches into explicit DSH_ACP_ARGS', () => {
        const config = loadConfig({
            DSH_ACP_ARGS: '--profile custom --patch /tmp/custom.patch.yml',
            DSH_ACP_LIVE_SCHEDULE: '1',
        })
        expect(config.acpArgs).toEqual(['--profile', 'custom', '--patch', '/tmp/custom.patch.yml'])
    })

    it('makes ACP wait for the MCP startup policy without replacing its config', () => {
        const patch = readFileSync(MCP_STARTUP_PATCH, 'utf8')
        expect(patch).toContain("name: './mcp-startup.mjs'")
        expect(patch).toContain("name: './child-stderr.mjs'")
        expect(patch).toContain('inject: [acpAppStartup, acpMcpStartup, acpChildStderr]')
        expect(patch).not.toContain('provider:')
    })
})

describe('session store mount', () => {
    it('targets the DSH session row under the AGENTRUN_DIR mount', () => {
        const patch = readFileSync(SESSIONS_FILE, 'utf8')
        expect(patch).toContain('id: session-persistence-jsonl')
        expect(patch).toContain('AGENTRUN_DIR')
        expect(patch).toContain("+ '/sessions'")
        // The full-path override was dropped on purpose; AGENTRUN_DIR is the only knob.
        expect(patch).not.toContain('AGENTRUN_SESSIONS_DIR')
    })

    it('evaluates to AGENTRUN_DIR/sessions, falling back to /home/agentarts/sessions', () => {
        const expression = readExpression(SESSIONS_FILE, /root: !!js "(.*)"/)
        const previous = process.env.AGENTRUN_DIR
        try {
            delete process.env.AGENTRUN_DIR
            expect(evaluate(expression)).toBe('/home/agentarts/sessions')

            process.env.AGENTRUN_DIR = '/mnt/data'
            expect(evaluate(expression)).toBe('/mnt/data/sessions')
        } finally {
            if (previous === undefined) delete process.env.AGENTRUN_DIR
            else process.env.AGENTRUN_DIR = previous
        }
    })
})

describe('skills mount', () => {
    it('targets the dsh-base skill row and restates the config a patch replaces', () => {
        const patch = readFileSync(SKILLS_FILE, 'utf8')
        expect(patch).toContain('id: skill-filesystem')
        expect(patch).toContain('customSkillDirs')
        expect(patch).toContain('includeDefaultRoots: true')
        expect(patch).toContain('watch: false')
        expect(patch).toContain('AGENTRUN_DIR')
    })

    it('evaluates to AGENTRUN_DIR/skills, falling back to /home/agentarts/skills', () => {
        const expression = readExpression(SKILLS_FILE, /-\s+!!js (.*)/)
        const previous = process.env.AGENTRUN_DIR
        try {
            delete process.env.AGENTRUN_DIR
            expect(evaluate(expression)).toBe('/home/agentarts/skills')

            process.env.AGENTRUN_DIR = '/opt/agent'
            expect(evaluate(expression)).toBe('/opt/agent/skills')
        } finally {
            if (previous === undefined) delete process.env.AGENTRUN_DIR
            else process.env.AGENTRUN_DIR = previous
        }
    })
})

describe('child environment', () => {
    it('resolves relative primary runtime paths from the Adapter directory', () => {
        const config = loadConfig({
            DSH_PRIMARY_RUNTIME: './primary-runtime',
            DSH_AGENT_CWD: resolve('workspace'),
        })
        expect(config.acpEnv.DSH_PRIMARY_RUNTIME).toBe(resolve('primary-runtime'))
    })

    it('preserves an absolute primary runtime path, an explicit opt-out and an unset value', () => {
        const absolute = resolve('primary-runtime')
        expect(loadConfig({ DSH_PRIMARY_RUNTIME: absolute }).acpEnv.DSH_PRIMARY_RUNTIME).toBe(absolute)
        expect(loadConfig({ DSH_PRIMARY_RUNTIME: '' }).acpEnv.DSH_PRIMARY_RUNTIME).toBe('')
        expect(loadConfig({}).acpEnv).not.toHaveProperty('DSH_PRIMARY_RUNTIME')
    })

    it.each([
        ['./override', resolve('override')],
        ['', ''],
    ])('applies the child primary runtime override "%s" before resolving paths', (value, expected) => {
        const config = loadConfig({
            DSH_PRIMARY_RUNTIME: './primary-runtime',
            DSH_ACP_CHILD_ENV: JSON.stringify({ DSH_PRIMARY_RUNTIME: value }),
        })
        expect(config.acpEnv.DSH_PRIMARY_RUNTIME).toBe(expected)
    })

    it('forwards the mount directory the patches evaluate inside the child', () => {
        const config = loadConfig({
            AGENTRUN_DIR: '/mnt/data',
            AGENTRUN_SESSIONS_DIR: '/mnt/sessions',
            AGENTARTS_PROTOCOL_TOKEN: 'platform-only',
        })
        expect(config.acpEnv).toEqual({ AGENTRUN_DIR: '/mnt/data' })
    })

    it('forwards only the MCP startup policy variables needed by the child', () => {
        const config = loadConfig({
            DSH_ACP_MCP_STARTUP_MODE: 'foreground',
            DSH_ACP_MCP_STARTUP_TIMEOUT_MS: '5000',
        })
        expect(config.acpEnv).toEqual({
            DSH_ACP_MCP_STARTUP_MODE: 'foreground',
            DSH_ACP_MCP_STARTUP_TIMEOUT_MS: '5000',
        })
    })
})

describe('child stderr forwarding', () => {
    it('defaults to capture and accepts forward case-insensitively', () => {
        expect(loadConfig({}).childStderr).toBe('capture')
        expect(loadConfig({ DSH_ACP_CHILD_STDERR: 'capture' }).childStderr).toBe('capture')
        const forwarded = loadConfig({ DSH_ACP_CHILD_STDERR: ' FORWARD ' })
        expect(forwarded.childStderr).toBe('forward')
        expect(forwarded.acpEnv.DSH_ACP_CHILD_STDERR).toBe('forward')
    })

    it('rejects an invalid mode instead of silently hiding child logs', () => {
        expect(() => loadConfig({ DSH_ACP_CHILD_STDERR: 'mcp-only' }))
            .toThrow('DSH_ACP_CHILD_STDERR must be capture or forward')
    })
})
