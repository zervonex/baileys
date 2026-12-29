import { LRUCache } from 'lru-cache'
import { deflateRawSync, inflateRawSync } from 'zlib'
import { proto } from '../../WAProto/index.js'
import { normalizeMessageContent, getMessageKeys } from './messages.js'
// Saves each view-once as it arrives and re-attaches it at `contextInfo.quotedMessage` on any message pointing back at it.
// Entries never expire: they're only removed on delete for everyone or when the auth state is cleaned up.
// Never throws, and every backend call is time-limited: this runs inside message decryption.
const KEY_TYPE = 'view-once'
const FORMAT = 1
const { REVOKE } = proto.Message.ProtocolMessage.Type
const isReal = m => !!m?.viewOnce && !!(m.mediaKey?.length || m.text)
const pack = message => deflateRawSync(proto.Message.encode(message).finish(), { level: 9 }).toString('base64')
// Records without `z` are from the old uncompressed format
const unpack = ({ data, z }) => { const bytes = Buffer.from(data, 'base64'); return proto.Message.decode(z ? inflateRawSync(bytes) : bytes) }
const within = async (promise, ms) => {
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(reject, ms, new Error('timed out')) })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
export const makeViewOnceStore = (keys, logger, { maxCached = 500, quoteMs = 6000, otherMs = 500, writeMs = 8000 } = {}) => {
    const types = getMessageKeys(f => f.viewOnce)
    // `false` means deleted or not a view-once, so the backend isn't asked again
    const cache = new LRUCache({ max: maxCached })
    // Writes not finished yet, so a queued entry stays readable even if the cache evicts it
    const pending = new Map()
    let chain = Promise.resolve()
    const warn = (err, id, action) => logger?.warn?.({ err, id }, `view-once ${action} failed`)
    // Writes run in order and are retried once
    const write = (id, entry) => {
        const value = entry ?? false
        cache.set(id, value)
        pending.set(id, value)
        const put = () => within(keys.set({ [KEY_TYPE]: { [id]: entry } }), writeMs)
        chain = chain.then(put).catch(put).catch(err => warn(err, id, entry ? 'save' : 'delete')).finally(() => { if (pending.get(id) === value) pending.delete(id) })
    }
    // Clears the index left behind by the old version
    write('__index', null)
    const lookup = async (id, ms) => {
        const known = pending.get(id) ?? cache.get(id)
        if (known !== undefined) return known || undefined
        const read = Promise.resolve(keys.get(KEY_TYPE, [id])).then(found => {
            const entry = found?.[id]
            const valid = typeof entry?.data === 'string' && types.includes(entry.type)
            if (!cache.has(id)) cache.set(id, valid ? entry : false)
            return valid ? entry : undefined
        })
        try {
            return await within(read, ms)
        } catch (err) { warn(err, id, 'lookup') }
    }
    const capture = (id, message) => {
        try {
            const content = normalizeMessageContent(message)
            const type = types.find(t => isReal(content?.[t]))
            if (!id || !type) return false
            const holder = proto.Message.decode(proto.Message.encode(proto.Message.create({ [type]: content[type] })).finish())
            holder[type].contextInfo = null
            write(id, { type, z: FORMAT, data: pack(holder), ts: Date.now() })
            return true
        } catch (err) { warn(err, id, 'capture'); return false }
    }
    const restore = async message => {
        let restored = false
        for (const [name, msg] of Object.entries(normalizeMessageContent(message) ?? {})) {
            const ctx = msg?.contextInfo
            const id = ctx?.stanzaId || msg?.key?.id || msg?.targetMessageKey?.id
            try {
                const quoted = normalizeMessageContent(ctx?.quotedMessage)
                if (!id || (quoted && !types.some(t => quoted[t]?.viewOnce))) continue
                const entry = await lookup(id, quoted ? quoteMs : otherMs)
                if (!entry) continue
                Object.assign(msg.contextInfo ??= {}, { stanzaId: id, quotedMessage: unpack(entry) })
                restored = true
                if (name === 'protocolMessage' && msg.type === REVOKE) write(id, null)
            } catch (err) { warn(err, id, 'restore') }
        }
        return restored
    }
    return { capture, restore, idle: () => chain }
}