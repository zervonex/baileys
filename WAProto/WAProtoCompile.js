import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import Long from 'long'

const MAXSAFE = 0x1fffffffffffff
const KIND = [
    { k: 'varint', s: 'int' }, { k: 'varint', s: 'zigzag' }, { k: 'varint', s: 'bool' },
    { k: 'i64', s: 'long' }, { k: 'i64', s: 'double' }, { k: 'i32', s: 'int' }, { k: 'i32', s: 'float' },
    { k: 'string' }, { k: 'bytes' }, { k: 'varint', s: 'enum' }, { k: 'varint', s: 'long' }, { k: 'varint', s: 'zigzaglong' },
]

const isLongLike = v => v !== null && typeof v === 'object' && 'low' in v && 'high' in v
const longToBigInt = v => (v.unsigned ? BigInt(v.high >>> 0) : BigInt(v.high | 0)) * 4294967296n + BigInt(v.low >>> 0)
const anyToBigInt = v => typeof v === 'bigint' ? v : isLongLike(v) ? longToBigInt(v) : BigInt(Math.trunc(Number(v)))
const zigzagEncode = v => { const b = anyToBigInt(v); return BigInt.asUintN(64, b << 1n ^ b >> 63n) }
const toLong = big => Long.fromString(BigInt.asIntN(64, big).toString())
const numOrBigInt = b => b <= 9007199254740991n && b >= -9007199254740991n ? Number(b) : toLong(b)
const wireType = f => f.k === 'varint' ? 0 : f.k === 'i64' ? 1 : f.k === 'i32' ? 5 : 2
const isPackable = f => f.k === 'varint' || f.k === 'i64' || f.k === 'i32'

const toBuffer = v => {
    if (v == null) return Buffer.alloc(0)
    if (Buffer.isBuffer(v)) return v
    if (typeof v === 'string') return Buffer.from(v, 'base64')
    if (v?.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data)
    if (v instanceof Uint8Array) return Buffer.from(v)
    if (typeof v === 'object') return Buffer.from(JSON.stringify(v))
    return Buffer.alloc(0)
}
const anyToFloat = v => {
    if (typeof v === 'number') return v
    if (typeof v === 'bigint') return Number(v)
    if (isLongLike(v)) return v.toNumber()
    if (typeof v === 'string') return parseFloat(v)
    if (v == null) return 0
    return Number(v)
}
const B64_JSON = function () { return this.toString('base64') }
const tagBytes = b => (Object.defineProperty(b, 'toJSON', { value: B64_JSON, enumerable: false, configurable: true }), b)

class Writer {
    constructor() { this.buf = new Uint8Array(256); this.len = 0 }
    _grow(n) {
        if (this.len + n <= this.buf.length) return
        let cap = this.buf.length * 2
        while (cap < this.len + n) cap *= 2
        const next = new Uint8Array(cap)
        next.set(this.buf.subarray(0, this.len))
        this.buf = next
    }
    byte(b) { this._grow(1); this.buf[this.len++] = b }
    raw(u) { this._grow(u.length); this.buf.set(u, this.len); this.len += u.length }
    tag(f, wire) { this.varintNum(f * 8 + wire) }
    varintNum(n) { this._grow(10); while (n > 0x7f) { this.buf[this.len++] = (n & 0x7f) | 0x80; n = Math.floor(n / 128) }; this.buf[this.len++] = n }
    varintBig(v) { this._grow(10); let n = BigInt.asUintN(64, v); while (n > 0x7fn) { this.buf[this.len++] = Number((n & 0x7fn) | 0x80n); n >>= 7n }; this.buf[this.len++] = Number(n) }
    vint(v) { typeof v === 'number' && v >= 0 && v <= MAXSAFE && Number.isInteger(v) ? this.varintNum(v) : this.varintBig(anyToBigInt(v)) }
    fixed32(v) { this._grow(4); const n = Number(BigInt.asUintN(32, anyToBigInt(v))) >>> 0; this.buf[this.len++] = n & 0xff; this.buf[this.len++] = (n >>> 8) & 0xff; this.buf[this.len++] = (n >>> 16) & 0xff; this.buf[this.len++] = (n >>> 24) & 0xff }
    fixed64(v) { this._grow(8); const b = Buffer.allocUnsafe(8); b.writeBigUInt64LE(BigInt.asUintN(64, anyToBigInt(v))); this.raw(b) }
    float(v) { this._grow(4); const b = Buffer.allocUnsafe(4); b.writeFloatLE(anyToFloat(v)); this.raw(b) }
    double(v) { this._grow(8); const b = Buffer.allocUnsafe(8); b.writeDoubleLE(anyToFloat(v)); this.raw(b) }
    finish() { return Buffer.from(this.buf.buffer, this.buf.byteOffset, this.len) }
}

