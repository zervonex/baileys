import { AsyncLocalStorage } from 'node:async_hooks'
import { Keyv, detectKeyvStorage } from 'keyv'
import { DEFAULT_COLLECTION_NAME } from '../Defaults/index.js'
import { bootstrapCreds, patchAppStateKey, ser, deser } from './auth-utils.js'
import { PROTOCOL_ADAPTERS } from '../WABinary/index.js'
import logger from './logger.js'

// Adapters often report failures as 'error' events instead of throwing, this ties each one to its call
const calls = new AsyncLocalStorage(), connections = new Map()
const COLLECTION_KEY = { '@keyv/mongo': 'collection', '@keyv/postgres': 'table', '@keyv/mysql': 'table', '@keyv/sqlite': 'table' }
const isStore = v => detectKeyvStorage(v).compatible
const isMultiBackend = b => !!b && typeof b === 'object' && !Array.isArray(b) && !(b instanceof Keyv) && !isStore(b)

// ── Connections ───────────────────────────────────────────────────────────────
const connect = async (url, col) => {
    const key = `${url}::${col}`
    let link = connections.get(key)
    if (!link) {
        connections.set(key, link = { users: 0, worked: false })
        link.adapter = (async () => {
            const pkg = URL.canParse(url) && PROTOCOL_ADAPTERS[new URL(url).protocol]
            if (!pkg) throw new Error(`[Auth] Unsupported connection string, supported: ${Object.keys(PROTOCOL_ADAPTERS).join(' ')}`)
            const mod = await import(pkg).catch(e => { throw e.code === 'ERR_MODULE_NOT_FOUND' ? new Error(`[Auth] "${pkg}" required, npm i ${pkg}`, { cause: e }) : e })
            const Adapter = mod.default ?? Object.values(mod).find(v => typeof v === 'function'), field = COLLECTION_KEY[pkg]
            const adapter = new Adapter(col && field ? { url, uri: url, [field]: col } : url)
            // An unhandled idle pg pool error would crash the process
            if (pkg === '@keyv/postgres') adapter._pool?.on?.('error', e => logger.warn({ err: e.message }, '[Auth] postgres pool error'))
            return adapter
        })()
        link.adapter.catch(() => connections.delete(key))
    }
    link.users++
    const adapter = await link.adapter
    const close = async () => {
        if (--link.users || connections.get(key) !== link) return
        connections.delete(key)
        // Forced if nothing ever worked, so an unreachable server can't hang the shutdown
        await adapter.disconnect?.(!link.worked)?.catch(() => { })
    }
    return { adapter, link, close }
}

// ── Session ───────────────────────────────────────────────────────────────────
const openStore = async (backend, namespace, col) => {
    if (backend instanceof Keyv && backend.encryption?.encrypt) throw new Error('[Auth] Keyv encryption is not applied here, pass an unencrypted store')
    const connection = typeof backend === 'string' ? await connect(backend, col) : null
    const base = connection?.adapter ?? (backend instanceof Keyv ? backend.store : backend)
    if (base != null && !isStore(base)) throw new Error('[Auth] backend must be a connection string, Keyv instance, or KeyvStoreAdapter')
    let store = base, forward
    // Each session gets its own copy of the adapter, so namespaces never bleed (critical for MongoDB). A Map can't be copied
    if (base != null && detectKeyvStorage(base).store !== 'mapLike') {
        store = Object.create(base)
        if (base._eventListeners) store._eventListeners = new Map()
        if (base._events) Object.assign(store, { _events: {}, _eventsCount: 0 })
        base.setMaxListeners?.(0)
        base.on?.('error', forward = e => store.emit?.('error', e))
    }
    const keyv = new Keyv(store == null ? { namespace } : { store, namespace })
    keyv.on('error', e => calls.getStore()?.push(e) ?? logger.warn({ err: e?.message, namespace }, '[Auth] store error'))
    const close = async () => {
        if (forward) base.off?.('error', forward)
        await connection?.close()
    }
    return { keyv, connection, close }
}

