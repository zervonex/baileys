import { Boom } from "@hapi/boom";
import got from "got";
import { DEFAULT_ORIGIN, FACEBOOK_GRAPHQL_ENDPOINT, WHATSAPP_CATALOG_GRAPHQL_ENDPOINT, WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN, CatalogQueryIds } from "../Defaults/index.js";
import { getBinaryNodeChild, jidDecode, S_WHATSAPP_NET } from "../WABinary/index.js";
const postJson = (url, options) => got.post(url, { ...options, throwHttpErrors: false, timeout: { request: 6e4 }, retry: { limit: 0 } });
const NONCE_TIMEOUT_MS = 3e4;
const INVALID_ACCESS_TOKEN = 190;
const GENERIC_FAILURE = 400;
const isFacebookGraphQLAuthError = (error) => {
    if (!(error instanceof Boom) || !error.data) {
        return false;
    }
    const { httpStatus, errors } = error.data;
    if (httpStatus === 401 || httpStatus === 403) {
        return true;
    }
    return !!errors?.some((err) => err.code === INVALID_ACCESS_TOKEN || err.code === GENERIC_FAILURE);
};
const makeSilentNonceRequest = () => ({
    tag: "iq",
    attrs: { to: S_WHATSAPP_NET, type: "get", xmlns: "fb:thrift_iq", smax_id: "118" }
});
const makeAccessTokenRequest = (nonce) => ({
    tag: "iq",
    attrs: { to: S_WHATSAPP_NET, type: "get", xmlns: "fb:thrift_iq", smax_id: "104" },
    content: [{ tag: "parameters", attrs: {}, content: [{ tag: "code", attrs: {}, content: nonce }] }]
});
const nodeText = (node) => {
    const content = node?.content;
    if (typeof content === "string") {
        return content;
    }
    return content instanceof Uint8Array ? Buffer.from(content).toString("utf-8") : void 0;
};
const parseAccessTokenResponse = (node) => {
    const token = nodeText(getBinaryNodeChild(node, "access_token"));
    const actorId = getBinaryNodeChild(node, "business_person")?.attrs.id;
    if (!token || !actorId) {
        throw new Boom("Business access token response is missing access_token or business_person", { statusCode: 500 });
    }
    return { token, actorId };
};
const makeBusinessGraphQLClient = ({ query, ws, getMeId, logger, config, send = postJson }) => {
    let cachedToken;
    let pendingToken;
    let nonceWaiter;
    ws.on("CB:notification,type:business,wa_ad_account_nonce", (node) => {
        const nonce = nodeText(getBinaryNodeChild(node, "wa_ad_account_nonce"));
        if (!nonce) {
            return;
        }
        if (!nonceWaiter) {
            logger.debug("received a business token nonce without asking for it");
            return;
        }
        nonceWaiter(nonce);
        nonceWaiter = void 0;
    });
    const fetchNonce = async () => {
        let timer;
        const pushed = new Promise((resolve, reject) => {
            nonceWaiter = resolve;
            timer = setTimeout(
                () => reject(new Boom("Timed out waiting for the business token nonce", { statusCode: 408 })),
                NONCE_TIMEOUT_MS
            );
        });
        pushed.catch(() => {
        });
        try {
            const result = await query(makeSilentNonceRequest());
            const status = getBinaryNodeChild(result, "result")?.attrs.status;
            if (status === "RecoveryRequired") {
                throw new Boom("Business access token recovery is required on the primary device", {
                    statusCode: 403,
                    data: { email: getBinaryNodeChild(result, "result")?.attrs.email }
                });
            }
            if (status !== "Success") {
                throw new Boom("Unexpected business nonce response", { statusCode: 500, data: result });
            }
            return await pushed;
        } finally {
            clearTimeout(timer);
            nonceWaiter = void 0;
        }
    };
    const acquireToken = async () => {
        for (let attempt = 0; ; attempt++) {
            const nonce = await fetchNonce();
            try {
                return parseAccessTokenResponse(await query(makeAccessTokenRequest(nonce)));
            } catch (error) {
                if (attempt === 0 && error instanceof Boom && error.data === 432) {
                    logger.debug("business token nonce rejected, requesting a new one");
                    continue;
                }
                throw error;
            }
        }
    };
    const getAccessToken = async () => {
        if (cachedToken) {
            return cachedToken;
        }
        pendingToken ??= acquireToken().then((token) => {
            cachedToken = token;
            return token;
        }).finally(() => {
            pendingToken = void 0;
        });
        return pendingToken;
    };
    const invalidateAccessToken = (token) => {
        if (cachedToken?.token === token.token) {
            cachedToken = void 0;
        }
    };
    const sendGraphQL = async (docId, accessToken, variables, {
        endpoint = FACEBOOK_GRAPHQL_ENDPOINT,
        localeKey = "locale",
        includeDeviceId = true
    } = {}) => {
        const headers = {
            Accept: "application/json",
            "Content-Type": "application/json",
            Origin: DEFAULT_ORIGIN,
            Referer: `${DEFAULT_ORIGIN}/`
        };
        if (includeDeviceId) {
            const device = jidDecode(getMeId())?.device;
            if (device) {
                headers["X-WA-Device-ID"] = String(device);
            }
        }
        const agent = config.fetchAgent ?? config.options?.agent;
        const response = await send(endpoint, {
            headers,
            body: JSON.stringify({ access_token: accessToken, doc_id: docId, variables, [localeKey]: "en_US" }),
            ...agent ? { agent: { https: agent } } : {}
        });
        let body;
        try {
            body = JSON.parse(response.body);
        } catch {
            body = void 0;
        }
        const errors = [...body?.errors ?? [], ...body?.error ? [body.error] : []];
        if (response.statusCode >= 300 || errors.length) {
            const message = errors.map((err) => err.message || `code ${err.code}`).join(", ") || response.statusMessage;
            throw new Boom(`GraphQL server error: ${message}`, {
                statusCode: response.statusCode >= 400 ? response.statusCode : 400,
                data: { httpStatus: response.statusCode, errors }
            });
        }
        if (body?.data === void 0 || body.data === null) {
            throw new Boom("GraphQL response is missing data", { statusCode: 500, data: body });
        }
        return body.data;
    };
    const withAccessTokenRetry = async (docId, run) => {
        for (let attempt = 0; ; attempt++) {
            const token = await getAccessToken();
            try {
                return await run(token);
            } catch (error) {
                if (isFacebookGraphQLAuthError(error)) {
                    invalidateAccessToken(token);
                    if (attempt === 0) {
                        logger.debug({ docId }, "business access token rejected, fetching a new one");
                        continue;
                    }
                }
                throw error;
            }
        }
    };
    const executeCatalogMutation = async (docId, input) => withAccessTokenRetry(
        docId,
        (token) => sendGraphQL(docId, token.token, { input: { ...input, actor_id: token.actorId } })
    );
    const executeCatalogOwnerQuery = async (docId, request) => withAccessTokenRetry(docId, (token) => sendGraphQL(docId, token.token, { request }));
    const executeCatalogQuery = async (docId, request) => sendGraphQL(
        docId,
        WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN,
        { request },
        { endpoint: WHATSAPP_CATALOG_GRAPHQL_ENDPOINT, localeKey: "lang", includeDeviceId: false }
    );
    return {
        getAccessToken,
        invalidateAccessToken,
        executeCatalogMutation,
        executeCatalogOwnerQuery,
        executeCatalogQuery
    };
};
const isTrue = (value) => value === true || value === "true" || value === "TRUE" || value === "ISHIDDEN_TRUE";
const parseProductGraphQL = (product) => {
    const image = product.media?.images?.[0];
    return {
        id: product.id,
        imageUrls: {
            requested: image?.request_image_url ?? "",
            original: image?.original_image_url ?? ""
        },
        reviewStatus: { whatsapp: product.status_info?.status ?? "" },
        availability: "in stock",
        name: product.name ?? "",
        retailerId: product.retailer_id ?? void 0,
        url: product.url ?? void 0,
        description: product.description ?? "",
        price: Number(product.price ?? 0),
        currency: product.currency ?? "",
        isHidden: isTrue(product.is_hidden)
    };
};
const toProductGraphQLInput = (product) => {
    const image = product.images.map((img) => {
        if (!("url" in img)) {
            throw new Boom("Expected img for product to already be uploaded", { statusCode: 400 });
        }
        return { url: img.url.toString() };
    });
    const info = { name: product.name, media: { image } };
    if (typeof product.isHidden !== "undefined") {
        info.is_hidden = product.isHidden;
    }
    if (product.description) {
        info.description = product.description;
    }
    if (product.url) {
        info.url = product.url;
    }
    if (product.retailerId) {
        info.retailer_id = product.retailerId;
    }
    if (typeof product.price !== "undefined" && product.price !== null) {
        info.currency = product.currency;
        info.price = product.price.toString();
    }
    if ("originCountryCode" in product) {
        if (typeof product.originCountryCode === "undefined") {
            info.compliance_category = "COUNTRY_ORIGIN_EXEMPT";
        } else {
            info.compliance_info = { country_code_origin: product.originCountryCode };
        }
    }
    return info;
};
const parseCatalogGraphQL = (response) => {
    const catalog = response?.product_catalog;
    return {
        products: (catalog?.products ?? []).map(parseProductGraphQL),
        nextPageCursor: catalog?.paging?.after || void 0
    };
};
const parseCollectionGraphQL = (collection) => ({
    id: collection.id,
    name: collection.name ?? "",
    products: (collection.products ?? []).map(parseProductGraphQL),
    status: {
        status: collection.status_info?.status ?? "",
        canAppeal: isTrue(collection.status_info?.can_appeal)
    }
});
const parseCollectionsGraphQL = (response) => ({
    collections: (response?.collections ?? []).map(parseCollectionGraphQL)
});
export {
    CatalogQueryIds,
    FACEBOOK_GRAPHQL_ENDPOINT,
    WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN,
    WHATSAPP_CATALOG_GRAPHQL_ENDPOINT,
    isFacebookGraphQLAuthError,
    makeAccessTokenRequest,
    makeBusinessGraphQLClient,
    makeSilentNonceRequest,
    parseAccessTokenResponse,
    parseCatalogGraphQL,
    parseCollectionGraphQL,
    parseCollectionsGraphQL,
    parseProductGraphQL,
    toProductGraphQLInput
};