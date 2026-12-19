import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class BootstrapFailure extends Error {
    constructor(code, message) {
        super(message)
        this.name = 'BootstrapFailure'
        this.code = code
    }
}

export function fail(code, message) {
    return new BootstrapFailure(code, message)
}

export function writeAtomic(file, value) {
    const temporary = file + '.' + randomUUID()
    try {
        writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
        renameSync(temporary, file)
    } finally {
        rmSync(temporary, { force: true })
    }
}

function readMarker(file) {
    try {
        return JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
        if (error?.code === 'ENOENT') return undefined
        throw error
    }
}

const hash = value => createHash('sha256').update(value).digest('hex')
const SQLITE_BUSY = 5
export const incomplete = () => fail('incomplete',
    'Session bootstrap did not complete. Ask an operator to verify the pending record and archive ownership before recovery.')

// The native rc.3 startup hooks can write these before agents.create returns.
// Without a recorded revision, never quarantine a conversation or unknown events.
const STARTUP_EVENTS = new Set(['permission/preset', 'sandbox/mode', 'approval/policy'])

function sameArchive(left, right) {
    return left.file === right.file && left.revision === right.revision && left.createdAt === right.createdAt
}

/** State follows the store, independently of the lifetime of the child mailbox. */
export class BootstrapState {
    static forStore(persistence, env = process.env) {
        // DSH's native and optimized JSONL implementations expose the same
        // store through config.root and rootDir respectively.
        const root = persistence.rootDir ?? persistence.config?.root
        const legacy = env.DSH_HOME && join(env.DSH_HOME, 'agentarts-session-bootstrap', 'pending')
        if (typeof root === 'string' && root) {
            return new BootstrapState(join(resolve(root), '.agentarts-session-bootstrap'), root, legacy)
        }
        const base = env.AGENTRUN_DIR || env.DSH_HOME || join(homedir(), '.dsh')
        const namespace = persistence.storageNamespace ?? JSON.stringify([
            persistence.name, env.AGENTARTS_MEMORY_DATA_ENDPOINT, env.AGENTARTS_MEMORY_SPACE_ID,
        ])
        return new BootstrapState(join(base, 'agentarts-session-bootstrap', hash(namespace)), undefined, legacy)
    }

    constructor(directory, root, legacy) {
        this.directory = directory
        this.legacy = legacy
        this.ensureDirectories()
        if (root) this.root = realpathSync(root)
    }

    // A late SFS mount can hide directories created at process start. Recreate
    // the state layout before each operation instead of assuming boot-time
    // visibility.
    ensureDirectories() {
        for (const name of ['locks', 'pending', 'quarantine']) {
            mkdirSync(join(this.directory, name), { recursive: true, mode: 0o700 })
        }
    }

    pendingPath(id) {
        return join(this.directory, 'pending', hash(id) + '.json')
    }

    pending(id) {
        this.ensureDirectories()
        // Old markers were not store-scoped. They cannot authorize a move.
        if (this.legacy && readMarker(join(this.legacy, hash(id) + '.json')) !== undefined) throw incomplete()
        const marker = readMarker(this.pendingPath(id))
        if (marker !== undefined && (marker?.sessionId !== id || !marker.attempt)) throw incomplete()
        return marker
    }

    /** Claim before the first stat, including for check-only requests and retries. */
    async exclusive(id, run) {
        this.ensureDirectories()
        // Use only SQLite's OS-backed writer lock. No session data is stored
        // here. Keep the file in place so all contenders lock the same inode.
        const lock = new DatabaseSync(join(this.directory, 'locks', hash(id) + '.sqlite'), { timeout: 0 })
        try {
            try {
                lock.exec('BEGIN IMMEDIATE')
            } catch (error) {
                if (error.errcode === SQLITE_BUSY) throw fail('conflict', 'session bootstrap is busy')
                throw error
            }
            return await run(randomUUID())
        } finally {
            // Closing rolls back the empty transaction. If the host dies, the
            // OS releases the lock and the next host still checks pending.
            lock.close()
        }
    }

    begin(id, cwd, attempt) {
        this.ensureDirectories()
        if (this.pending(id)) throw incomplete()
        writeAtomic(this.pendingPath(id), { sessionId: id, cwd, attempt })
    }

    // An absent marker is the only completed state. Never expire a pending
    // claim by age, or let a late completion clear another attempt's record.
    finish(id, attempt) {
        this.ensureDirectories()
        if (!attempt || this.pending(id)?.attempt !== attempt) throw incomplete()
        rmSync(this.pendingPath(id))
    }

    /** Save the factory's identity before startup listeners can publish the log. */
    remember(id, attempt, header, snapshot) {
        this.ensureDirectories()
        const pending = this.pending(id)
        if (pending?.attempt !== attempt || header.id !== id || header.cwd !== pending.cwd ||
            !Number.isSafeInteger(header.createdAt) || header.createdAt < 0 ||
            (pending.createdAt !== undefined && pending.createdAt !== header.createdAt)) throw incomplete()
        const record = { ...pending, createdAt: header.createdAt }
        const archive = this.identify(record, snapshot)
        if (archive) record.archive = archive
        if (archive || pending.createdAt === undefined) writeAtomic(this.pendingPath(id), record)
    }

    identify(pending, snapshot) {
        if (!snapshot) return
        const { header, location, revision } = snapshot
        if (!this.root || location?.kind !== 'jsonl' || !location.path || !revision ||
            header.id !== pending.sessionId || header.cwd !== pending.cwd || header.origin === 'subagent' ||
            header.isSeeded || header.parentSession !== undefined ||
            header.createdAt !== (pending.createdAt ?? pending.archive?.createdAt)) return
        const file = realpathSync(location.path)
        // Only the current JSONL log at <root>/<project>/<session>/<log>.
        // Never move a project, other generations, or the writer's session.lock.
        if (dirname(dirname(dirname(file))) !== this.root || file !== resolve(location.path) ||
            !/^session\.v4\.jsonl(?:\.zstd)?$/.test(basename(file))) return
        return { file, revision, createdAt: header.createdAt }
    }

    async recover(persistence, pending, snapshot) {
        this.ensureDirectories()
        const { sessionId: id, attempt } = pending
        if (snapshot !== undefined) {
            const archive = this.identify(pending, snapshot)
            if (!archive || (pending.archive && !sameArchive(archive, pending.archive))) throw incomplete()
            const lease = await persistence.open(id, 'write')
            try {
                if (!pending.archive) {
                    // A crash during first publication left only the factory header.
                    // Another instance may have resumed that same header since then.
                    const { events } = await lease.read()
                    if (events.some(event => !STARTUP_EVENTS.has(event.type))) throw incomplete()
                }
                // Even on the first publication the path and revision must remain
                // unchanged across write-lease acquisition.
                const current = this.identify(pending, await persistence.stat(id))
                if (this.pending(id)?.attempt !== attempt || !current || !sameArchive(archive, current)) throw incomplete()
                renameSync(archive.file, join(this.directory, 'quarantine', hash(id) + '-' + randomUUID()))
            } finally {
                await lease.close()
            }
        }
        this.finish(id, attempt)
    }
}
