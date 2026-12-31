import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CACHE_TTLS, HISTORY_SYNC_PAUSED_TIMEOUT_MS, PROCESSABLE_HISTORY_TYPES, PRIVACY_MEX_IDS } from '../Defaults/index.js'
import { ALL_WA_PATCH_NAMES, SyncState } from '../Types/index.js'
import {
    buildTcTokenFromJid, chatModificationToAppPatch, decodePatches, decodeSyncdSnapshot, delay, encodeSyncdPatch,
    ensureLTHashStateVersion, extractSyncdPatches, generateProfilePicture, getHistoryMsg, isAppStateSyncIrrecoverable,
    isMissingKeyError, makeMutex, MAX_SYNC_ATTEMPTS, newLTHashState, processMessage, processSyncAction, normalizeMessageContent, parseNativeFlowResponse
} from '../Utils/index.js'
import {
    getBinaryNodeChild, getBinaryNodeChildren, isHostedLidUser, isHostedPnUser, isLidUser, isPnUser,
    jidDecode, jidNormalizedUser, reduceBinaryNodeToDictionary, S_WHATSAPP_NET
} from '../WABinary/index.js'
import { USyncQuery, USyncUser } from '../WAUSync/index.js'
import { parseA2UIFormAnswers } from '../Builders/index.js'
import { makeSocket } from './socket.js'
import { executeWMexQuery } from './mex.js'
const APP_STATE_RESYNC_COOLDOWN_MS = 60_000
const APP_STATE_KEY_REASK_MS = 30_000
const APP_PATCH_KEY_TIMEOUT_MS = 180_000
const INITIAL_SYNC_TIMEOUT_MS = 20_000
export const makeChatsSocket = (config) => {
    const { logger, markOnlineOnConnect, fireInitQueries, appStateMacVerification, shouldIgnoreJid, shouldSyncHistoryMessage, getMessage } = config
    const sock = makeSocket(config)
    const { ev, ws, authState, generateMessageTag, sendNode, query, signalRepository, onUnexpectedError, sendUnifiedSession, registerSocketEndHandler } = sock
    const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)
    const report = (label) => (error) => onUnexpectedError(error, label)
    let privacySettings, awaitingSyncTimeout, historySyncPausedTimeout
    let syncState = SyncState.Connecting
    const serverProps = { privacyTokenOn1to1: true, profilePicPrivacyToken: true, lidTrustedTokenIssueToLid: false }
    const historySyncStatus = { initialBootstrapComplete: false, recentSyncComplete: false }
    const blockedCollections = new Set()
    const appStateResyncCooldown = new Map()
    const missingAppStateKeys = new Map()
    const [processingMutex, messageMutex, receiptMutex, appStatePatchMutex, notificationMutex] = Array.from({ length: 5 }, () => makeMutex())
    // remembered before config is filled in, so only caches created here get closed
    const ownedCaches = []
    const useCache = (key, stdTTL) => {
        if (!config[key]) ownedCaches.push(config[key] = new NodeCache({ stdTTL, useClones: false }))
        return config[key]
    }
    const placeholderResendCache = useCache('placeholderResendCache', DEFAULT_CACHE_TTLS.MSG_RETRY)
    const profilePictureUrlCache = useCache('profilePictureUrlCache', DEFAULT_CACHE_TTLS.PROFILE_PIC)
    const inFlightProfilePictureUrl = new Map()
    const iq = (xmlns, type, content, attrs = {}, timeoutMs) => query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type, xmlns, ...attrs }, content }, timeoutMs)
    // ─── Privacy ───
    const fetchPrivacySettings = async (force = false) => {
        if (!privacySettings || force) {
            const result = await iq('privacy', 'get', [{ tag: 'privacy', attrs: {} }])
            if (!result) throw new Boom('Timed out fetching privacy settings', { statusCode: 408 })
            privacySettings = reduceBinaryNodeToDictionary(result.content?.[0], 'category')
        }
        return privacySettings
    }
    const privacySetter = (name) => async (value) => {
        await iq('privacy', 'set', [{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs: { name, value } }] }])
    }
    const updateDefaultDisappearingMode = async (duration) => {
        await iq('disappearing_mode', 'set', [{ tag: 'disappearing_mode', attrs: { duration: duration.toString() } }])
    }
    // ─── Queries ───
    const getBotListV2 = async () => {
        const resp = await iq('bot', 'get', [{ tag: 'bot', attrs: { v: '2' } }])
        return getBinaryNodeChildren(getBinaryNodeChild(resp, 'bot'), 'section')
            .filter(section => section.attrs.type === 'all')
            .flatMap(section => getBinaryNodeChildren(section, 'bot'))
            .map(({ attrs }) => ({ jid: attrs.jid, personaId: attrs['persona_id'] }))
    }
    const usyncList = async (usyncQuery, jids) => {
        for (const jid of jids) usyncQuery.withUser(new USyncUser().withId(jid))
        return (await sock.executeUSyncQuery(usyncQuery))?.list
    }
    const fetchStatus = (...jids) => usyncList(new USyncQuery().withStatusProtocol(), jids)
    const fetchDisappearingDuration = (...jids) => usyncList(new USyncQuery().withDisappearingModeProtocol(), jids)
    const getBusinessProfile = async (jid) => {
        const results = await iq('w:biz', 'get', [{ tag: 'business_profile', attrs: { v: '244' }, content: [{ tag: 'profile', attrs: { jid } }] }])
        const profile = getBinaryNodeChild(getBinaryNodeChild(results, 'business_profile'), 'profile')
        if (!profile) return
        const text = (tag, node = profile) => getBinaryNodeChild(node, tag)?.content?.toString()
        const hours = getBinaryNodeChild(profile, 'business_hours')
        const website = text('website')
        return {
            wid: profile.attrs?.jid,
            address: text('address'),
            description: text('description') || '',
            website: website ? [website] : [],
            email: text('email'),
            category: text('category', getBinaryNodeChild(profile, 'categories')),
            business_hours: { timezone: hours?.attrs?.timezone, business_config: hours ? getBinaryNodeChildren(hours, 'business_hours_config').map(({ attrs }) => attrs) : undefined }
        }
    }
    const onWhatsApp = async (...jids) => {
        const usyncQuery = new USyncQuery()
        for (let jid of jids) {
            const user = new USyncUser()
            if (isLidUser(jid)) {
                const pn = await signalRepository.lidMapping.getPNForLID(jid)
                if (!pn) { usyncQuery.withUser(user.withId(jid)); continue }
                jid = pn
            }
            usyncQuery.withUser(user.withPhone(`+${jid.replace('+', '').split('@')[0].split(':')[0]}`))
        }
        if (!usyncQuery.users.length) return []
        const results = await sock.executeUSyncQuery(usyncQuery.withContactProtocol().withLIDProtocol())
        if (!results) return []
        return Promise.all(results.list
            .filter(a => a.contact === true && a.id && a.id !== 'undefined')
            .map(async ({ id, lid }) => {
                const base = { jid: id, exists: true, lid: lid || id }
                try {
                    const profile = await getBusinessProfile(id)
                    if (!profile) return { ...base, status: 'regular' }
                    const { wid, ...businessInfo } = profile
                    return { ...base, status: 'business', businessInfo }
                } catch (error) {
                    return { ...base, status: 'error', error: error?.message }
                }
            }))
    }
    // ─── Profile ───
    const setPicture = async (jid, getContent) => {
        if (!jid) throw new Boom('Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update')
        const target = jidNormalizedUser(jid)
        const attrs = target !== jidNormalizedUser(authState.creds.me.id) ? { target } : {}
        await iq('w:profile:picture', 'set', await getContent?.(), attrs)
    }
    const updateProfilePicture = (jid, content, dimensions) => setPicture(jid, async () => {
        const { img } = await generateProfilePicture(content, dimensions)
        return [{ tag: 'picture', attrs: { type: 'image' }, content: img }]
    })
    const removeProfilePicture = (jid) => setPicture(jid)
    const updateProfileStatus = async (status) => {
        await iq('status', 'set', [{ tag: 'status', attrs: {}, content: Buffer.from(status, 'utf-8') }])
    }
    const profilePictureUrl = async (jid, type = 'preview', timeoutMs) => {
        const target = jidNormalizedUser(jid)
        const cacheKey = `${target}:${type}`
        const cached = profilePictureUrlCache.get(cacheKey)
        if (cached !== undefined) return cached || undefined
        if (inFlightProfilePictureUrl.has(cacheKey)) return inFlightProfilePictureUrl.get(cacheKey)
        const request = (async () => {
            const { me } = authState.creds
            const isSelf = me && (target === jidNormalizedUser(me.id) || (me.lid && target === jidNormalizedUser(me.lid)))
            const needsToken = serverProps.profilePicPrivacyToken && (isPnUser(target) || isLidUser(target)) && !isSelf
            const token = needsToken ? await buildTcTokenFromJid({ authState, jid: target, getLIDForPN }) : undefined
            const result = await iq('w:profile:picture', 'get', [{ tag: 'picture', attrs: { type, query: 'url' }, ...(token?.length ? { content: token } : {}) }], { target }, timeoutMs)
            const url = getBinaryNodeChild(result, 'picture')?.attrs?.url
            profilePictureUrlCache.set(cacheKey, url || null)
            return url
        })().finally(() => inFlightProfilePictureUrl.delete(cacheKey))
        inFlightProfilePictureUrl.set(cacheKey, request)
        return request
    }
    // ─── Blocklist ───
    const fetchBlocklist = async () => {
        const result = await iq('blocklist', 'get')
        return getBinaryNodeChildren(getBinaryNodeChild(result, 'list'), 'item').map(n => n.attrs.jid)
    }
    const updateBlockStatus = async (jid, action) => {
        const normalized = jidNormalizedUser(jid)
        const isLid = isLidUser(normalized) || isHostedLidUser(normalized)
        if (!isLid && !isPnUser(normalized) && !isHostedPnUser(normalized)) throw new Boom(`Invalid jid: ${jid}`, { statusCode: 400 })
        const lid = isLid ? normalized : await signalRepository.lidMapping.getLIDForPN(normalized)
        if (!lid) throw new Boom(`Unable to resolve LID for PN JID: ${jid}`, { statusCode: 400 })
        const attrs = { action, jid: lid }
        if (action === 'block') {
            const pn = isLid ? await signalRepository.lidMapping.getPNForLID(normalized) : normalized
            if (!pn) throw new Boom(`Unable to resolve PN JID for LID: ${jid}`, { statusCode: 400 })
            attrs.pn_jid = jidNormalizedUser(pn)
        }
        await iq('blocklist', 'set', [{ tag: 'item', attrs }])
    }
    // ─── MEX queries ───
    const mex = (variables, id, dataPath) => executeWMexQuery(variables, PRIVACY_MEX_IDS[id], dataPath, query, generateMessageTag)
    const phoneMex = (id, dataPath) => (phone_number) => mex({ input: { phone_number } }, id, dataPath)
    const usersOf = (jids) => jids.map(jid => ({ jid }))
    const mexQueries = {
        updateTextStatus: (text, emoji = null) => mex({ text_status_input: { text, ...(emoji ? { emoji: { content: emoji } } : {}) } }, 'UPDATE_TEXT_STATUS', 'xwa2_text_status_update'),
        getTextStatusList: (jids, lastUpdateTime = null) => mex({ input: jids.map(jid => ({ jid, last_update_time: lastUpdateTime })) }, 'GET_TEXT_STATUS_LIST', 'xwa2_text_status_list'),
        fetchUserPictureInfo: (jid) => mex({ jid }, 'FETCH_USER_PICTURE', 'xwa2_fetch_user_picture_info'),
        setProfilePictureMex: (image, type = 'image') => mex({ input: { image, type } }, 'PROFILE_PICTURE_MUT', 'xwa2_profile_picture_mutation'),
        accountLogin: phoneMex('ACCOUNT_LOGIN', 'xwa2_account_login'),
        accountLogout: (phone_number, enabled_biometric = false) => mex({ input: { phone_number, enabled_biometric } }, 'ACCOUNT_LOGOUT', 'xwa2_account_logout'),
        addMultiAccountLink: phoneMex('ADD_MULTI_ACCOUNT', 'xwa2_add_multi_account_link'),
        revokeMultiAccount: (account_jid) => mex({ account_jid }, 'MULTI_ACCOUNT_REVOKE', 'xwa2_multi_account_revoke'),
        addTrustedDevice: (device_id, device_name) => mex({ device_id, device_name }, 'ADD_TRUSTED_DEVICE', 'xwa2_add_trusted_device'),
        getTrustedDevices: () => mex({}, 'GET_TRUSTED_DEVICES', 'xwa2_get_trusted_devices'),
        untrustTrustedDevice: (device_id, reason = 'USER_INITIATED') => mex({ device_id, reason }, 'UNTRUST_DEVICE', 'xwa2_untrust_trusted_device'),
        deleteTrustedDevice: (device_id) => mex({ device_id }, 'DELETE_TRUSTED_DEVICE', 'xwa2_delete_trusted_device'),
        fetchMobileConfig: (api_version = 0, ep_refresh_id = 0, flags = '') => mex({ api_version, ep_refresh_id, flags }, 'MOBILE_CONFIG_FETCH', 'xwa2_mobile_config_fetch'),
        notifyPushName: (group_jid, participants) => mex({ input: { group_jid, participants: participants.map(({ jid, pushName }) => ({ jid, push_name: pushName })) } }, 'NOTIFY_PUSH_NAME', 'xwa2_notify_push_name'),
        contactIntegrityQuery: (jids, use_case = 'START_CHAT_CONTEXT') => mex({ users: usersOf(jids), use_case }, 'CONTACT_INTEGRITY', 'xwa2_fetch_wa_users'),
        bizIntegrityQuery: (jids) => mex({ users: usersOf(jids) }, 'BIZ_INTEGRITY', 'xwa2_fetch_wa_users'),
        linkedProfilesSet: (profiles) => mex({ profiles: profiles.map(p => ({ type: p.type, ...(p.vid ? { vid: p.vid } : p.username ? { username: p.username } : {}) })) }, 'LINKED_PROFILES_SET', 'xwa2_linked_profiles_set'),
        linkedProfilesRemove: (types) => mex({ profiles: types.map(type => ({ type })) }, 'LINKED_PROFILES_REMOVE', 'xwa2_linked_profiles_remove'),
        linkedProfilesUpdate: (profiles) => mex({ profiles: profiles.map(({ type, showOnProfile }) => ({ type, show_on_profile: showOnProfile })) }, 'LINKED_PROFILES_UPDATE', 'xwa2_linked_profiles_update'),
        migrateBlocklistLid: (jids, dhash = '', dirty_ack = true) => mex({ input: { blocklist: usersOf(jids), dhash, dirty_ack } }, 'MIGRATE_BLOCKLIST_LID', 'xwa2_migrate_blocklist_lid'),
        qrCodeScan: (qr_data) => mex({ qr_data }, 'QR_CODE_SCAN', 'xwa2_qr_code_scan')
    }
    // ─── App state ───
    const getAppStateSyncKey = async (keyId) => (await authState.keys.get('app-state-sync-key', [keyId]))[keyId]
    const cleanDirtyBits = async (type, fromTimestamp) => {
        logger.info({ fromTimestamp }, 'clean dirty bits ' + type)
        await sendNode({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'urn:xmpp:whatsapp:dirty', id: generateMessageTag() }, content: [{ tag: 'clean', attrs: { type, ...(fromTimestamp ? { timestamp: fromTimestamp.toString() } : {}) } }] })
    }
    const applyMutations = (mutationMap, isInitialSync) => {
        const options = isInitialSync ? { accountSettings: authState.creds.accountSettings } : undefined
        for (const mutation of Object.values(mutationMap)) processSyncAction(mutation, ev, authState.creds.me, options, logger)
    }
    const resyncCollection = ev.createBufferedFunction(async (name, isInitialSync) => {
        const keyCache = new Map()
        const getCachedKey = async (keyId) => {
            if (!keyCache.has(keyId)) keyCache.set(keyId, await getAppStateSyncKey(keyId))
            return keyCache.get(keyId)
        }
        const mutations = {}
        const missingKeyIds = new Set()
        await authState.keys.transaction(async () => {
            let initialVersion, attempts = 0, forceSnapshot = false
            while (true) {
                const saved = (await authState.keys.get('app-state-sync-version', [name]))[name]
                let state = saved ? ensureLTHashStateVersion(saved) : newLTHashState()
                if (saved) initialVersion ??= state.version
                logger.info(`resyncing ${name} from v${state.version}${forceSnapshot ? ' (forcing snapshot)' : ''}`)
                const returnSnapshot = (forceSnapshot || !state.version).toString()
                forceSnapshot = false
                const result = await iq('w:sync:app:state', 'set', [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name, version: state.version.toString(), return_snapshot: returnSnapshot } }] }])
                const data = (await extractSyncdPatches(result, { ...config.options, host: sock.getMediaHost() }))[name]
                if (!data) { logger.warn({ name }, 'server returned no data for collection'); return }
                const { patches, hasMorePatches, snapshot } = data
                try {
                    if (snapshot) {
                        const decoded = await decodeSyncdSnapshot(name, snapshot, getCachedKey, initialVersion, appStateMacVerification.snapshot, logger)
                        state = decoded.state
                        Object.assign(mutations, decoded.mutationMap)
                        await authState.keys.set({ 'app-state-sync-version': { [name]: state } })
                        logger.info(`restored ${name} from snapshot to v${state.version}`)
                    }
                    if (patches.length) {
                        const decoded = await decodePatches(name, patches, state, getCachedKey, { ...config.options, host: sock.getMediaHost() }, initialVersion, logger, appStateMacVerification.patch)
                        state = decoded.state
                        initialVersion = state.version
                        Object.assign(mutations, decoded.mutationMap)
                        await authState.keys.set({ 'app-state-sync-version': { [name]: state } })
                        logger.info(`synced ${name} to v${state.version}`)
                    }
                    if (!hasMorePatches) return
                    logger.info(`${name} has more patches...`)
                } catch (error) {
                    attempts++
                    const isMissingKey = isMissingKeyError(error)
                    const missingId = isMissingKey && /key "([^"]+)"/.exec(error.message)?.[1]
                    if (missingId) missingKeyIds.add(missingId)
                    const logData = { name, attempts, version: state.version, statusCode: error.output?.statusCode, errorType: error.name, error: error.stack }
                    if (isMissingKey && attempts >= MAX_SYNC_ATTEMPTS) {
                        logger.warn(logData, `${name} parked on missing key`)
                        blockedCollections.add(name)
                        if (missingId) missingAppStateKeys.set(name, missingId)
                        appStateResyncCooldown.set(name, Date.now() + APP_STATE_RESYNC_COOLDOWN_MS)
                        return
                    }
                    if (!isMissingKey && isAppStateSyncIrrecoverable(error, attempts)) {
                        logger.warn(logData, `failed to sync ${name}, giving up`)
                        return
                    }
                    logger.info(logData, `failed to sync ${name}, retrying with snapshot`)
                    forceSnapshot = true
                }
            }
        }, 'app-state')
        if (missingKeyIds.size) ev.emit('app-state.missing-key', { keyIds: [...missingKeyIds] })
        applyMutations(mutations, isInitialSync)
    })
    // one transaction per collection, so each version is saved as soon as it syncs
    const resyncAppState = async (collections, isInitialSync) => {
        const due = collections.filter(name => (appStateResyncCooldown.get(name) || 0) <= Date.now())
        if (!due.length) return
        for (const name of due) missingAppStateKeys.delete(name)
        // nothing can be decoded without our own key, so park everything once
        const ownKeyId = authState.creds.myAppStateKeyId
        if (ownKeyId && !(await getAppStateSyncKey(ownKeyId))) {
            for (const name of due) {
                blockedCollections.add(name)
                missingAppStateKeys.set(name, ownKeyId)
            }
            ev.emit('app-state.missing-key', { keyIds: [ownKeyId] })
            return
        }
        for (const name of due) await resyncCollection(name, isInitialSync)
    }
    const waitForAppStateKeys = async (keyIds, timeoutMs = Infinity) => {
        const deadline = Date.now() + timeoutMs
        let askAgainAt = 0
        while (true) {
            const missing = []
            for (const id of keyIds) if (!(await getAppStateSyncKey(id))) missing.push(id)
            if (!missing.length) return
            if (!ws.isOpen) throw new Boom('Connection closed while waiting for app state key', { statusCode: 428 })
            if (Date.now() >= deadline) throw new Boom(`Phone did not share app state key(s): ${missing.join(', ')}`, { statusCode: 408 })
            if (Date.now() >= askAgainAt) {
                if (askAgainAt) logger.warn({ keyIds: missing }, 'still waiting for the phone to share app state keys')
                ev.emit('app-state.missing-key', { keyIds: missing })
                askAgainAt = Date.now() + APP_STATE_KEY_REASK_MS
            }
            await delay(500)
        }
    }
    // never call this while holding a key store transaction
    const syncAppState = async (collections, isInitialSync, timeoutMs) => {
        let pending = collections
        let rounds = 0
        while (pending.length) {
            for (const name of pending) appStateResyncCooldown.delete(name)
            await resyncAppState(pending, isInitialSync)
            pending = pending.filter(name => missingAppStateKeys.has(name))
            if (!pending.length) return
            await waitForAppStateKeys([...new Set(pending.map(name => missingAppStateKeys.get(name)))], timeoutMs)
            if (++rounds >= 5) throw new Boom(`App state still not decodable for: ${pending.join(', ')}`, { statusCode: 409 })
            await delay(1000)
            // the creds.update listener may have picked some up meanwhile
            pending = pending.filter(name => missingAppStateKeys.has(name))
        }
    }
    const resyncBlocked = () => {
        const collections = [...blockedCollections]
        blockedCollections.clear()
        for (const name of collections) appStateResyncCooldown.delete(name)
        logger.info({ collections }, 'app state key arrived, re-syncing blocked collections')
        resyncAppState(collections, false).catch(report('blocked collections resync'))
    }
    const appPatch = async (patchCreate) => {
        const name = patchCreate.type
        const keyId = authState.creds.myAppStateKeyId
        if (!keyId) throw new Boom('App state key not present!', { statusCode: 400 })
        await waitForAppStateKeys([keyId], APP_PATCH_KEY_TIMEOUT_MS)
        await syncAppState([name], false, APP_PATCH_KEY_TIMEOUT_MS)
        let initial, encoded
        await appStatePatchMutex.mutex(() => authState.keys.transaction(async () => {
            logger.debug({ patch: patchCreate }, 'applying app patch')
            appStateResyncCooldown.delete(name)
            await resyncAppState([name], false)
            if (appStateResyncCooldown.has(name)) throw new Boom(`${name} isn't synced yet, try again shortly`, { statusCode: 409 })
            const saved = (await authState.keys.get('app-state-sync-version', [name]))[name]
            initial = saved ? ensureLTHashStateVersion(saved) : newLTHashState()
            encoded = await encodeSyncdPatch(patchCreate, keyId, initial, getAppStateSyncKey)
            const { patch, state } = encoded
            const res = await iq('w:sync:app:state', 'set', [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name, version: (state.version - 1).toString(), return_snapshot: 'false' }, content: [{ tag: 'patch', attrs: {}, content: proto.SyncdPatch.encode(patch).finish() }] }] }])
            if (!res) throw new Boom('Timed out sending app state patch', { statusCode: 408 })
            await authState.keys.set({ 'app-state-sync-version': { [name]: state } })
        }, 'app-state'))
        if (config.emitOwnEvents) {
            const { mutationMap } = await decodePatches(name, [{ ...encoded.patch, version: { version: encoded.state.version } }], initial, getAppStateSyncKey, config.options, undefined, logger)
            applyMutations(mutationMap, false)
        }
    }
    // ─── Chat modification ───
    const chatModify = (mod, jid) => appPatch(chatModificationToAppPatch(mod, jid))
    const chatActions = {
        updateProfileName: (name) => chatModify({ pushNameSetting: name }, ''),
        updateDisableLinkPreviewsPrivacy: (isPreviewsDisabled) => chatModify({ disableLinkPreviews: { isPreviewsDisabled } }, ''),
        star: (jid, messages, star) => chatModify({ star: { messages, star } }, jid),
        addOrEditContact: (jid, contact) => chatModify({ contact }, jid),
        removeContact: (jid) => chatModify({ contact: null }, jid),
        addLabel: (jid, labels) => chatModify({ addLabel: { ...labels } }, jid),
        addChatLabel: (jid, labelId) => chatModify({ addChatLabel: { labelId } }, jid),
        removeChatLabel: (jid, labelId) => chatModify({ removeChatLabel: { labelId } }, jid),
        addMessageLabel: (jid, messageId, labelId) => chatModify({ addMessageLabel: { messageId, labelId } }, jid),
        removeMessageLabel: (jid, messageId, labelId) => chatModify({ removeMessageLabel: { messageId, labelId } }, jid),
        addOrEditQuickReply: (quickReply) => chatModify({ quickReply }, ''),
        removeQuickReply: (timestamp) => chatModify({ quickReply: { timestamp, deleted: true } }, '')
    }
    // ─── Presence ───
    const sendPresenceUpdate = async (type, toJid) => {
        const { me } = authState.creds
        if (type === 'available' || type === 'unavailable') {
            if (!me.name) { logger.warn('no name present, ignoring presence update request...'); return }
            const isOnline = type === 'available'
            ev.emit('connection.update', { isOnline })
            if (isOnline) void sendUnifiedSession()
            await sendNode({ tag: 'presence', attrs: { name: me.name.replace(/@/g, ''), type } })
            return
        }
        const isRecording = type === 'recording'
        const from = jidDecode(toJid).server === 'lid' ? me.lid : me.id
        await sendNode({ tag: 'chatstate', attrs: { from, to: toJid }, content: [{ tag: isRecording ? 'composing' : type, attrs: isRecording ? { media: 'audio' } : {} }] })
    }
    const presenceSubscribe = async (toJid) => {
        const jid = jidNormalizedUser(toJid)
        const content = isPnUser(jid) || isLidUser(jid) ? await buildTcTokenFromJid({ authState, jid, getLIDForPN }) : undefined
        return sendNode({ tag: 'presence', attrs: { to: toJid, id: generateMessageTag(), type: 'subscribe' }, content })
    }
    const handlePresenceUpdate = ({ tag, attrs, content }) => {
        const jid = attrs.from
        if (shouldIgnoreJid(jid) && jid !== S_WHATSAPP_NET) return
        let presence
        if (tag === 'presence') {
            presence = { lastKnownPresence: attrs.type === 'unavailable' ? 'unavailable' : 'available', lastSeen: attrs.last && attrs.last !== 'deny' ? +attrs.last : undefined, groupOnlineCount: attrs.count ? +attrs.count : undefined }
        } else if (Array.isArray(content)) {
            const [child] = content
            const type = child.attrs?.media === 'audio' ? 'recording' : child.tag === 'paused' ? 'available' : child.tag
            presence = { lastKnownPresence: type }
        } else {
            return logger.error({ tag, attrs, content }, 'recv invalid presence node')
        }
        ev.emit('presence.update', { id: jid, presences: { [attrs.participant || jid]: presence } })
    }
    // ─── Calls & init ───
    const createCallLink = async (type, event, timeoutMs) => {
        const result = await query({ tag: 'call', attrs: { id: generateMessageTag(), to: '@call' }, content: [{ tag: 'link_create', attrs: { media: type }, content: event ? [{ tag: 'event', attrs: { start_time: String(event.startTime) } }] : undefined }] }, timeoutMs)
        return getBinaryNodeChild(result, 'link_create')?.attrs?.token
    }
    const fetchProps = async () => {
        const { lastPropHash } = authState.creds
        const result = await iq('abt', 'get', [{ tag: 'props', attrs: { protocol: '1', ...(lastPropHash ? { hash: lastPropHash } : {}) } }])
        const node = getBinaryNodeChild(result, 'props')
        let props = {}
        if (node) {
            if (node.attrs?.hash) {
                authState.creds.lastPropHash = node.attrs.hash
                ev.emit('creds.update', authState.creds)
            }
            props = reduceBinaryNodeToDictionary(node, 'prop')
        }
        const apply = (key, id, alias) => {
            const value = props[id] ?? props[alias]
            if (value !== undefined) serverProps[key] = value === 'true' || value === '1'
        }
        apply('privacyTokenOn1to1', '10518', 'privacy_token_sending_on_all_1_on_1_messages')
        apply('profilePicPrivacyToken', '9666', 'profile_scraping_privacy_token_in_photo_iq')
        apply('lidTrustedTokenIssueToLid', '14303', 'lid_trusted_token_issue_to_lid')
        logger.debug({ serverProps }, 'fetched props')
        return props
    }
    // ─── Sync lifecycle ───
    const clearHistoryTimer = () => {
        clearTimeout(historySyncPausedTimeout)
        historySyncPausedTimeout = undefined
    }
    const clearAwaitingTimer = () => {
        clearTimeout(awaitingSyncTimeout)
        awaitingSyncTimeout = undefined
    }
    const bumpSyncCounter = () => ev.emit('creds.update', { accountSyncCounter: (authState.creds.accountSyncCounter || 0) + 1 })
    const goOnline = (reason, deferFlush = false) => {
        logger.info(`${reason}. Transitioning to Online.`)
        syncState = SyncState.Online
        if (deferFlush) setTimeout(() => ev.flush(), 0)
        else ev.flush()
    }
    const completeHistory = (syncType, status = 'complete') => ev.emit('messaging-history.status', { syncType, status, explicit: status === 'complete' })
    const trackHistory = ({ syncType, progress }) => {
        const { INITIAL_BOOTSTRAP, RECENT } = proto.HistorySync.HistorySyncType
        if (syncType === INITIAL_BOOTSTRAP && !historySyncStatus.initialBootstrapComplete) {
            historySyncStatus.initialBootstrapComplete = true
            completeHistory(syncType)
        }
        if (syncType !== RECENT || historySyncStatus.recentSyncComplete) return
        clearHistoryTimer()
        if (progress === 100) {
            historySyncStatus.recentSyncComplete = true
            completeHistory(syncType)
            return
        }
        historySyncPausedTimeout = setTimeout(() => {
            historySyncStatus.recentSyncComplete = true
            historySyncPausedTimeout = undefined
            completeHistory(RECENT, 'paused')
        }, HISTORY_SYNC_PAUSED_TIMEOUT_MS)
    }
    const doAppStateSync = async () => {
        if (syncState !== SyncState.Syncing) return
        blockedCollections.clear()
        logger.info('Doing app state sync')
        await resyncAppState(ALL_WA_PATCH_NAMES, true)
        // not awaited: we're inside message processing, and the key arrives as a message
        const parked = ALL_WA_PATCH_NAMES.filter(name => missingAppStateKeys.has(name))
        if (parked.length) syncAppState(parked, true).catch(report('parked app state sync'))
        goOnline('App state sync complete')
        bumpSyncCounter()
    }
    const upsertMessage = ev.createBufferedFunction(async (msg, type) => {
        const flow = parseNativeFlowResponse(normalizeMessageContent(msg.message))
        if (flow) msg.flowReply = { name: flow.name, answers: parseA2UIFormAnswers(flow.paramsJson) }
        ev.emit('messages.upsert', { messages: [msg], type })
        const username = msg.key.participantUsername || (msg.key.fromMe ? undefined : msg.key.remoteJidUsername)
        if (username) {
            const { participant, participantAlt, remoteJid, remoteJidAlt } = msg.key
            const id = (participant ? [participant, participantAlt] : [remoteJid, remoteJidAlt]).find(isLidUser)
            if (id) ev.emit('contacts.update', [{ id, username }])
        }
        if (msg.pushName) {
            const { me } = authState.creds
            const { fromMe, participant, remoteJid } = msg.key
            if (!fromMe) ev.emit('contacts.update', [{ id: jidNormalizedUser(participant || remoteJid), notify: msg.pushName, verifiedName: msg.verifiedBizName }])
            else if (me?.name !== msg.pushName) ev.emit('creds.update', { me: { ...me, name: msg.pushName } })
        }
        const historyMsg = getHistoryMsg(msg.message)
        const shouldProcessHistoryMsg = !!historyMsg?.mediaKey?.length && shouldSyncHistoryMessage(historyMsg) && PROCESSABLE_HISTORY_TYPES.includes(historyMsg.syncType)
        if (shouldProcessHistoryMsg) trackHistory(historyMsg)
        if (historyMsg && syncState === SyncState.AwaitingInitialSync) {
            clearAwaitingTimer()
            if (shouldProcessHistoryMsg) {
                syncState = SyncState.Syncing
                logger.info('Transitioned to Syncing state')
            } else goOnline('History sync skipped')
        }
        await Promise.all([
            shouldProcessHistoryMsg ? doAppStateSync() : undefined,
            processMessage(msg, { signalRepository, shouldProcessHistoryMsg, placeholderResendCache, ev, creds: authState.creds, keyStore: authState.keys, logger, options: { ...config.options, host: sock.getMediaHost() }, getMessage })
        ])
        if (!msg.message?.protocolMessage?.appStateSyncKeyShare) return
        if (blockedCollections.size) resyncBlocked()
        else await doAppStateSync()
    })
    const syncMissingCollections = async () => {
        const keyId = authState.creds.myAppStateKeyId
        if (keyId) await waitForAppStateKeys([keyId])
        const saved = await authState.keys.get('app-state-sync-version', ALL_WA_PATCH_NAMES)
        const missing = ALL_WA_PATCH_NAMES.filter(name => !saved[name])
        if (missing.length) await syncAppState(missing, false)
    }
    // ─── Listeners ───
    ws.on('CB:presence', handlePresenceUpdate)
    ws.on('CB:chatstate', handlePresenceUpdate)
    ws.on('CB:ib,,dirty', async (node) => {
        const { attrs } = getBinaryNodeChild(node, 'dirty')
        if (attrs.type === 'groups') return
        if (attrs.type !== 'account_sync') return logger.info({ node }, 'received unknown sync')
        if (!attrs.timestamp) return
        const { lastAccountSyncTimestamp } = authState.creds
        if (lastAccountSyncTimestamp) await cleanDirtyBits('account_sync', lastAccountSyncTimestamp)
        ev.emit('creds.update', { lastAccountSyncTimestamp: +attrs.timestamp })
    })
    ev.on('connection.update', ({ connection, receivedPendingNotifications }) => {
        if (connection === 'close') {
            blockedCollections.clear()
            clearHistoryTimer()
        }
        if (connection === 'open') {
            if (fireInitQueries) Promise.all([fetchProps(), fetchBlocklist(), fetchPrivacySettings()]).catch(report('init queries'))
            sendPresenceUpdate(markOnlineOnConnect ? 'available' : 'unavailable').catch(report('presence update requests'))
        }
        if (!receivedPendingNotifications || syncState !== SyncState.Connecting) return
        historySyncStatus.initialBootstrapComplete = false
        historySyncStatus.recentSyncComplete = false
        clearHistoryTimer()
        syncState = SyncState.AwaitingInitialSync
        logger.info('Connection is now AwaitingInitialSync, buffering events')
        ev.buffer()
        const willSyncHistory = shouldSyncHistoryMessage(proto.Message.HistorySyncNotification.create({ syncType: proto.HistorySync.HistorySyncType.RECENT }))
        const hasSynced = authState.creds.accountSyncCounter > 0
        if (!willSyncHistory || hasSynced) {
            setTimeout(() => syncMissingCollections().catch(report('missing app state sync')), 0)
            return goOnline(hasSynced ? 'Reconnection with existing sync data' : 'History sync is disabled by config', true)
        }
        logger.info('First connection, awaiting history sync notification')
        clearAwaitingTimer()
        awaitingSyncTimeout = setTimeout(() => {
            if (syncState !== SyncState.AwaitingInitialSync) return
            goOnline('Timed out awaiting initial sync')
            bumpSyncCounter()
        }, INITIAL_SYNC_TIMEOUT_MS)
    })
    ev.on('creds.update', ({ myAppStateKeyId }) => {
        if (!myAppStateKeyId || !blockedCollections.size) return
        if (syncState === SyncState.Syncing) blockedCollections.clear()
        else resyncBlocked()
    })
    ev.on('lid-mapping.update', async ({ lid, pn }) => {
        try {
            await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }])
        } catch (error) {
            logger.warn({ lid, pn, error }, 'Failed to store LID-PN mapping')
        }
    })
    registerSocketEndHandler(() => {
        clearAwaitingTimer()
        clearHistoryTimer()
        for (const cache of ownedCaches) cache.close?.()
        syncState = SyncState.Connecting
        privacySettings = undefined
    })
    const saveUsernames = async contacts => {
        for (const contact of contacts) {
            if (contact.username === undefined) continue
            const lid = [contact.id, contact.lid].find(isLidUser)
            if (lid) await signalRepository.usernameMapping.store(lid, contact.username).catch(error => logger.warn({ error }, 'failed to store username'))
        }
    }
    ev.on('contacts.upsert', saveUsernames)
    ev.on('contacts.update', saveUsernames)

    return {
        ...sock,
        getUsernameForLID: signalRepository.usernameMapping.getUsernameForLID,
        getLIDForUsername: signalRepository.usernameMapping.getLIDForUsername,
        ...mexQueries,
        ...chatActions,
        serverProps,
        processingMutex,
        messageMutex,
        receiptMutex,
        appStatePatchMutex,
        notificationMutex,
        placeholderResendCache,
        createCallLink,
        getBotListV2,
        upsertMessage,
        appPatch,
        chatModify,
        resyncAppState,
        cleanDirtyBits,
        sendPresenceUpdate,
        presenceSubscribe,
        onWhatsApp,
        getBusinessProfile,
        fetchStatus,
        fetchDisappearingDuration,
        profilePictureUrl,
        updateProfilePicture,
        removeProfilePicture,
        updateProfileStatus,
        fetchBlocklist,
        updateBlockStatus,
        fetchPrivacySettings,
        updateDefaultDisappearingMode,
        updateMessagesPrivacy: privacySetter('messages'),
        updateCallPrivacy: privacySetter('calladd'),
        updateLastSeenPrivacy: privacySetter('last'),
        updateOnlinePrivacy: privacySetter('online'),
        updateProfilePicturePrivacy: privacySetter('profile'),
        updateStatusPrivacy: privacySetter('status'),
        updateReadReceiptsPrivacy: privacySetter('readreceipts'),
        updateGroupsAddPrivacy: privacySetter('groupadd')
    }
}
export const checkStatusWA = async (phoneNumber) => {
    if (!phoneNumber) throw new Error('Please provide a phone number')
    const bare = phoneNumber.split('@')[0].split(':')[0]
    const number = bare.startsWith('+') ? bare : '+' + bare
    const { parsePhoneNumberWithError } = await import('libphonenumber-js')
    const { countryCallingCode, nationalNumber } = parsePhoneNumberWithError(number)
    const { mobileRegisterExists, getBanDetails } = await import('./registration.js')
    const { initAuthCreds } = await import('../Utils/index.js')
    const build = (status, isBanned = false, isNeedOfficialWa = false, banInfo = null) => ({ number, status, isBanned, isNeedOfficialWa, banInfo })
    try {
        await mobileRegisterExists({ ...initAuthCreds(), phoneNumberCountryCode: countryCallingCode, phoneNumberNationalNumber: nationalNumber })
        return build('active')
    } catch (err) {
        if (err?.appeal_token) {
            const details = await getBanDetails(err.appeal_token)
            const appealStatus = details?.status || null
            const banType = appealStatus === 'BANNED' ? 'permanent' : 'temporary'
            const toIso = (seconds) => seconds ? new Date(seconds * 1000).toISOString() : null
            return build('banned', true, false, {
                banType,
                violationType: err.violation_type || null,
                violationReason: err.violation_type ? `Type ${err.violation_type}` : 'Unknown',
                canAppeal: banType !== 'permanent',
                appealToken: err.appeal_token,
                banTime: details?.ban_time || null,
                banDate: toIso(details?.ban_time),
                appealStatus,
                appealCreatedAt: toIso(details?.appeal_creation_time)
            })
        }
        if (err?.custom_block_screen) return build('blocked', false, true)
        if (err?.reason === 'incorrect') return build('active')
        if (err?.reason === 'temporarily_unavailable') return build('rate_limited')
        return build('error')
    }
}