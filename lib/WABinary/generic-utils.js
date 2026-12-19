import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { proto } from '../../WAProto/index.js'
import { normalizeMessageContent } from '../Utils/index.js'

// ─── Node Traversal ───────────────────────────────────────────────────────────

export const getBinaryNodeChildren = (node, childTag) =>
    Array.isArray(node?.content) ? node.content.filter(item => item.tag === childTag) : []

export const getAllBinaryNodeChildren = ({ content }) => Array.isArray(content) ? content : []

export const getBinaryNodeChild = (node, childTag) =>
    Array.isArray(node?.content) ? node.content.find(item => item.tag === childTag) : undefined

export const getBinaryNodeChildBuffer = (node, childTag) => {
    const child = getBinaryNodeChild(node, childTag)?.content
    return Buffer.isBuffer(child) || child instanceof Uint8Array ? child : undefined
}

export const getBinaryNodeChildString = (node, childTag) => {
    const child = getBinaryNodeChild(node, childTag)?.content
    if (Buffer.isBuffer(child) || child instanceof Uint8Array) return Buffer.from(child).toString('utf-8')
    if (typeof child === 'string') return child
}

export const getBinaryNodeChildUInt = (node, childTag, length) => {
    const buff = getBinaryNodeChildBuffer(node, childTag)
    return buff ? bufferToUInt(buff, length) : undefined
}

export const getBinaryFilteredBizBot = nodeContent =>
    Array.isArray(nodeContent) && nodeContent.some(b => b?.tag === 'bot' && b?.attrs?.biz_bot === '1')

function bufferToUInt(buf, length) {
    let n = 0
    for (let i = 0; i < length; i++) n = 256 * n + buf[i]
    return n
}

// ─── Node Validation ──────────────────────────────────────────────────────────

export const assertNodeErrorFree = node => {
    const errNode = getBinaryNodeChild(node, 'error')
    if (!errNode) return
    const code = +errNode.attrs.code
    if (code === 429) throw Object.assign(new Boom('Rate limit', { data: 429 }), { isRateLimit: true })
    throw new Boom(errNode.attrs.text || 'Unknown error', { data: code })
}

export const reduceBinaryNodeToDictionary = (node, tag) =>
    getBinaryNodeChildren(node, tag).reduce((dict, { attrs }) => {
        dict[typeof attrs.name === 'string' ? attrs.name : attrs.config_code] = attrs.value || attrs.config_value
        return dict
    }, {})

export const getBinaryNodeMessages = ({ content }) =>
    Array.isArray(content) ? content.filter(i => i.tag === 'message').map(i => proto.WebMessageInfo.decode(i.content).toJSON()) : []

// ─── Button / Biz Detection ───────────────────────────────────────────────────

export const getBinaryFilteredButtons = nodeContent =>
    Array.isArray(nodeContent) && nodeContent.some(a =>
        a?.content?.[0]?.content?.[0]?.tag === 'native_flow' ||
        ['interactive', 'buttons', 'list'].includes(a?.content?.[0]?.tag) ||
        ['hsm', 'biz'].includes(a?.tag)
    )

const ORDER_BUTTONS = new Set(['review_and_pay', 'review_order', 'payment_info', 'payment_status', 'payment_method'])

const ORDER_RESPONSE_ALIAS = {
    review_and_pay: 'order_details', review_order: 'order_status',
    payment_info: 'payment_info', payment_status: 'payment_status',
    payment_method: 'payment_method', order_details: 'order_details',
    order_status: 'order_status', track_order: 'track_order',
    reorder: 'reorder', cancel_order: 'cancel_order'
}

const FLOWS = new Set(['mpm', 'catalog_message', 'send_location', 'call_permission_request', 'wa_payment_transaction_details', 'automated_greeting_message_view_catalog', 'card_message', 'order_status', 'track_order', 'reorder', 'cancel_order', 'clear_chat', 'navigateToScreen', 'payment_status', 'payment_method', 'flow', 'flow_action', 'voice_call', 'video_call_button', 'otp_button', 'authentication_button', 'cta_reminder', 'cta_cancel_reminder'])

const FLOW_NAMES = new Map(Object.entries({
    cta_catalog: 'cta_catalog', mpm: 'mpm',
    call_permission_request: 'call_permission_request', call_request: 'call_permission_request',
    view_catalog: 'automated_greeting_message_view_catalog',
    automated_greeting_message_view_catalog: 'automated_greeting_message_view_catalog',
    wa_pay_detail: 'wa_payment_transaction_details', wa_payment_transaction_details: 'wa_payment_transaction_details',
    send_location: 'send_location', open_webview: 'open_webview', galaxy_message: 'galaxy_message'
}))

