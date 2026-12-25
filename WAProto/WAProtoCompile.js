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
    function resolveEnum(f, v) {
        if (typeof v !== 'string') return v
        if (f.enumName && enumIndex[f.enumName]) { const n = enumIndex[f.enumName][v]; if (n !== undefined) return n }
        const n = Number(v)
        return Number.isFinite(n) ? n : undefined
    }

    function writeScalar(w, f, v) {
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

    function encodeMsg(w, T, obj) {
        const body = new Writer(), lens = [], open = new Set()
        let extra = 0

        function* walk(T, obj) {
            if (!T) throw new Error('[WAProto] Unknown message in table')
            if (open.has(obj)) throw new Error('[WAProto] circular reference')
            open.add(obj)
            for (const f of T.order) {
                if (obj[f.name] == null) continue
                let v = f.rep ? [obj[f.name]].flat() : [obj[f.name]]
                if (f.s === 'enum') v = v.map(x => resolveEnum(f, x)).filter(x => x !== undefined)
                if (!v.length) continue
                if (f.rep && f.packed && wireType(f) !== 2) {
                    const s = new Writer()
                    for (const item of v) writeScalar(s, f, item)
                    const b = s.finish()
                    body.tag(f.id, 2); body.varintNum(b.length); body.raw(b)
                    continue
                }
                for (const item of v) {
                    body.tag(f.id, wireType(f))
                    if (f.k !== 'msg') { writeScalar(body, f, item); continue }
                    const slot = { at: body.len, n: 0 }, before = extra
                    lens.push(slot)
                    yield walk(TABLE[f.msg], item)
                    slot.n = body.len - slot.at + extra - before
                    for (let n = slot.n; ; n = Math.floor(n / 128)) { extra++; if (n < 128) break }
                }
            }
            open.delete(obj)
        }

        const stack = [walk(T, obj)]
        while (stack.length) {
            const { done, value } = stack[stack.length - 1].next()
            done ? stack.pop() : stack.push(value)
        }

        const raw = body.finish()
        let prev = 0
        for (const { at, n } of lens) { w.raw(raw.subarray(prev, at)); w.varintNum(n); prev = at }
        w.raw(raw.subarray(prev))
    }

    function readScalar(r, f) {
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

    function skip(r, wire) {
        if (wire === 0) r.skipVarint()
        else if (wire === 2) { const n = r.varint(); r.slice(n) }
        else if (wire === 1) r.read8()
        else if (wire === 5) r.read4()
    }

    function decodeMsg(msgName, buf) {
        function* walk(msgName, buf, obj) {
            const T = TABLE[msgName]
            if (!T) throw new Error(`[WAProto] Unknown message: ${msgName}`)
            const r = new Reader(buf)
            while (r.p < r.len) {
                try {
                    const tag = r.varint(), f = T.byId[tag >>> 3], wire = tag & 7
                    if (!f) { skip(r, wire); continue }
                    if (f.rep && wire === 2 && wireType(f) !== 2) {
                        const len = r.varint(), end = r.p + len
                        const arr = obj[f.name] ||= []
                        while (r.p < end) arr.push(readScalar(r, f))
                        continue
                    }
                    let val
                    if (f.k === 'msg') yield walk(f.msg, r.slice(r.varint()), val = {})
                    else val = readScalar(r, f)
                    if (f.rep) (obj[f.name] ||= []).push(val)
                    else obj[f.name] = val
                } catch (e) {
                    console.warn('[WAProto] decode error:', e.message)
                    break
                }
            }
        }

        const root = {}, stack = [walk(msgName, buf, root)]
        while (stack.length) {
            const { done, value } = stack[stack.length - 1].next()
            done ? stack.pop() : stack.push(value)
        }
        return root
    }

    return {
        encode: (msgName, obj) => { const w = new Writer(); encodeMsg(w, TABLE[msgName], obj ?? {}); return w.finish() },
        decode: (msgName, buf) => decodeMsg(msgName, buf),
    }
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
        const root = {}, stack = [[full, o, root, null]]
        while (stack.length) {
            const [name, src, dst, parent] = stack.pop()
            const chain = { src, parent }
            const child = (msg, item) => {
                if (!item || typeof item !== 'object') return item ?? {}
                if (!TABLE[msg]) return item
                for (let n = chain; n; n = n.parent) if (n.src === item) return
                const copy = {}
                stack.push([msg, item, copy, chain])
                return copy
            }
            for (const { name: key, k, msg } of TABLE[name].order) {
                const val = src[key]
                if (val == null || (val === '' && k !== 'string' && k !== 'bytes')) continue
                const out = k !== 'msg' || typeof val !== 'object' ? val
                    : Array.isArray(val) ? val.map(v => child(msg, v)).filter(v => v !== undefined)
                        : child(msg, val)
                if (out !== undefined) dst[key] = out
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