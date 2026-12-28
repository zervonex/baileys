import NodeCache from '@cacheable/node-cache'
import { AsyncLocalStorage } from 'async_hooks'
import { randomBytes } from 'crypto'
import { v4 } from 'uuid'
import { DEFAULT_CACHE_TTLS } from '../Defaults/index.js'
import { Curve, signedKeyPair } from './crypto.js'
import { delay, generateRegistrationId, BufferJSON } from './generics.js'
import { makeKeyedMutex } from './make-mutex.js'
import { PreKeyManager } from './pre-key-manager.js'
import { proto } from '../../WAProto/index.js'

const LEGACY_NAMESPACE = '__legacy__'
const TYPE_NAMESPACE = '__type__'
const lockKeyForRef = (namespace, id) => `${namespace}\0${id}`
const lockKeyForRecord = ({ type, id }) => lockKeyForRef(type, id)

// ─── Cacheable key store ──────────────────────────────────────────────────────

export function makeCacheableSignalKeyStore(store, logger, _cache) {
    const cache = _cache || new NodeCache({ stdTTL: DEFAULT_CACHE_TTLS.SIGNAL_STORE, useClones: false, deleteOnExpire: true })
    const locks = makeKeyedMutex()
    const uid = (type, id) => `${type}.${id}`
    return {
        async get(type, ids) {
            const data = {}
            const missing = []
            await Promise.all(ids.map(id => locks.mutex(uid(type, id), async () => {
                const item = await cache.get(uid(type, id))
                if (item !== undefined && item !== null) data[id] = item
                else missing.push(id)
            })))
            if (!missing.length) return data
            logger?.trace({ items: missing.length }, 'loading from store')
            const fetched = await store.get(type, missing)
            await Promise.all(missing.map(id => locks.mutex(uid(type, id), async () => {
                const current = await cache.get(uid(type, id))
                if (current !== undefined) { if (current !== null) data[id] = current; return }
                const item = fetched[id]
                if (item === null || item === undefined) return
                data[id] = item
                await cache.set(uid(type, id), item)
            })))
            return data
        },
        async set(data) {
            const refs = Object.entries(data).flatMap(([type, bucket]) => Object.keys(bucket ?? {}).map(id => uid(type, id)))
            await locks.mutexAll(refs, async () => {
                await store.set(data)
                let keys = 0
                for (const type in data) {
                    for (const id in data[type]) {
                        const value = data[type][id]
                        if (value === null || value === undefined) await cache.del(uid(type, id))
                        else await cache.set(uid(type, id), value)
                        keys++
                    }
                }
                logger?.trace({ keys }, 'updated cache after durable write')
            })
        },
        async clear() { await cache.flushAll(); await store.clear?.() },
        ...(store.list ? { list: type => store.list(type) } : {}),
        ...(store.listIds ? { listIds: type => store.listIds(type) } : {})
    }
}

// ─── Transaction capability ───────────────────────────────────────────────────

const sharedTxStorage = new AsyncLocalStorage()

