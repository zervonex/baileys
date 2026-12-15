import { AsyncLocalStorage } from 'node:async_hooks'
import { Keyv, detectKeyvStorage } from 'keyv'
import { AUTH_STORE_DEFAULTS } from '../Defaults/index.js'
import { bootstrapCreds, patchAppStateKey, ser, deser } from './auth-utils.js'
import { PROTOCOL_ADAPTERS } from '../WABinary/index.js'
import logger from './logger.js'

const reason = e => e.cause?.message ?? e.message
// Collects Keyv's swallowed errors per call, so concurrent ops never blame each other
const scope = new AsyncLocalStorage()
// One entry per url::collection::namespace, so namespaces never bleed across sessions (critical for MongoDB)
// Postgres shares one pool per URI, but every Mongo adapter owns its own MongoClient
const _urlStores = new Map()
const _instanceStores = new WeakMap()

const createAdapter = async (url, col) => {
    const pkg = URL.canParse(url) && PROTOCOL_ADAPTERS[new URL(url).protocol]
    if (!pkg) throw new Error(`[Auth] Unsupported connection string — supported: ${Object.keys(PROTOCOL_ADAPTERS).join(' ')}`)
    const mod = await import(pkg).catch(e => { throw e.code === 'ERR_MODULE_NOT_FOUND' && e.message.includes(pkg) ? new Error(`[Auth] "${pkg}" required — npm i ${pkg}`) : e })
    const Adapter = mod.default ?? Object.values(mod).find(v => typeof v === 'function')
    if (!Adapter) throw new Error(`[Auth] "${pkg}" has no usable adapter export`)
    // Option that receives the collection/table name; adapters not listed take the URL alone
    const field = { '@keyv/mongo': 'collection', '@keyv/mysql': 'table', '@keyv/sqlite': 'table', '@keyv/postgres': 'table' }[pkg]
    const adapter = new Adapter(field && col ? { url, uri: url, [field]: col } : url)
    // An idle pg pool error would otherwise crash the process; _pool is private, so warn if it is ever missing
    if (pkg === '@keyv/postgres') {
        const pool = adapter._pool
        if (!pool?.on) logger.warn('[Auth] postgres pool not found, idle pool errors are unhandled')
        else if (!pool.listenerCount('error')) pool.on('error', e => logger.warn({ err: e.message }, '[Auth] postgres pool error'))
    }
    return { adapter, release: force => adapter.disconnect?.(force) }
}

// User-owned instances are never mutated or disconnected: each namespace gets its own view. No backend: Keyv's own in-memory store
const createView = async base => {
    if (base == null) return {}
    const adapter = Object.create(base)
    if (base._eventListeners) adapter._eventListeners = new Map()
    if (base._events) Object.assign(adapter, { _events: {}, _eventsCount: 0 })
    const forward = e => adapter.emit?.('error', e)
    base.on?.('error', forward)
    base.setMaxListeners?.(0)
    return { adapter, release: () => base.off?.('error', forward) }
}

// A passed Keyv instance contributes only its `.store`: its own serialization and compression are ignored, and encryption is rejected
const acquire = (backend, col, namespace) => {
    const isUrl = typeof backend === 'string'
    const isKeyv = backend instanceof Keyv
    const base = isKeyv ? backend.store : backend
    if (isKeyv) {
        if (backend.encryption?.encrypt) throw new Error('[Auth] this Keyv instance has encryption configured, but only its store is used, so data would be saved unencrypted')
        if (backend.compression?.compress) logger.warn('[Auth] Keyv compression is ignored: only the instance store is used')
    } else if (backend != null && !isUrl && !detectKeyvStorage(base).compatible) throw new Error('[Auth] backend must be a connection string, Keyv instance, or KeyvStoreAdapter')
    const cache = backend == null ? new Map() : isUrl ? _urlStores : _instanceStores.get(base) ?? _instanceStores.set(base, new Map()).get(base)
    const key = isUrl ? `${backend}::${col ?? ''}::${namespace}` : namespace
    let entry = cache.get(key)
    if (!entry) {
        cache.set(key, entry = { refs: 0, ready: false })
        entry.opened = (isUrl ? createAdapter(backend, col) : createView(base)).then(({ adapter, release }) => {
            if (adapter) adapter.namespace = namespace
            entry.keyv = new Keyv(adapter ? { store: adapter, namespace } : { namespace })
            entry.keyv.on('error', e => scope.getStore()?.push(e) ?? logger.warn({ err: e?.message, namespace }, '[Auth] store error'))
            entry.disconnect = release
            return entry
        })
        entry.opened.catch(() => cache.get(key) === entry && cache.delete(key))
        entry.evict = async force => {
            if (cache.get(key) !== entry) return
            cache.delete(key)
            await entry.opened.then(() => entry.disconnect?.(force), () => { }).catch(() => { })
        }
    }
    // Refs are taken synchronously, so a concurrent release can never evict a store that is still opening
    entry.refs++
    return entry
}

