import { LRUCache } from 'lru-cache'
import { proto } from '../../WAProto/index.js'
import { normalizeMessageContent } from './messages.js'
// Keeps view-once content so a reply that quotes it can get it back. WhatsApp cuts the quote down to
// `{ viewOnce: true }`, so the copy that arrived with the original message is the only one we ever see.
// Saved in `authState.keys` under its own key type, so it lives wherever the auth state lives
// (any Keyv backend or the multi-file folder) and survives restarts.
// Never throws, and every backend call is time-limited: this runs inside message decryption.
const KEY_TYPE = 'view-once'
const INDEX_ID = '__index'
const LIMITS = { ttlMs: 24 * 60 * 60 * 1000, maxEntries: 300, readMs: 2500, writeMs: 8000 }
const VIEW_ONCE_TYPES = Object.entries(proto.Message.fields)
    .filter(([, fd]) => fd.type === 'msg' && proto.Message[fd.msgType]?.fields?.viewOnce)
    .map(([name]) => name)
const hasContent = m => Object.keys(m).some(k => k !== 'viewOnce')
const isReal = m => !!m?.viewOnce && hasContent(m)
const isStripped = m => !!m?.viewOnce && !hasContent(m)
const within = async (promise, ms) => {
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(reject, ms, new Error('timed out')) })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
export const makeViewOnceStore = (keys, logger, opts = {}) => {
    const { ttlMs, maxEntries, readMs, writeMs } = { ...LIMITS, ...opts }
    const memory = new LRUCache({ max: maxEntries, ttl: ttlMs })
    let index = null
    let chain = Promise.resolve()
    const usable = e => typeof e?.data === 'string' && VIEW_ONCE_TYPES.includes(e.type) && Date.now() - e.ts <= ttlMs
    const save = (id, entry) => (chain = chain.then(async () => {
        if (!index) {
            const saved = (await within(keys.get(KEY_TYPE, [INDEX_ID]), readMs))?.[INDEX_ID]?.ids
            index = Array.isArray(saved) ? saved.filter(e => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'number') : []
        }
        const now = Date.now()
        const all = [...index.filter(([i]) => i !== id), [id, now]]
        const keep = all.slice(-maxEntries).filter(([, ts]) => now - ts <= ttlMs)
        const drop = all.filter(e => !keep.includes(e)).map(([i]) => i)
        await within(keys.set({ [KEY_TYPE]: { [id]: entry, [INDEX_ID]: { ids: keep }, ...Object.fromEntries(drop.map(i => [i, null])) } }), writeMs)
        index = keep
        drop.forEach(i => memory.delete(i))
    }).catch(err => { index = null; logger?.warn?.({ err, id }, 'view-once save failed') }))
    const lookup = async id => {
        let entry = memory.get(id)
        if (!entry) {
            try {
                entry = (await within(keys.get(KEY_TYPE, [id]), readMs))[id]
                if (usable(entry)) memory.set(id, entry)
            } catch (err) { logger?.warn?.({ err, id }, 'view-once lookup failed') }
        }
        return usable(entry) ? entry : undefined
    }
    const capture = (id, message) => {
        try {
            const content = normalizeMessageContent(message)
            const type = VIEW_ONCE_TYPES.find(t => isReal(content?.[t]))
            if (!id || !type) return false
            const holder = proto.Message.decode(proto.Message.encode(proto.Message.create({ [type]: content[type] })).finish())
            holder[type].contextInfo = null
            const entry = { type, data: Buffer.from(proto.Message.encode(holder).finish()).toString('base64'), ts: Date.now() }
            memory.set(id, entry)
            save(id, entry)
            return true
        } catch (err) { logger?.warn?.({ err, id }, 'view-once capture failed'); return false }
    }
    const restore = async message => {
        let restored = false
        try {
            for (const msg of Object.values(normalizeMessageContent(message) ?? {})) {
                const ctx = msg?.contextInfo
                const quoted = normalizeMessageContent(ctx?.quotedMessage)
                const type = ctx?.stanzaId && VIEW_ONCE_TYPES.find(t => isStripped(quoted?.[t]))
                const entry = type && await lookup(ctx.stanzaId)
                if (!entry || entry.type !== type) continue
                ctx.quotedMessage = proto.Message.decode(Buffer.from(entry.data, 'base64'))
                restored = true
            }
        } catch (err) { logger?.warn?.({ err }, 'view-once restore failed') }
        return restored
    }
    return { capture, restore, idle: () => chain }
}