export const addTransactionCapability = (state, logger, { maxCommitRetries, delayBetweenTriesMs }) => {
    const txId = Symbol('tx')
    const txStorage = {
        getStore: () => sharedTxStorage.getStore()?.get(txId),
        run: (ctx, work) => sharedTxStorage.run(new Map(sharedTxStorage.getStore()).set(txId, ctx), work)
    }
    const locks = makeKeyedMutex()
    const preKeyManager = new PreKeyManager(state, logger)
    const isInTransaction = () => !!txStorage.getStore()
    const EXPECTED_ERRORS = ['InvalidPreKeyId', 'SessionNotFound', 'InvalidMessage', 'no sender key state', 'memory access out of bounds', 'old counter', 'DuplicatedMessage', 'BadMac', 'Connection Closed']
    const isExpectedError = msg => EXPECTED_ERRORS.some(e => msg.includes(e))
    const errMsg = error => error?.message || (typeof error === 'string' ? error : '') || ''
    const newCtx = heldLocks => ({ cache: {}, mutations: {}, dbQueries: 0, heldLocks, sealed: false })

    async function commitWithRetry(mutations) {
        if (Object.keys(mutations).length === 0) { logger.trace('no mutations in transaction'); return }
        logger.trace('committing transaction')
        for (let attempt = 0; attempt < maxCommitRetries; attempt++) {
            try {
                await state.set(mutations)
                logger.trace({ mutationCount: Object.keys(mutations).length }, 'committed transaction')
                return
            } catch (error) {
                const msg = errMsg(error)
                if (isExpectedError(msg)) { logger?.debug?.({ error: msg }, 'transaction skipped — expected decrypt error'); return }
                if (attempt < maxCommitRetries - 1) { await delay(delayBetweenTriesMs); continue }
                logger?.error?.({ error: msg || error }, 'transaction failed after retries')
                throw error
            }
        }
    }

    const runTx = async (ctx, work, label) => {
        try {
            const result = await txStorage.run(ctx, work)
            ctx.sealed = true
            await commitWithRetry(ctx.mutations)
            logger.trace({ dbQueries: ctx.dbQueries }, `${label} completed`)
            return result
        } catch (error) {
            ctx.sealed = true
            const msg = errMsg(error)
                ; (isExpectedError(msg) ? logger?.debug?.bind(logger) : logger?.error?.bind(logger))?.({ error: msg || error }, `${label} failed, rolling back`)
            throw error
        }
    }

    return {
        get: async (type, ids) => {
            const ctx = txStorage.getStore()
            if (!ctx) return state.get(type, ids)
            const cached = ctx.cache[type] || {}
            const missing = ids.filter(id => !(id in cached))
            if (missing.length) {
                ctx.dbQueries++
                logger.trace({ type, count: missing.length }, 'fetching missing keys in transaction')
                const fetched = await locks.mutex(lockKeyForRef(TYPE_NAMESPACE, type), () => state.get(type, missing))
                ctx.cache[type] = ctx.cache[type] || {}
                Object.assign(ctx.cache[type], fetched)
            }
            const result = {}
            for (const id of ids) { const value = ctx.cache[type]?.[id]; if (value !== undefined && value !== null) result[id] = value }
            return result
        },
        set: async (data) => {
            const ctx = txStorage.getStore()
            if (!ctx) {
                const types = Object.keys(data)
                const refs = types.flatMap(type => Object.keys(data[type] ?? {}).map(id => lockKeyForRef(type, id)))
                await locks.mutexAll(refs, async () => {
                    if ('pre-key' in data) await preKeyManager.validateDeletions(data, 'pre-key')
                    if (types.some(t => data[t] && Object.keys(data[t]).length > 0)) await state.set(data)
                })
                return
            }
            if (ctx.sealed) { logger.warn({ types: Object.keys(data) }, 'transaction context is sealed; ignoring detached write'); return }
            logger.trace({ types: Object.keys(data) }, 'caching in transaction')
            for (const key in data) {
                ctx.cache[key] = ctx.cache[key] || {}
                ctx.mutations[key] = ctx.mutations[key] || {}
                if (key === 'pre-key') await preKeyManager.processOperations(data, key, ctx.cache, ctx.mutations, true)
                else { Object.assign(ctx.cache[key], data[key]); Object.assign(ctx.mutations[key], data[key]) }
            }
        },
        isInTransaction,
        transaction: async (work, key) => {
            const lockKey = lockKeyForRef(LEGACY_NAMESPACE, key)
            const existing = txStorage.getStore()
            if (existing?.heldLocks.has(lockKey)) { logger.trace({ key }, 'reusing held legacy lock'); return work() }
            return locks.mutex(lockKey, async () => {
                if (existing) {
                    existing.heldLocks.add(lockKey)
                    try { return await work() } finally { existing.heldLocks.delete(lockKey) }
                }
                logger.trace('entering transaction')
                return runTx(newCtx(new Set([lockKey])), work, 'transaction')
            })
        },
        transactWith: async (scope, work) => {
            const existing = txStorage.getStore()
            const needed = scope.records.map(lockKeyForRecord).filter(k => !existing?.heldLocks.has(k))
            return locks.mutexAll(needed, async () => {
                if (existing) {
                    for (const k of needed) existing.heldLocks.add(k)
                    try { return await work() } finally { for (const k of needed) existing.heldLocks.delete(k) }
                }
                logger.trace({ records: scope.records.length }, 'entering transactWith')
                return runTx(newCtx(new Set(needed)), work, 'transactWith')
            })
        },
        ...(state.list ? { list: type => state.list(type) } : {}),
        ...(state.listIds ? { listIds: type => state.listIds(type) } : {})
    }
}

// ─── Creds ────────────────────────────────────────────────────────────────────

export const initAuthCreds = () => {
    const identityKey = Curve.generateKeyPair()
    return {
        noiseKey: Curve.generateKeyPair(),
        pairingEphemeralKeyPair: Curve.generateKeyPair(),
        signedIdentityKey: identityKey,
        signedPreKey: signedKeyPair(identityKey, 1),
        registrationId: generateRegistrationId(),
        advSecretKey: randomBytes(32).toString('base64'),
        processedHistoryMessages: [],
        nextPreKeyId: 1,
        firstUnuploadedPreKeyId: 1,
        accountSyncCounter: 0,
        accountSettings: { unarchiveChats: false },
        deviceId: Buffer.from(v4().replace(/-/g, ''), 'hex').toString('base64url'),
        phoneId: v4(),
        identityId: randomBytes(20),
        registered: false,
        backupToken: randomBytes(20),
        registration: {},
        pairingCode: undefined,
        lastPropHash: undefined,
        routingInfo: undefined,
        additionalData: undefined
    }
}

export const bootstrapCreds = raw => raw ?? initAuthCreds()
export const patchAppStateKey = (type, v) => type === 'app-state-sync-key' && v ? proto.Message.AppStateSyncKeyData.fromObject(v) : v
export const ser = v => v == null ? null : JSON.parse(JSON.stringify(v, BufferJSON.replacer))
export const deser = raw => {
    if (raw == null) return null
    let p = typeof raw === 'string'
        ? (() => { try { return JSON.parse(raw) } catch { return raw } })()
        : raw
    let depth = 0
    while (depth++ < 3 && p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length === 1 && 'value' in p) p = p.value
    if (p == null) return null
    if (typeof p === 'object' && '__checksum' in p && 'data' in p) p = p.data
    return JSON.parse(JSON.stringify(p), BufferJSON.reviver)
}