class Reader {
    constructor(buf) { this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf); this.p = 0; this.len = this.buf.length }
    _check(n) { if (this.p + n > this.len) throw new RangeError(`[WAProto] buffer overread: need ${n} bytes at ${this.p}, have ${this.len - this.p}`) }
    varint() {
        let r = 0, mult = 1, b, n = 0
        do {
            if (this.p >= this.len) throw new RangeError('[WAProto] varint: unexpected end of buffer')
            b = this.buf[this.p++]; r += (b & 0x7f) * mult; mult *= 128; n++
            if (n > 10) throw new RangeError('[WAProto] varint: too many bytes')
        } while (b & 0x80)
        return r > Number.MAX_SAFE_INTEGER ? Number(BigInt.asIntN(64, BigInt(Math.trunc(r)))) : r
    }
    varintBig() {
        let r = 0n, s = 0n, b, n = 0
        do {
            if (this.p >= this.len) throw new RangeError('[WAProto] varintBig: unexpected end of buffer')
            b = this.buf[this.p++]; r |= BigInt(b & 0x7f) << s; s += 7n; n++
            if (n > 10) throw new RangeError('[WAProto] varintBig: too many bytes')
        } while (b & 0x80)
        return r
    }
    skipVarint() { let n = 0; while (this.p < this.len && this.buf[this.p++] & 0x80) { if (++n > 10) throw new RangeError('[WAProto] skipVarint overflow') } }
    u32() { this._check(4); const p = this.p; this.p += 4; return (this.buf[p] | this.buf[p + 1] << 8 | this.buf[p + 2] << 16 | this.buf[p + 3] << 24) >>> 0 }
    slice(len) { if (len < 0 || this.p + len > this.len) throw new RangeError(`[WAProto] slice: invalid length ${len} at ${this.p}`); const s = this.buf.subarray(this.p, this.p + len); this.p += len; return s }
    read8() { this._check(8); const b = this.buf.subarray(this.p, this.p + 8); this.p += 8; return b }
    read4() { this._check(4); const b = this.buf.subarray(this.p, this.p + 4); this.p += 4; return b }
}

function buildTable(rawTable, msgNames) {
    const TABLE = {}
    for (const [full, fields] of Object.entries(rawTable)) {
        const order = fields.map(([name, id, tc, flags = 0, enumName]) => {
            const base = tc >= 100 ? { k: 'msg', msg: msgNames[tc - 100] } : KIND[tc]
            const f = { name, id, ...base, rep: !!(flags & 1), packed: !!(flags & 2) }
            if (tc === 9 && enumName) f.enumName = enumName
            return f
        })
        TABLE[full] = { order, byId: Object.fromEntries(order.map(f => [f.id, f])) }
    }
    return TABLE
}