const interactiveOf = m => m.interactiveMessage || m.interactive
const firstButtonOf = m => interactiveOf(m)?.nativeFlowMessage?.buttons?.[0]?.name

// The one place that decides what kind of biz message this is: list | buttons | template | interactive | <order name> | null
const bizKind = message => {
    const m = normalizeMessageContent(message) ?? {}
    if (m.listMessage) return 'list'
    if (m.buttonsMessage) return 'buttons'
    if (m.templateMessage) return 'template'
    if (!interactiveOf(m)) return null
    const btn = firstButtonOf(m)
    return ORDER_BUTTONS.has(btn) ? btn : 'interactive'
}

// templates are classified but intentionally not flagged here, to keep sendMessage behaviour unchanged
export const getButtonType = message => {
    const kind = bizKind(message)
    return kind === 'template' ? null : kind
}

const NATIVE_FLOW_ATTR = { type: 'native_flow', v: '1' }
const MIXED_NATIVE_FLOW = { tag: 'interactive', attrs: NATIVE_FLOW_ATTR, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] }
const LIST_NODE = { tag: 'list', attrs: { v: '2', type: 'product_list' } }

// Builders path: always returns a biz node, bare (quality_control only) for non-interactive messages
export const getBizBinaryNode = message => {
    const kind = bizKind(message)
    const btn = firstButtonOf(normalizeMessageContent(message) ?? {})
    const attrs = { actual_actors: '2', host_storage: '2', privacy_mode_ts: `${Date.now() / 1000 | 0}` }
    const quality = { tag: 'quality_control', attrs: { decision_id: randomBytes(20).toString('hex'), source_type: 'third_party' }, content: [{ tag: 'decision_source', attrs: { value: 'df' } }] }
    const biz = content => ({ tag: 'biz', attrs, content })

    if (ORDER_RESPONSE_ALIAS[btn]) { attrs.native_flow_name = ORDER_RESPONSE_ALIAS[btn]; return biz([quality]) }
    if (FLOWS.has(btn)) return biz([{ tag: 'interactive', attrs: NATIVE_FLOW_ATTR, content: [{ tag: 'native_flow', attrs: { v: '2', name: btn } }] }, quality])
    if (kind === 'list') return biz([LIST_NODE, quality])
    if (kind) return biz([MIXED_NATIVE_FLOW, quality]) // buttons, template, interactive subtypes (carousel, shop, ...)
    return biz([quality])
}

// sendMessage path: nodes appended to the stanza for button-type messages
export const getButtonArgs = message => {
    const kind = bizKind(message)
    const btn = firstButtonOf(normalizeMessageContent(message) ?? {})
    const attrs = { actual_actors: '2', host_storage: '2', privacy_mode_ts: `${Math.floor(Date.now() / 1000) - 77980457}` }
    const engagement = { tag: 'engagement', attrs: { customer_service_state: 'open', conversation_state: 'open' } }

    if (ORDER_BUTTONS.has(kind)) return [{ tag: 'biz', attrs: { native_flow_name: ORDER_RESPONSE_ALIAS[kind] }, content: [] }]
    const flow = kind === 'buttons' || kind === 'interactive'
        ? [{ tag: 'interactive', attrs: NATIVE_FLOW_ATTR, content: [{ tag: 'native_flow', attrs: { v: '9', name: FLOW_NAMES.get(btn) ?? 'mixed' }, content: [] }] }]
        : []
    return [{ tag: 'biz', attrs, content: [engagement, ...flow] }]
}

// ─── Debug ────────────────────────────────────────────────────────────────────

const tabs = n => '\t'.repeat(n)

export const binaryNodeToString = (node, i = 0) => {
    if (!node) return node
    if (typeof node === 'string') return tabs(i) + node
    if (node instanceof Uint8Array) return tabs(i) + Buffer.from(node).toString('hex')
    if (Array.isArray(node)) return node.map(x => tabs(i + 1) + binaryNodeToString(x, i + 1)).join('\n')
    const children = binaryNodeToString(node.content, i + 1)
    const attrs = Object.entries(node.attrs || {}).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}='${v}'`).join(' ')
    return `<${node.tag} ${attrs}` + (children ? `>\n${children}\n${tabs(i)}</${node.tag}>` : '/>')
}