export const clearAdapterCache = async () => { await Promise.all([..._urlStores.values()].map(e => e.evict())) }

// Multi-backend map: { 'creds': pgBackend, 'pre-key': mongoBackend, ... }
const isMultiBackend = backend => !!backend && typeof backend === 'object' && !Array.isArray(backend) && !(backend instanceof Keyv) && !detectKeyvStorage(backend).compatible

const openSession = async (sessionId, backend, { collectionName, timeoutMs }) => {
    if (sessionId == null || sessionId === '') throw new Error('[Auth] sessionId is required')
    const map = isMultiBackend(backend) ? backend : { creds: backend }
    const backends = Object.values(map)
    if (!backends.length) throw new Error('[Auth] backend map must have at least one entry')
    const opened = new Map(), all = []
    let released = false
    const release = async () => {
        if (released) return
        released = true
        await Promise.all(all.map(e => --e.refs <= 0 && e.evict(!e.ready)))
    }
    try {
        for (const b of backends) if (!opened.has(b)) all.push(opened.set(b, acquire(b, collectionName, sessionId)).get(b))
        await Promise.all(all.map(e => e.opened))
    } catch (e) { await release(); throw e }
    // Keyv swallows backend errors and returns undefined/false: surface them as throws
    const runOn = async (entry, label, fn) => {
        const errors = []
        let timer
        const timeout = new Promise((_, reject) => { timer = setTimeout(reject, timeoutMs, new Error('timed out')) })
        try {
            const result = await scope.run(errors, () => Promise.race([fn(entry.keyv), timeout]))
            if (errors.length) throw errors[0]
            entry.ready = true
            return result
        } catch (cause) { throw new Error(`[Auth] store ${label} failed (session ${sessionId})`, { cause }) }
        finally { clearTimeout(timer) }
    }
    // Resolves the store entry that serves a key type
    const of = type => opened.get(Object.hasOwn(map, type) ? map[type] : backends[0])
    const exec = (type, label, fn) => runOn(of(type), label, fn)
    const clear = async () => (await Promise.all(all.map(e => runOn(e, 'clear', k => k.clear())
        .then(() => true, err => (logger.warn({ err: reason(err), sessionId }, '[Auth] clearSession failed'), false))))).every(Boolean)
    const readCreds = async () => {
        let raw = await exec('creds', 'read creds', k => k.get('creds'))
        if (typeof raw === 'string') try { raw = JSON.parse(raw) } catch { throw new Error(`[Auth] stored creds are not valid JSON (session ${sessionId})`) }
        const creds = deser(raw)
        // Identity keys are mandatory; anything else is corruption: throw, never regenerate (that would log the session out)
        if (creds != null && !(creds.noiseKey && creds.signedIdentityKey)) throw new Error(`[Auth] stored creds are corrupt (session ${sessionId})`)
        return creds
    }
    return { exec, of, release, clear, readCreds }
}