function makeCodec(TABLE, enumIndex) {
    const resolveEnum = (f, v) => {
        if (typeof v !== 'string') return v
        if (f.enumName && enumIndex[f.enumName]) { const n = enumIndex[f.enumName][v]; if (n !== undefined) return n }
        const n = Number(v)
        return Number.isFinite(n) ? n : undefined
    }

    const writeScalar = (w, f, v) => {
        switch (f.k) {
            case 'varint':
                if (f.s === 'bool') w.byte(v ? 1 : 0)
                else if (f.s === 'zigzag' || f.s === 'zigzaglong') w.varintBig(zigzagEncode(v))
                else w.vint(v)
                break
            case 'i64': f.s === 'double' ? w.double(v) : w.fixed64(v); break
            case 'i32': f.s === 'float' ? w.float(v) : w.fixed32(v); break
            case 'string': { const b = Buffer.from(String(v), 'utf8'); w.varintNum(b.length); w.raw(b); break }
            case 'bytes': { const b = toBuffer(v); w.varintNum(b.length); w.raw(b); break }
        }
    }

    // size-only mirror of writeScalar — lets encode compute lengths before writing a single byte
    const varintNumSize = n => { let size = 1; while (n > 0x7f) { n = Math.floor(n / 128); size++ }; return size }
    const varintBigSize = v => { let n = BigInt.asUintN(64, v), size = 1; while (n > 0x7fn) { n >>= 7n; size++ }; return size }
    const vintSize = v => typeof v === 'number' && v >= 0 && v <= MAXSAFE && Number.isInteger(v) ? varintNumSize(v) : varintBigSize(anyToBigInt(v))
    const tagSize = (id, wire) => varintNumSize(id * 8 + wire)
    const scalarSize = (f, v) => {
        switch (f.k) {
            case 'varint':
                if (f.s === 'bool') return 1
                if (f.s === 'zigzag' || f.s === 'zigzaglong') return varintBigSize(zigzagEncode(v))
                return vintSize(v)
            case 'i64': return 8
            case 'i32': return 4
            case 'string': { const n = Buffer.byteLength(String(v), 'utf8'); return varintNumSize(n) + n }
            case 'bytes': { const n = toBuffer(v).length; return varintNumSize(n) + n }
        }
    }

    // shared by both encode passes: resolves/normalizes a field's value into an items array (or null to skip)
    const resolveItems = (f, v) => {
        if (v == null) return null
        if (f.s === 'enum') {
            if (f.rep) {
                v = (Array.isArray(v) ? v : [v]).map(x => resolveEnum(f, x)).filter(x => x !== undefined)
                if (!v.length) return null
            } else {
                v = resolveEnum(f, v)
                if (v === undefined) return null
            }
        }
        if (!f.rep) return [v]
        return Array.isArray(v) ? v : [v]
    }

    // pass 1: compute every submessage's byte length bottom-up — pure arithmetic, no buffers, O(n)
    function computeSizes(msgName, root) {
        const rootT = TABLE[msgName]
        if (!rootT) throw new Error('[WAProto] Unknown message in table')
        const sizes = []
        let pushCounter = 0
        const stack = [{ T: rootT, obj: root ?? {}, fi: 0, items: null, ii: 0, size: 0, tagId: 0, pushIndex: pushCounter++ }]

        while (stack.length) {
            const fr = stack[stack.length - 1]
            const order = fr.T.order
            let descended = false

            while (fr.fi < order.length) {
                const f = order[fr.fi]
                if (!fr.items) {
                    const items = resolveItems(f, fr.obj[f.name])
                    if (!items) { fr.fi++; continue }
                    if (f.rep && f.packed && isPackable(f)) {
                        let contentSize = 0
                        for (const item of items) contentSize += scalarSize(f, item)
                        fr.size += tagSize(f.id, 2) + varintNumSize(contentSize) + contentSize
                        fr.fi++; continue
                    }
                    fr.items = items; fr.ii = 0
                }
                if (f.k === 'msg') {
                    if (fr.ii < fr.items.length) {
                        const T = TABLE[f.msg]
                        if (!T) throw new Error('[WAProto] Unknown message in table')
                        const item = fr.items[fr.ii++]
                        stack.push({ T, obj: item ?? {}, fi: 0, items: null, ii: 0, size: 0, tagId: f.id, pushIndex: pushCounter++ })
                        descended = true; break
                    }
                } else {
                    const wt = wireType(f)
                    while (fr.ii < fr.items.length) fr.size += tagSize(f.id, wt) + scalarSize(f, fr.items[fr.ii++])
                }
                fr.items = null; fr.fi++
            }
            if (descended) continue

            stack.pop()
            sizes[fr.pushIndex] = fr.size
            if (!stack.length) return sizes
            stack[stack.length - 1].size += tagSize(fr.tagId, 2) + varintNumSize(fr.size) + fr.size
        }
    }

    // pass 2: write once into a single shared buffer, top-down, using the precomputed sizes — O(n), no copies
    function writeMsg(msgName, root, sizes) {
        const w = new Writer()
        let pushCounter = 0
        const stack = [{ T: TABLE[msgName], obj: root ?? {}, fi: 0, items: null, ii: 0, pushIndex: pushCounter++ }]

        while (stack.length) {
            const fr = stack[stack.length - 1]
            const order = fr.T.order
            let descended = false

            while (fr.fi < order.length) {
                const f = order[fr.fi]
                if (!fr.items) {
                    const items = resolveItems(f, fr.obj[f.name])
                    if (!items) { fr.fi++; continue }
                    if (f.rep && f.packed && isPackable(f)) {
                        const s = new Writer()
                        for (const item of items) writeScalar(s, f, item)
                        const b = s.finish()
                        w.tag(f.id, 2); w.varintNum(b.length); w.raw(b)
                        fr.fi++; continue
                    }
                    fr.items = items; fr.ii = 0
                }
                if (f.k === 'msg') {
                    if (fr.ii < fr.items.length) {
                        const item = fr.items[fr.ii++]
                        const childPushIndex = pushCounter++
                        w.tag(f.id, 2); w.varintNum(sizes[childPushIndex])
                        stack.push({ T: TABLE[f.msg], obj: item ?? {}, fi: 0, items: null, ii: 0, pushIndex: childPushIndex })
                        descended = true; break
                    }
                } else {
                    const wt = wireType(f)
                    while (fr.ii < fr.items.length) { w.tag(f.id, wt); writeScalar(w, f, fr.items[fr.ii++]) }
                }
                fr.items = null; fr.fi++
            }
            if (descended) continue
            stack.pop()
        }
        return w.finish()
    }

    const encodeMsg = (msgName, root) => writeMsg(msgName, root, computeSizes(msgName, root))

    const readScalar = (r, f) => {
        switch (f.k) {
            case 'varint': {
                if (f.s === 'bool') return !!r.varint()
                if (f.s === 'zigzag') { const u = r.varintBig(); return numOrBigInt(u >> 1n ^ -(u & 1n)) }
                if (f.s === 'zigzaglong') { const u = r.varintBig(); return toLong(u >> 1n ^ -(u & 1n)) }
                if (f.s === 'enum') return r.varint() | 0
                if (f.s === 'long') return toLong(r.varintBig())
                return r.varint()
            }
            case 'i64': { const b = Buffer.from(r.read8()); return f.s === 'double' ? b.readDoubleLE(0) : toLong(b.readBigUInt64LE(0)) }
            case 'i32': { if (f.s === 'float') { const b = Buffer.from(r.read4()); return b.readFloatLE(0) }; return r.u32() }
            case 'string': { const len = r.varint(); return Buffer.from(r.slice(len)).toString('utf8') }
            case 'bytes': return tagBytes(Buffer.from(r.slice(r.varint())))
        }
    }

    function decodeMsg(msgName, buf) {
        const rootT = TABLE[msgName]
        if (!rootT) throw new Error(`[WAProto] Unknown message: ${msgName}`)
        const stack = [{ T: rootT, r: new Reader(buf), obj: {}, field: null }]

        while (stack.length) {
            const fr = stack[stack.length - 1]
            const { r, T, obj } = fr
            let descended = false

            while (r.p < r.len) {
                let tag, id, wire
                try { tag = r.varint(); id = tag >>> 3; wire = tag & 7 } catch { r.p = r.len; break }
                const f = T.byId[id]
                if (!f) {
                    try {
                        if (wire === 0) r.skipVarint()
                        else if (wire === 2) r.slice(r.varint())
                        else if (wire === 1) r.read8()
                        else if (wire === 5) r.read4()
                    } catch { r.p = r.len }
                    continue
                }
                try {
                    if (f.k === 'msg') {
                        const sub = TABLE[f.msg]
                        if (!sub) throw new Error(`[WAProto] Unknown message: ${f.msg}`)
                        stack.push({ T: sub, r: new Reader(r.slice(r.varint())), obj: {}, field: f })
                        descended = true; break
                    }
                    if (f.rep && wire === 2 && isPackable(f)) {
                        const len = r.varint(), end = r.p + len
                        const arr = obj[f.name] || (obj[f.name] = [])
                        while (r.p < end) arr.push(readScalar(r, f))
                    } else {
                        const val = readScalar(r, f)
                        if (f.rep) (obj[f.name] || (obj[f.name] = [])).push(val)
                        else obj[f.name] = val
                    }
                } catch (e) {
                    console.warn('[WAProto] decode error:', e.message)
                    r.p = r.len
                }
            }
            if (descended) continue

            stack.pop()
            if (!stack.length) return obj
            const parent = stack[stack.length - 1].obj
            if (fr.field.rep) (parent[fr.field.name] || (parent[fr.field.name] = [])).push(obj)
            else parent[fr.field.name] = obj
        }
    }

    return { encode: encodeMsg, decode: decodeMsg }
}

