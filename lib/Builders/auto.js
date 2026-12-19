import { proto } from '../../WAProto/index.js'
import { generateWAMessageFromContent, generateWAMessageContent, getMessageKeys, SCALAR_KINDS, SAFE_MSG_TYPES, USER_MEDIA_KEYS } from '../Utils/index.js'
import { getBizBinaryNode } from '../WABinary/index.js'
import { BaseBuilder } from './base.js'

const isAutoBuildable = f => Object.keys(f).length > 0 && f.message?.msgType !== 'Message' && Object.values(f).every(x => SCALAR_KINDS.has(x.type) || (x.type === 'msg' && SAFE_MSG_TYPES.has(x.msgType)))

export const buildAutoBuilders = handBuiltKeys => getMessageKeys(isAutoBuildable)
    .filter(fieldName => {
        const inputKey = fieldName.replace(/Message$/, '')
        return !handBuiltKeys.has(inputKey) && !handBuiltKeys.has(fieldName) && !USER_MEDIA_KEYS.has(inputKey)
    })
    .map(fieldName => {
        const inputKey = fieldName.replace(/Message$/, '')
        const BuilderClass = class extends BaseBuilder {
            static dispatchKeys = [...new Set([fieldName, inputKey])]
            async send(jid, opts = {}) {
                const ctx = { userJid: this.client.user?.id, quoted: opts.quoted, waUploadToServer: this.client.waUploadToServer }
                const content = await generateWAMessageContent({ [fieldName]: this.data }, { ...ctx, jid })
                const msg = await generateWAMessageFromContent(jid, content, ctx)
                const bizNode = getBizBinaryNode(msg.message)
                await this.client.relayMessage(jid, msg.message, { messageId: msg.key.id, additionalNodes: bizNode ? [bizNode] : [] })
                return msg
            }
        }
        Object.defineProperty(BuilderClass, 'name', { value: inputKey.charAt(0).toUpperCase() + inputKey.slice(1) })
        return BuilderClass
    })

let _autoBuilders = null
export const getAutoBuilders = (handBuilt, messageHandlerKeys = []) => _autoBuilders ??= buildAutoBuilders(new Set([
    ...messageHandlerKeys,
    ...handBuilt.flatMap(B => B?.dispatchKeys?.length ? B.dispatchKeys : B?.name ? [B.name.replace(/Builder$/, '').toLowerCase()] : [])
]))