export const useKeyvAuthState = async (sessionId, backend, opts = {}) => {
    const config = { ...AUTH_STORE_DEFAULTS, ...opts }
    const { preKeyRetention, cleanupThreshold, cleanupBatch, saveRetryMs, resaveMs } = config
    const session = await openSession(sessionId, backend, config)
    const creds = await session.readCreds().then(bootstrapCreds).catch(async e => { await session.release(); throw e })
    const kn = (type, id) => `${type}-${id}`
    let closed = false, cleaning = false, unsaved = false, ending, resave, queued, chain = Promise.resolve()
    const cleanOldPreKeys = async () => {
        const end = creds.nextPreKeyId - preKeyRetention
        let from = creds.preKeyCleanedBelow ?? 1
        if (closed || cleaning || end - from < cleanupThreshold) return
        cleaning = true
        try {
            for (; from < end && !closed; from += cleanupBatch) {
                const ids = Array.from({ length: Math.min(cleanupBatch, end - from) }, (_, i) => kn('pre-key', from + i))
                await session.exec('pre-key', 'cleanup pre-keys', k => k.deleteMany(ids))
                creds.preKeyCleanedBelow = from + ids.length
            }
        } catch (e) { logger.warn({ err: reason(e), sessionId }, '[Auth] prekey cleanup failed') }
        finally { cleaning = false }
    }
    cleanOldPreKeys()
    const keys = {
        get: async (type, ids) => {
            if (!ids.length) return {}
            const raws = await session.exec(type, `read ${type}`, k => k.getMany(ids.map(id => kn(type, id))))
            return Object.fromEntries(ids.map((id, i) => [id, patchAppStateKey(type, deser(raws[i]))]))
        },
        set: async data => {
            if (closed) return
            // Grouped per backend entry: types sharing a backend are written in one batch
            const batches = new Map()
            for (const type in data) {
                const store = session.of(type)
                const batch = batches.get(store) ?? batches.set(store, { type, sets: [], dels: [] }).get(store)
                for (const [id, v] of Object.entries(data[type])) v != null ? batch.sets.push({ key: kn(type, id), value: ser(v) }) : batch.dels.push(kn(type, id))
            }
            await Promise.all([...batches.values()].flatMap(({ type, sets, dels }) => [
                sets.length && session.exec(type, 'write keys', async k => { const res = await k.setMany(sets); if (Array.isArray(res) && res.includes(false)) throw new Error('write rejected') }),
                dels.length && session.exec(type, 'delete keys', k => k.deleteMany(dels))
            ]))
        }
    }
    const writeCreds = async () => {
        for (let attempt = 0; !closed; attempt++) {
            try {
                await session.exec('creds', 'write creds', async k => { if (!await k.set('creds', ser(creds))) throw new Error('write rejected') })
                return true
            } catch (e) {
                if (attempt >= saveRetryMs.length) return logger.error({ err: reason(e), sessionId }, '[Auth] creds not saved, retrying'), false
                await new Promise(r => setTimeout(r, saveRetryMs[attempt]))
            }
        }
        return false
    }
    // Safe as an event listener: never rejects, resolves false while unsaved
    const saveCreds = () => {
        if (closed) return Promise.resolve(false)
        unsaved = true
        return queued ??= chain = chain.then(async () => {
            queued = null
            const saved = await writeCreds()
            clearTimeout(resave)
            unsaved = !saved || !!queued
            if (saved) cleanOldPreKeys()
            else if (!closed) (resave = setTimeout(saveCreds, resaveMs)).unref()
            return saved
        })
    }
    // One teardown per handle: drain saves, optionally flush once more, run `between`, then drop this handle's refs
    const teardown = (flush, between) => ending ??= (async () => {
        await chain
        if (flush && unsaved && !await writeCreds()) logger.warn({ sessionId }, '[Auth] closed with unsaved creds')
        closed = true
        clearTimeout(resave)
        await chain
        try { return await between?.() } finally { await session.release() }
    })()
    // Disconnects this session only, without deleting it
    const close = async () => { await teardown(true) }
    // Deletes this session only; after close() it reopens just long enough to wipe
    const clearSession = async () => {
        if (!ending) return teardown(false, session.clear)
        await ending
        try {
            const reopened = await openSession(sessionId, backend, config)
            try { return await reopened.clear() } finally { await reopened.release() }
        } catch (e) { return logger.warn({ err: reason(e), sessionId }, '[Auth] clearSession failed'), false }
    }
    return { state: { creds, keys }, saveCreds, clearSession, close }
}

// Throws if the store is unreadable or the stored creds are corrupt, so false always means "no session"
export const hasKeyvAuth = async (sessionId, backend, opts = {}) => {
    const session = await openSession(sessionId, isMultiBackend(backend) ? backend.creds ?? Object.values(backend)[0] : backend, { ...AUTH_STORE_DEFAULTS, ...opts })
    try { return !!await session.readCreds() } finally { await session.release() }
}

export { Keyv }