function makeProto(tablePath) {
    const { m, t, e } = JSON.parse(readFileSync(tablePath, 'utf8'))
    const TABLE = buildTable(t, m)
    const codec = makeCodec(TABLE, e)
    const proto = {}
    const nodeFor = path => { let c = proto; for (const p of path) c = c[p] ?? (c[p] = {}); return c }

    const reorder = (full, o) => {
        if (!o || typeof o !== 'object') return o ?? {}
        if (!TABLE[full]) return o
        const root = {}
        const stack = [[full, o, root]]
        const child = (msg, item) => {
            if (!item || typeof item !== 'object') return item ?? {}
            if (!TABLE[msg]) return item
            const dst = {}
            stack.push([msg, item, dst])
            return dst
        }
        while (stack.length) {
            const [name, src, dst] = stack.pop()
            for (const f of TABLE[name].order) {
                const val = src[f.name]
                if (val == null || val === '') continue
                dst[f.name] = f.k === 'msg' && f.msg && typeof val === 'object'
                    ? (Array.isArray(val) ? val.map(item => child(f.msg, item)) : child(f.msg, val))
                    : val
            }
        }
        return root
    }

    for (const full of Object.keys(t)) {
        const node = nodeFor(full.replace(/^proto\./, '').split('.'))
        node.encode = o => ({ finish: () => codec.encode(full, o ?? {}) })
        node.decode = b => codec.decode(full, b)
        node.create = o => reorder(full, o)
        node.fromObject = o => reorder(full, o)
        node.toObject = o => o ?? {}
        node.verify = () => null
        node.name = full.split('.').pop()
        node.fields = Object.fromEntries(TABLE[full].order.map(f => [f.name, { type: f.s ?? f.k, id: f.id, repeated: f.rep ?? false, ...(f.msg && { msgType: f.msg.split('.').pop() }) }]))
    }
    for (const [full, values] of Object.entries(e)) {
        const node = nodeFor(full.replace(/^proto\./, '').split('.'))
        for (const [k, v] of Object.entries(values)) { node[k] = v; node[v] = k }
    }
    return { proto, codec }
}

const tablePath = fileURLToPath(new URL('./WAProto.json', import.meta.url))
const built = { proto: {}, codec: null }

export let codec = null
export function _reloadProto() {
    const loaded = makeProto(tablePath)
    for (const key of Object.keys(built.proto)) delete built.proto[key]
    Object.assign(built.proto, loaded.proto)
    built.codec = loaded.codec
    codec = loaded.codec
}

export const proto = built.proto
export default built