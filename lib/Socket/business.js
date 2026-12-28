import { promises as fs } from 'fs'
import { parseCatalogNode, getRawMediaUploadData, parseCollectionsNode, parseOrderDetailsNode, parseProductNode, toProductNode, uploadingNecessaryImagesOfProduct } from '../Utils/index.js'
import { jidNormalizedUser, S_WHATSAPP_NET, getBinaryNodeChild } from '../WABinary/index.js'
import { makeMessagesRecvSocket } from './messages-recv.js'
import { makeBusinessGraphQLClient, CatalogQueryIds, parseCatalogGraphQL, parseCollectionsGraphQL, parseProductGraphQL, toProductGraphQLInput } from './business-graphql.js'

export const makeBusinessSocket = (config) => {
    const sock = makeMessagesRecvSocket(config)
    const { authState, query, waUploadToServer, ws } = sock

    const graphql = makeBusinessGraphQLClient({ query, ws, getMeId: () => authState.creds.me?.id, logger: config.logger, config })
    const myCatalogJid = () => jidNormalizedUser(authState.creds.me?.lid || authState.creds.me?.id)
    const isOwnCatalog = jid => !jid || [authState.creds.me?.id, authState.creds.me?.lid].some(j => j && jidNormalizedUser(j) === jidNormalizedUser(jid))
    const imageSize = { width: '100', height: '100' }
    const savedProduct = product => {
        if (!product?.id) throw new Error('catalog change returned no product')
        return parseProductGraphQL(product)
    }

    const updateBussinesProfile = async (args) => {
        const node = []
        for (const key of ['address', 'email', 'description']) {
            if (args[key]) node.push({ tag: key, attrs: {}, content: args[key] })
        }
        if (args.websites) {
            node.push(...args.websites.map(website => ({ tag: 'website', attrs: {}, content: website })))
        }
        if (args.hours) {
            node.push({
                tag: 'business_hours',
                attrs: { timezone: args.hours.timezone },
                content: args.hours.days.map(cfg => {
                    const base = { tag: 'business_hours_config', attrs: { day_of_week: cfg.day, mode: cfg.mode } }
                    if (cfg.mode === 'specific_hours') {
                        return { ...base, attrs: { ...base.attrs, open_time: cfg.openTimeInMinutes, close_time: cfg.closeTimeInMinutes } }
                    }
                    return base
                })
            })
        }
        return query({
            tag: 'iq',
            attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'w:biz' },
            content: [{ tag: 'business_profile', attrs: { v: '3', mutation_type: 'delta' }, content: node }]
        })
    }

    const updateCoverPhoto = async (photo) => {
        const { fileSha256, filePath } = await getRawMediaUploadData(photo, 'biz-cover-photo')
        try {
            const { meta_hmac, fbid, ts } = await waUploadToServer(filePath, {
                fileEncSha256B64: fileSha256.toString('base64'),
                mediaType: 'biz-cover-photo'
            })
            await query({
                tag: 'iq',
                attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'w:biz' },
                content: [{ tag: 'business_profile', attrs: { v: '3', mutation_type: 'delta' }, content: [{ tag: 'cover_photo', attrs: { id: String(fbid), op: 'update', token: meta_hmac, ts: String(ts) } }] }]
            })
            return fbid
        } finally { await fs.unlink(filePath).catch(() => { }) }
    }

    const removeCoverPhoto = async (id) =>
        query({
            tag: 'iq',
            attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'w:biz' },
            content: [{ tag: 'business_profile', attrs: { v: '3', mutation_type: 'delta' }, content: [{ tag: 'cover_photo', attrs: { op: 'delete', id } }] }]
        })

    const getCatalog = async ({ jid, limit, cursor } = {}) => {
        const request = { ...imageSize, limit: String(limit || 10), ...(cursor ? { after: cursor } : {}) }
        if (isOwnCatalog(jid)) {
            const res = await graphql.executeCatalogOwnerQuery(CatalogQueryIds.CATALOG_FETCH_OWN, { product_catalog: { ...request, jid: myCatalogJid(), allow_shop_source: false }, platform: 'WEB' })
            return parseCatalogGraphQL(res.xfb_whatsapp_catalog ?? null)
        }
        const res = await graphql.executeCatalogQuery(CatalogQueryIds.CATALOG, { product_catalog: { ...request, jid: jidNormalizedUser(jid), allow_shop_source: 'ALLOWSHOPSOURCE_FALSE' } })
        return parseCatalogGraphQL(res.xwa_product_catalog_get_product_catalog ?? null)
    }

    const getCollections = async (jid, limit = 51) => {
        const request = { ...imageSize, collection_limit: String(limit), item_limit: String(limit) }
        try {
            if (isOwnCatalog(jid)) {
                const res = await graphql.executeCatalogOwnerQuery(CatalogQueryIds.CATALOG_COLLECTIONS_FETCH_OWN, { collections: { ...request, biz_jid: myCatalogJid() } })
                return parseCollectionsGraphQL(res.xfb_whatsapp_catalog_collections ?? null)
            }
            const res = await graphql.executeCatalogQuery(CatalogQueryIds.CATALOG_COLLECTIONS, { collections: { ...request, biz_jid: jidNormalizedUser(jid) } })
            return parseCollectionsGraphQL(res.xwa_product_catalog_get_collections ?? null)
        } catch (error) {
            const errors = error?.data?.errors
            if (errors?.length && errors.every(err => err.code === 2498052)) return { collections: [] }
            throw error
        }
    }

    const getOrderDetails = async (orderId, tokenBase64) => {
        const result = await query({
            tag: 'iq',
            attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'fb:thrift_iq', smax_id: '5' },
            content: [{
                tag: 'order',
                attrs: { op: 'get', id: orderId },
                content: [
                    { tag: 'image_dimensions', attrs: {}, content: [{ tag: 'width', attrs: {}, content: Buffer.from('100') }, { tag: 'height', attrs: {}, content: Buffer.from('100') }] },
                    { tag: 'token', attrs: {}, content: Buffer.from(tokenBase64) }
                ]
            }]
        })
        return parseOrderDetailsNode(result)
    }

    const productUpdate = async (productId, update) => {
        update = await uploadingNecessaryImagesOfProduct(update, waUploadToServer)
        const res = await graphql.executeCatalogMutation(CatalogQueryIds.CATALOG_EDIT_PRODUCT, { product: { biz_jid: myCatalogJid(), product_id: productId, ...imageSize, product_info: toProductGraphQLInput(update) } })
        return savedProduct(res.xfb_whatsapp_catalog_edit_product?.product)
    }

    const productCreate = async (create) => {
        create.isHidden = !!create.isHidden
        create = await uploadingNecessaryImagesOfProduct(create, waUploadToServer)
        const res = await graphql.executeCatalogMutation(CatalogQueryIds.CATALOG_ADD_PRODUCT, { product: { biz_jid: myCatalogJid(), ...imageSize, product_info: toProductGraphQLInput(create) } })
        return savedProduct(res.xfb_whatsapp_catalog_add_product?.product)
    }

    const productDelete = async (productIds) => {
        const res = await graphql.executeCatalogMutation(CatalogQueryIds.CATALOG_DELETE_PRODUCT, { biz_jid: myCatalogJid(), product_ids: productIds })
        const deleted = res.xfb_whatsapp_catalog_delete_product?.deleted_count
        if (typeof deleted !== 'number') throw new Error('catalog delete returned no count')
        return { deleted }
    }

    return {
        ...sock,
        logger: config.logger,
        getOrderDetails,
        getCatalog,
        getCollections,
        productCreate,
        productDelete,
        productUpdate,
        updateBussinesProfile,
        updateCoverPhoto,
        removeCoverPhoto
    }
}