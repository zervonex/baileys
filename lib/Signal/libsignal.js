import { GroupCipher, GroupSessionBuilder, ProtocolAddress, SenderKeyDistributionMessage, SenderKeyName, SenderKeyRecord } from 'baileys-core'
import { addressToString, createAddress, decrypt, deleteSession as removeSessions, encrypt, hasSession, parseAddress, processPreKeyBundle } from 'libsignal'
import { isLegacySessionRecord } from 'libsignal/session-format'
import { LRUCache } from 'lru-cache'
import { generateSignalPubKey } from '../Utils/index.js'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, transferDevice, WAJIDDomains } from '../WABinary/index.js'
import { LIDMappingStore } from './lid-mapping.js'
import { makeUsernameStore } from './username-mapping.js'
// ─── Helpers ──────────────────────────────────────────────────────────────────

const toBuffer = (raw) => !raw ? null : raw instanceof Uint8Array ? raw : raw.type === 'Buffer' && Array.isArray(raw.data) ? Buffer.from(raw.data) : Array.isArray(raw) ? Buffer.from(raw) : typeof raw === 'string' ? Buffer.from(raw, 'base64') : raw.data ? Buffer.from(raw.data) : null

const toU8 = (raw) => {
    const buf = toBuffer(raw)
    return buf && (buf.constructor === Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

// libsignal-node 6.x stored sessions as JSON. libsignal@7 reads that format as well as native bytes, so such a row is
// handed back as the object it parses to (a key store may give it as an object, a JSON string or the JSON's UTF-8 bytes)
// instead of being treated as a missing session, which forced a fresh handshake with every contact.
const legacyRowOf = (raw) => {
    try {
        const obj = typeof raw === 'string' ? JSON.parse(raw) : raw instanceof Uint8Array ? (raw[0] === 0x7b ? JSON.parse(Buffer.from(raw).toString('utf8')) : null) : raw
        return obj && isLegacySessionRecord(obj) ? obj : null
    } catch { return null }
}

const rowOf = (raw) => !raw ? null : legacyRowOf(raw) ?? toU8(raw)

const pairOf = ({ public: pub, private: priv }) => ({ public: toU8(generateSignalPubKey(Buffer.from(pub))), private: toU8(priv) })

const jidToAddr = (jid) => {
    const { user, device, server, domainType } = jidDecode(jid)
    if (!user) throw new Error(`Invalid JID: "${jid}"`)
    if (device === 99 && server !== 'hosted' && server !== 'hosted.lid') throw new Error(`Invalid device 99: ${jid}`)
    return createAddress(domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user, device || 0)
}

const toProto = ({ name, deviceId }) => new ProtocolAddress(name, deviceId)

const senderKeyName = (group, jid) => new SenderKeyName(group, toProto(jidToAddr(jid)))

const LEGACY_ERRORS = { MISSING_PRE_KEY: 'InvalidPreKeyId', NO_SESSION: 'SessionNotFound', INVALID_MESSAGE: 'InvalidMessage' }

const rethrow = (e) => {
    const msg = e?.message ?? String(e)
    const token = LEGACY_ERRORS[e?.code] ?? (/no sender key/.test(msg) ? 'no sender key state' : null)
    throw token ? Object.assign(new Error(`${token}: ${msg}`), { code: e?.code, cause: e }) : e
}

// ─── Main Factory ─────────────────────────────────────────────────────────────

export function makeLibSignalRepository(auth, logger, pnToLIDFunc) {
    const { creds, keys } = auth
    const lidMapping = new LIDMappingStore(keys, logger, pnToLIDFunc)
    const opts = { sessionFormat: 'native', logger }
    const lidCache = new LRUCache({ max: 500, ttl: 5 * 60 * 1000 })
    const sessionCache = new LRUCache({ max: 1000, ttl: 5 * 60 * 1000, ttlAutopurge: true })
    const identityCache = new LRUCache({ max: 1000, ttl: 5 * 60 * 1000, ttlAutopurge: true })
    const migratedCache = new LRUCache({ max: 5000, ttl: 7 * 24 * 60 * 60 * 1000, ttlAutopurge: true, updateAgeOnGet: true })
    const txn = (fn, key) => keys.transaction(fn, key)
    const resolveLID = async (id) => {
        if (!id.includes('.')) return id
        const cached = lidCache.get(id)
        if (cached) return cached
        const [deviceId, device] = id.split('.')
        const [user, dt] = deviceId.split('_')
        const domainType = parseInt(dt || '0')
        if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return id
        const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`
        const lid = await lidMapping.getLIDForPN(pnJid)
        const result = lid ? addressToString(jidToAddr(lid)) : id
        lidCache.set(id, result)
        return result
    }
    const addrOf = async (jid) => parseAddress(await resolveLID(addressToString(jidToAddr(jid))))
    const readRow = async (type, cache, id) => {
        const hit = cache.get(id)
        if (hit !== undefined) return hit
        const { [id]: raw } = await keys.get(type, [id])
        const row = rowOf(raw)
        cache.set(id, row)
        return row
    }
    // ─── 1:1 Store (libsignal@7) ──────────────────────────────────────────────
    const store = {
        getLocalIdentity: () => ({ identityKeyPair: pairOf(creds.signedIdentityKey), registrationId: creds.registrationId }),
        loadSession: (addr) => readRow('session', sessionCache, addr),
        loadIdentity: (addr) => readRow('identity-key', identityCache, addr),
        loadPreKey: async (id) => {
            const { [id]: key } = await keys.get('pre-key', [`${id}`])
            return key ? pairOf(key) : null
        },
        loadSignedPreKey: (id) => {
            const { keyId, keyPair, signature } = creds.signedPreKey
            if (keyId !== id) {
                logger?.warn?.({ requested: id, current: keyId }, '[Signal] loadSignedPreKey id mismatch')
                return null
            }
            return { keyPair: pairOf(keyPair), signature: toU8(signature) }
        },
        isTrustedIdentity: async (addr, key) => {
            const known = await readRow('identity-key', identityCache, addr)
            if (known && Buffer.compare(known, key)) logger?.info?.({ addr }, '[Signal] Identity key changed — session cleared for re-handshake')
            return true
        },
        commit: async ({ sessions = {}, identities = {}, preKeys = {} }) => {
            const rows = (rec) => Object.fromEntries(Object.entries(rec).map(([id, v]) => [id, v ? Buffer.from(v) : null]))
            const data = Object.entries({ session: rows(sessions), 'identity-key': rows(identities), 'pre-key': preKeys }).filter(([, v]) => Object.keys(v).length)
            if (data.length) await keys.set(Object.fromEntries(data))
            Object.entries(sessions).forEach(([id, v]) => sessionCache.set(id, v ? toU8(v) : null))
            Object.entries(identities).forEach(([id, v]) => identityCache.set(id, toU8(v)))
        }
    }
    // ─── Sender-key Store (baileys-core) ──────────────────────────────────────
    const groupStore = {
        loadSenderKey: async (id) => toU8((await keys.get('sender-key', [id]))[id]),
        storeSenderKey: (id, record) => keys.set({ 'sender-key': { [id]: Buffer.from(record) } })
    }
    const hasSenderKey = async ({ group, meId }) => {
        const name = senderKeyName(group, meId).toString()
        const raw = toU8((await keys.get('sender-key', [name]))[name])
        try { return !!raw && !SenderKeyRecord.deserialize(raw).isEmpty() } catch { return false }
    }
    return {
        // ─── Group messaging ──────────────────────────────────────────────────
        decryptGroupMessage: ({ group, authorJid, msg }) => txn(() => new GroupCipher(groupStore, group, toProto(jidToAddr(authorJid))).decrypt(toU8(msg)).catch(rethrow), group),
        processSenderKeyDistributionMessage: async ({ item, authorJid }) => {
            if (!item.groupId) throw new Error('Group ID required')
            const skdm = SenderKeyDistributionMessage.deserialize(toU8(item.axolotlSenderKeyDistributionMessage))
            return txn(() => new GroupSessionBuilder(groupStore).process(senderKeyName(item.groupId, authorJid), skdm), item.groupId)
        },
        encryptGroupMessage: ({ group, meId, data }) => txn(async () => {
            const known = await hasSenderKey({ group, meId })
            const skdm = await new GroupSessionBuilder(groupStore).create(senderKeyName(group, meId))
            const ciphertext = await new GroupCipher(groupStore, group, toProto(jidToAddr(meId))).encrypt(toU8(data))
            return { ciphertext, senderKeyDistributionMessage: known ? undefined : skdm.serialize() }
        }, group),
        getSenderKeyDistributionMessage: ({ group, meId }) => txn(async () => (await new GroupSessionBuilder(groupStore).create(senderKeyName(group, meId))).serialize(), group),
        hasSenderKey,
        deleteSenderKey: (group, authorJid) => keys.set({ 'sender-key': { [senderKeyName(group, authorJid).toString()]: null } }),
        // ─── 1:1 messaging ────────────────────────────────────────────────────
        async decryptMessage({ jid, type, ciphertext }) {
            if (!['pkmsg', 'msg'].includes(type)) throw new Error(`[Signal] Unknown message type: ${type}`)
            const addr = await addrOf(jid)
            try {
                return await txn(() => decrypt(store, addr, { type, ciphertext: toU8(ciphertext) }, opts).catch(rethrow), jid)
            } catch (e) {
                if (e?.code === 'DUPLICATE_MESSAGE') {
                    logger?.debug?.({ jid }, '[Signal] Duplicate message ignored')
                    return null
                }
                if (['UNTRUSTED_IDENTITY', 'INVALID_MESSAGE'].includes(e?.code)) {
                    logger?.warn?.({ jid, err: e.message }, '[Signal] Session error — wiping session for re-handshake')
                    await removeSessions(store, addr)
                }
                throw e
            }
        },
        encryptMessage: ({ jid, data }) => txn(async () => {
            const { type, ciphertext } = await encrypt(store, await addrOf(jid), toU8(data), opts)
            return { type, ciphertext: Buffer.from(ciphertext) }
        }, jid),
        injectE2ESession: ({ jid, session }) => txn(async () => processPreKeyBundle(store, await addrOf(jid), session, opts), jid),
        // ─── Session utilities ────────────────────────────────────────────────
        jidToSignalProtocolAddress: (jid) => addressToString(jidToAddr(jid)),
        lidMapping,
        usernameMapping: makeUsernameStore(keys),
        async validateSession(jid) {
            try {
                return await hasSession(store, await addrOf(jid)) ? { exists: true } : { exists: false, reason: 'no open session' }
            } catch {
                return { exists: false, reason: 'error' }
            }
        },
        async deleteSession(jids) {
            if (!jids?.length) return
            jids.forEach((jid) => sessionCache.delete(addressToString(jidToAddr(jid))))
            return txn(() => removeSessions(store, jids.map(jidToAddr)), `del-${jids.length}`)
        },
        // ─── Session migration (PN → LID) ─────────────────────────────────────
        async migrateSession(fromJid, toJid) {
            if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) return { migrated: 0, skipped: 0, total: 0 }
            if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) return { migrated: 0, skipped: 0, total: 1 }
            const { user, device } = jidDecode(fromJid)
            const { [user]: known } = await keys.get('device-list', [user])
            const candidates = [...new Set([...(known ?? []), device?.toString() || '0'])]
                .filter((d) => !migratedCache.has(`${user}.${d}`))
                .map((d) => {
                    const jid = Number(d) === 99 ? `${user}:99@hosted` : Number(d) === 0 ? `${user}@s.whatsapp.net` : `${user}:${Number(d)}@s.whatsapp.net`
                    return { cacheKey: `${user}.${d}`, jid, addr: addressToString(jidToAddr(jid)) }
                })
            if (!candidates.length) return { migrated: 0, skipped: 0, total: 0 }
            const existing = await keys.get('session', candidates.map(({ addr }) => addr))
            const toMigrate = candidates.filter(({ addr }) => rowOf(existing[addr]))
            if (!toMigrate.length) return { migrated: 0, skipped: candidates.length, total: candidates.length }
            return txn(async () => {
                const fresh = await keys.get('session', toMigrate.map(({ addr }) => addr))
                const updates = {}
                for (const { jid, addr, cacheKey } of toMigrate) {
                    const raw = rowOf(fresh[addr])
                    if (!raw || !(await hasSession(store, parseAddress(addr)))) continue
                    const lidAddr = addressToString(jidToAddr(transferDevice(jid, toJid)))
                    updates[lidAddr] = raw instanceof Uint8Array ? Buffer.from(raw) : raw // a 6.x JSON row moves as it is
                    updates[addr] = null
                    for (const id of [addr, lidAddr]) sessionCache.delete(id)
                    lidCache.delete(addr)
                    migratedCache.set(cacheKey, true)
                }
                const migrated = Object.keys(updates).length / 2
                if (migrated) await keys.set({ session: updates })
                return { migrated, skipped: toMigrate.length - migrated, total: candidates.length }
            }, `migrate-${jidDecode(toJid)?.user}`)
        },
        async warmLIDCache(mappings) {
            for (const { pn, lid } of mappings) {
                try { lidCache.set(addressToString(jidToAddr(pn)), addressToString(jidToAddr(lid))) } catch { }
            }
        },
        async preLoadKeys(jids) {
            if (!jids?.length) return
            try {
                const addrs = await Promise.all(jids.map((jid) => resolveLID(addressToString(jidToAddr(jid)))))
                const [sessions, identities] = await Promise.all([keys.get('session', addrs), keys.get('identity-key', addrs)])
                addrs.forEach((addr) => {
                    if (sessions[addr] !== undefined) sessionCache.set(addr, rowOf(sessions[addr]))
                    if (identities[addr] !== undefined) identityCache.set(addr, rowOf(identities[addr]))
                })
            } catch (error) {
                logger?.warn?.({ err: error?.message || error }, '[Signal] preLoadKeys failed')
            }
        },
        close() {
            for (const cache of [migratedCache, sessionCache, identityCache, lidCache]) cache.clear()
            lidMapping.close?.()
        }
    }
}

export default makeLibSignalRepository