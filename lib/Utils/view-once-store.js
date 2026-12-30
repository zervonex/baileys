import { LRUCache } from 'lru-cache'
import { deflateRawSync, inflateRawSync } from 'zlib'
import { proto } from '../../WAProto/index.js'
import { normalizeMessageContent, getMessageKeys } from './messages.js'

// Saves each view-once on arrival and re-attaches it at `contextInfo.quotedMessage` on messages pointing back to it.
// Entries never expire: only a delete for everyone or an auth state cleanup removes them.
// Runs inside decryption, so it never throws and every backend call is time-limited.
const KEY_TYPE = 'view-once'
const { REVOKE } = proto.Message.ProtocolMessage.Type

const isSavable = m => !!m?.viewOnce && !!(m.mediaKey?.length || m.text)
const pack = message => deflateRawSync(proto.Message.encode(message).finish(), { level: 1 }).toString('base64')
const unpack = ({ data, z }) => {
    const bytes = Buffer.from(data, 'base64')
    return proto.Message.decode(z ? inflateRawSync(bytes) : bytes) // no `z` means an old, uncompressed record
}
const within = async (promise, ms) => {
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms) })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export const makeViewOnceStore = (keys, logger, { maxCached = 500, maxMisses = 2000, quoteMs = 6000, otherMs = 500, writeMs = 8000 } = {}) => {
    const types = getMessageKeys(f => f.viewOnce)
    // Kept apart so ordinary message IDs can't push out real view-once entries
    const hits = new LRUCache({ max: maxCached })
    const misses = new LRUCache({ max: maxMisses })
    // Unfinished writes: still readable after eviction, and run in order per ID
    const pending = new Map()
    const warn = (err, id, action) => logger?.warn?.({ err, id }, `view-once ${action} failed`)

    // Returns the entry, `false` (deleted or not a view-once) or `undefined` (unknown)
    const peek = id => pending.get(id)?.value ?? hits.get(id) ?? misses.get(id)
    const remember = (id, entry) => {
        const [into, from] = entry ? [hits, misses] : [misses, hits]
        from.delete(id)
        into.set(id, entry || false)
    }

    const write = (id, entry) => {
        const put = () => within(keys.set({ [KEY_TYPE]: { [id]: entry } }), writeMs)
        const done = Promise.resolve(pending.get(id)?.done)
            .then(put).catch(put) // retries once
            .catch(err => warn(err, id, entry ? 'save' : 'delete'))
            .finally(() => pending.get(id)?.done === done && pending.delete(id))
        remember(id, entry)
        pending.set(id, { value: entry || false, done })
    }

    const lookup = async (id, ms) => {
        const load = async () => {
            const entry = (await keys.get(KEY_TYPE, [id]))?.[id]
            const valid = typeof entry?.data === 'string' && types.includes(entry.type)
            // A save or delete made while we were reading wins
            if (peek(id) === undefined) remember(id, valid && entry)
        }
        if (peek(id) === undefined) await within(load(), ms).catch(err => warn(err, id, 'lookup'))
        return peek(id) || undefined
    }

    const capture = (id, message) => {
        try {
            const content = normalizeMessageContent(message), type = types.find(t => isSavable(content?.[t]))
            if (!id || !type) return false
            write(id, { type, z: 1, data: pack({ [type]: { ...content[type], contextInfo: null } }), ts: Date.now() })
            return true
        } catch (err) { warn(err, id, 'capture'); return false }
    }

    const restore = async message => {
        let restored = false
        for (const [name, msg] of Object.entries(normalizeMessageContent(message) ?? {})) {
            const ctx = msg?.contextInfo, id = ctx?.stanzaId || msg?.key?.id || msg?.targetMessageKey?.id
            if (!id) continue
            try {
                const quoted = normalizeMessageContent(ctx?.quotedMessage)
                if (quoted && !types.some(t => quoted[t]?.viewOnce)) continue
                // REVOKE is 0, which an unset `type` can also read as, so the field must be present
                const isRevoke = name === 'protocolMessage' && Object.hasOwn(msg, 'type') && msg.type === REVOKE
                const entry = await lookup(id, quoted || isRevoke ? quoteMs : otherMs)
                // Delete even if the read failed; only a confirmed miss skips the write
                if (isRevoke && peek(id) !== false) write(id, null)
                if (!entry) continue
                Object.assign(msg.contextInfo ??= {}, { stanzaId: id, quotedMessage: unpack(entry) })
                restored = true
            } catch (err) { warn(err, id, 'restore') }
        }
        return restored
    }

    write('__index', null) // removes the old version's leftover index
    return { capture, restore, idle: () => Promise.all([...pending.values()].map(p => p.done)) }
}