const openSession = async (sessionId, backend, { collectionName = DEFAULT_COLLECTION_NAME } = {}) => {
    if (sessionId == null || sessionId === '' || /::|:$/.test(sessionId)) throw new Error(`[Auth] invalid sessionId "${sessionId}"`)
    const map = isMultiBackend(backend) ? backend : { creds: backend }, all = Object.values(map), stores = new Map()
    const release = () => Promise.all([...stores.values()].map(s => s.close()))
    try { for (const b of new Set(all)) stores.set(b, await openStore(b, sessionId, collectionName)) }
    catch (e) { await release(); throw e }
    const storeFor = type => stores.get(Object.hasOwn(map, type) ? map[type] : all[0])

    // Throws on a reported error or a 10s timeout, never fails silently
    const exec = async (store, label, task) => {
        const errors = []
        let timer
        try {
            const result = await calls.run(errors, () => Promise.race([task(store.keyv), new Promise((_, reject) => timer = setTimeout(reject, 10_000, new Error('timed out')))]))
            if (errors.length) throw errors[0]
            if (store.connection) store.connection.link.worked = true
            return result
        }
        catch (cause) { throw new Error(`[Auth] ${label} failed (session ${sessionId}): ${cause.message}`, { cause }) }
        finally { clearTimeout(timer) }
    }

    const readCreds = async () => {
        let raw = await exec(storeFor('creds'), 'read creds', k => k.get('creds'))
        if (typeof raw === 'string') try { raw = JSON.parse(raw) } catch { throw new Error(`[Auth] stored creds are not valid JSON (session ${sessionId})`) }
        const creds = deser(raw)
        // Never regenerate corrupt creds: that would log the session out
        if (creds != null && !(creds.noiseKey && creds.signedIdentityKey)) throw new Error(`[Auth] stored creds are corrupt (session ${sessionId})`)
        return creds
    }

    const clear = async () => {
        const failed = (await Promise.allSettled([...stores.values()].map(s => exec(s, 'clear', k => k.clear())))).find(r => r.status === 'rejected')
        if (failed) logger.warn({ err: failed.reason.message, sessionId }, '[Auth] clearSession failed')
        return !failed
    }

    return { storeFor, exec, readCreds, clear, release }
}

// ── Auth state ────────────────────────────────────────────────────────────────
export const useKeyvAuthState = async (sessionId, backend, opts) => {
    const session = await openSession(sessionId, backend, opts), { storeFor, exec } = session
    const creds = await session.readCreds().then(bootstrapCreds).catch(async e => { await session.release(); throw e })
    let closed = false, unsaved = false, ending, pending, writing = Promise.resolve(), chain = Promise.resolve()

    // Shutdown waits for tracked writes, so a late one can't bring back a cleared session
    const track = job => (writing = Promise.allSettled([writing, job]).then(() => { }), job)

    const writeCreds = () => exec(storeFor('creds'), 'save creds', async k => { if (!await k.set('creds', ser(creds))) throw new Error('write rejected') })
        .then(() => !(unsaved = false), e => {
            logger.error({ err: e.message, sessionId }, '[Auth] creds not saved')
            return !(unsaved = true)
        })

    const keys = {
        get: async (type, ids) => {
            if (!ids.length) return {}
            const raws = await exec(storeFor(type), `read ${type}`, k => k.getMany(ids.map(id => `${type}-${id}`)))
            return Object.fromEntries(ids.map((id, i) => [id, patchAppStateKey(type, deser(raws[i]))]))
        },
        set: async data => {
            if (closed) return
            const batches = new Map()
            for (const [type, values] of Object.entries(data)) {
                const store = storeFor(type), batch = batches.get(store) ?? batches.set(store, { sets: [], dels: [] }).get(store)
                for (const [id, v] of Object.entries(values)) v != null ? batch.sets.push({ key: `${type}-${id}`, value: ser(v) }) : batch.dels.push(`${type}-${id}`)
            }
            await Promise.all([...batches].flatMap(([store, { sets, dels }]) => [
                sets.length && track(exec(store, 'write keys', async k => { if ((await k.setMany(sets))?.includes?.(false)) throw new Error('write rejected') })),
                dels.length && track(exec(store, 'delete keys', k => k.deleteMany(dels)))
            ]))
        }
    }

    const shutdown = wipe => ending ??= (async () => {
        closed = true
        await writing
        if (!wipe && unsaved) await writeCreds()
        try { return wipe && await session.clear() }
        finally { await session.release() }
    })()

    return {
        state: { creds, keys },
        // One creds write at a time, and calls still waiting share it
        saveCreds: () => closed ? Promise.resolve(false) : pending ??= track(chain = chain.then(() => {
            pending = null
            return writeCreds()
        })),
        close: async () => { await shutdown(false) },
        clearSession: async () => {
            if (!ending) return shutdown(true)
            await ending
            return clearKeyvAuth(sessionId, backend, opts)
        }
    }
}

// ── Session checks ────────────────────────────────────────────────────────────
const withSession = async (sessionId, backend, opts, task) => {
    const session = await openSession(sessionId, backend, opts)
    try { return await task(session) }
    finally { await session.release() }
}

// Throws on an unreadable or corrupt store, so false always means "no session"
export const hasKeyvAuth = (sessionId, backend, opts) =>
    withSession(sessionId, isMultiBackend(backend) ? backend.creds ?? Object.values(backend)[0] : backend, opts, async s => !!await s.readCreds())

// For sessions that aren't running, including ones whose creds can't be loaded
export const clearKeyvAuth = (sessionId, backend, opts) =>
    withSession(sessionId, backend, opts, s => s.clear()).catch(e => {
        logger.warn({ err: e.message, sessionId }, '[Auth] clearSession failed')
        return false
    })

export { Keyv }