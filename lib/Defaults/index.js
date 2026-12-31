import { createHash } from 'crypto';
import mccMncList from 'mcc-mnc-list';
import urlRegexSafe from 'url-regex-safe';
import { getCountries, getCountryCallingCode } from 'libphonenumber-js';
import { proto, getWAVersion, WAProtoReady } from '../../WAProto/index.js';
import { makeLibSignalRepository } from '../Signal/index.js';
import { Browsers, logger } from '../Utils/index.js';
const SECOND_MS = 1000;
const MINUTE_S = 60;
const HOUR_S = 60 * MINUTE_S;
const DAY_S = 24 * HOUR_S;
export const TimeMs = {
    Minute: MINUTE_S * SECOND_MS,
    Hour: HOUR_S * SECOND_MS,
    Day: DAY_S * SECOND_MS,
    Week: 7 * DAY_S * SECOND_MS
};
// fetched from WA Web sw.js
await WAProtoReady;
const version = getWAVersion();
export const WA_VERSION = version.join('.');
export const WA_VERSION_HASH = createHash('md5').update(WA_VERSION).digest('hex');
export const DEFAULT_CONNECTION_CONFIG = {
    version,
    browser: Browsers.macOS('Safari'),
    countryCode: 'US',
    companionPlatform: 'auto',
    waWebSocketUrl: 'wss://web.whatsapp.com/ws/chat',
    connectTimeoutMs: 10 * TimeMs.Minute,
    keepAliveIntervalMs: 30 * SECOND_MS,
    defaultQueryTimeoutMs: TimeMs.Minute,
    options: {},
    auth: undefined,
    makeSignalRepository: makeLibSignalRepository,
    transactionOpts: {
        maxCommitRetries: 10,
        delayBetweenTriesMs: 3 * SECOND_MS
    },
    appStateMacVerification: {
        patch: false,
        snapshot: false
    },
    retryRequestDelayMs: 250,
    maxMsgRetryCount: 5,
    enableAutoSessionRecreation: true,
    enableRecentMessageCache: true,
    fireInitQueries: true,
    markOnlineOnConnect: true,
    emitOwnEvents: true,
    autoFollowNewsletter: false,
    aiLabel: false,
    syncFullHistory: true,
    shouldSyncHistoryMessage: ({ syncType }) => syncType !== proto.HistorySync.HistorySyncType.FULL,
    customUploadHosts: [],
    linkPreviewImageThumbnailWidth: 192,
    generateHighQualityLinkPreview: false,
    logger: logger.child({ class: 'baileys' }),
    shouldIgnoreJid: () => false,
    patchMessageBeforeSending: message => message,
    getMessage: async () => undefined,
    cachedGroupMetadata: async () => undefined
};
export const DEFAULT_ORIGIN = 'https://web.whatsapp.com';
export const CALL_VIDEO_PREFIX = 'https://call.whatsapp.com/video/';
export const CALL_AUDIO_PREFIX = 'https://call.whatsapp.com/voice/';
export const MOBILE_ENDPOINT = 'g.whatsapp.net';
export const MOBILE_PORT = 443;
export const MOBILE_REGISTRATION_ENDPOINT = 'https://v.whatsapp.net/v2';
export const MOBILE_USERAGENT = `WhatsApp/${WA_VERSION} iOS/17.5.1 Device/Apple-iPhone_13`;
export const MOBILE_TOKEN = Buffer.from(`0a1mLfGUIBVrMKF1RdvLI5lkRBvof6vn0fD2QRSM${WA_VERSION_HASH}`);
export const WA_GRAPHQL_ENDPOINT = 'https://graph.whatsapp.com/graphql';
export const FACEBOOK_GRAPHQL_ENDPOINT = 'https://graph.facebook.com/graphql';
export const WHATSAPP_CATALOG_GRAPHQL_ENDPOINT = `${WA_GRAPHQL_ENDPOINT}/catalog`;
export const GRAPHQL_ACCESS_TOKEN = 'WA|1015890928915437|3201f239340c1c8ec6262a6dad04200e';
export const WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN = 'WA|787118555984857|7bb1544a3599aa180ac9a3f7688ba243';
export const UNAUTHORIZED_CODES = [401, 403, 419];
export const DEF_CALLBACK_PREFIX = 'CB:';
export const DEF_TAG_PREFIX = 'TAG:';
export const PHONE_CONNECTION_CB = 'CB:Pong';
export const NOISE_MODE = 'Noise_XX_25519_AESGCM_SHA256\0\0\0\0';
export const DICT_VERSION = 3;
export const NOISE_WA_HEADER = Buffer.from([87, 65, 6, DICT_VERSION]);
export const PROTOCOL_VERSION = [5, 2];
export const MOBILE_NOISE_HEADER = Buffer.concat([Buffer.from('WA'), Buffer.from(PROTOCOL_VERSION)]);
export const KEY_BUNDLE_TYPE = Buffer.from([5]);
export const WA_ADV_ACCOUNT_SIG_PREFIX = Buffer.from([6, 0]);
export const WA_ADV_DEVICE_SIG_PREFIX = Buffer.from([6, 1]);
export const WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX = Buffer.from([6, 5]);
export const WA_ADV_HOSTED_DEVICE_SIG_PREFIX = Buffer.from([6, 6]);
export const WA_CERT_DETAILS = {
    SERIAL: 0,
    ISSUER: 'WhatsAppLongTerm1',
    PUBLIC_KEY: Buffer.from('142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b', 'hex')
};
export const REGISTRATION_PUBLIC_KEY = Buffer.from([
    5, 142, 140, 15, 116, 195, 235, 197, 215, 166, 134,
    92, 108, 60, 132, 56, 86, 176, 97, 33, 204, 232,
    234, 119, 77, 34, 251, 111, 18, 37, 18, 48, 45
]);
export const URL_REGEX = urlRegexSafe({ strict: true, re2: false });
export const BOT_RENDERING_CONFIG_METADATA = {
    bloksVersioningId: '6e955f4ffe31e9c45cd7702090f9b02107f6ef04bbbae6062a2d9c9b99e03f05',
    pixelDensity: 2.75
};
// seconds
export const WA_DEFAULT_EPHEMERAL = 7 * DAY_S;
export const STATUS_EXPIRY_SECONDS = DAY_S;
export const PLACEHOLDER_MAX_AGE_SECONDS = 14 * DAY_S;
export const BATCH_SIZE = 500;
export const OFFLINE_BATCH_SIZE = 100;
export const OFFLINE_BATCH_DEBOUNCE_MS = 500;
export const MIN_PREKEY_COUNT = 5;
export const INITIAL_PREKEY_COUNT = 95;
export const MIN_UPLOAD_INTERVAL = 5 * SECOND_MS;
// milliseconds
export const UPLOAD_TIMEOUT = 30 * SECOND_MS;
export const HISTORY_SYNC_PAUSED_TIMEOUT_MS = 2 * TimeMs.Minute;
export const CLEANUP_INTERVAL_MS = 10 * TimeMs.Minute;
// seconds
export const DEFAULT_CACHE_TTLS = {
    SIGNAL_STORE: 5 * MINUTE_S,
    MSG_RETRY: HOUR_S,
    CALL_OFFER: 5 * MINUTE_S,
    USER_DEVICES: 5 * MINUTE_S,
    PROFILE_PIC: 5 * MINUTE_S
};
export const DEFAULT_COLLECTION_NAME = 'zervonex';
const { HistorySyncType } = proto.HistorySync;
export const PROCESSABLE_HISTORY_TYPES = [
    HistorySyncType.INITIAL_BOOTSTRAP,
    HistorySyncType.PUSH_NAME,
    HistorySyncType.RECENT,
    HistorySyncType.FULL,
    HistorySyncType.ON_DEMAND,
    HistorySyncType.NON_BLOCKING_DATA,
    HistorySyncType.INITIAL_STATUS_V3
];
export const MEDIA_PATH_MAP = {
    'image': '/mms/image',
    'video': '/mms/video',
    'ptv': '/mms/video',
    'audio': '/mms/audio',
    'document': '/mms/document',
    'sticker': '/mms/image',
    'sticker-pack': '/mms/sticker-pack',
    'thumbnail-sticker-pack': '/mms/thumbnail-sticker-pack',
    'thumbnail-link': '/mms/image',
    'thumbnail-document': '/mms/document',
    'thumbnail-video': '/mms/video',
    'product-catalog-image': '/product/image',
    'biz-cover-photo': '/pps/biz-cover-photo',
    'md-app-state': '',
    'md-msg-hist': '/mms/md-app-state',
    'message-history-bundle': '/mms/md-app-state'
};
export const MEDIA_KEYS = Object.keys(MEDIA_PATH_MAP);
export const MEDIA_HKDF_KEY_MAPPING = {
    'image': 'Image',
    'video': 'Video',
    'ptv': 'Video',
    'gif': 'Video',
    'audio': 'Audio',
    'ptt': 'Audio',
    'document': 'Document',
    'ppic': '',
    'sticker': 'Image',
    'sticker-pack': 'Sticker Pack',
    'sticker-pack-publisher': 'Sticker Pack Publisher',
    'thumbnail-sticker-pack': 'Sticker Pack Thumbnail',
    'thumbnail-image': 'Image Thumbnail',
    'thumbnail-video': 'Video Thumbnail',
    'thumbnail-document': 'Document Thumbnail',
    'thumbnail-link': 'Link Thumbnail',
    'product': 'Image',
    'product-catalog-image': '',
    'biz-cover-photo': 'Image',
    'payment-bg-image': 'Payment Background',
    'md-msg-hist': 'History',
    'md-app-state': 'App State'
};
export const GRAPHQL_BAN_STATUS_DOC_ID = '25573756098908502';
export const CatalogQueryIds = {
    CATALOG: '29516483177936279',
    CATALOG_COLLECTIONS: '29398139243143451',
    CATALOG_FETCH_OWN: '9957894520961099',
    CATALOG_COLLECTIONS_FETCH_OWN: '9687699931342731',
    CATALOG_ADD_PRODUCT: '24249359867999500',
    CATALOG_EDIT_PRODUCT: '9889773371084956',
    CATALOG_DELETE_PRODUCT: '9376108569185474'
};
export const PRIVACY_MEX_IDS = {
    GET_SETTINGS: '32774292262215380',
    SET_SETTING: '26887749497493184',
    UPDATE_CONTACT_LIST: '26375158178762800',
    GET_CONTACT_LIST: '25700444246275824',
    UPDATE_TEXT_STATUS: '25863197129975892',
    GET_TEXT_STATUS_LIST: '25741205615468936',
    UPDATE_USER_STATUS: '7452341274886724',
    FETCH_USER_PICTURE: '24983561624604410',
    PROFILE_PICTURE_MUT: '24714239711610700',
    NOTIFY_PUSH_NAME: '25900490552974544',
    ACCOUNT_LOGIN: '27298465499757130',
    ACCOUNT_LOGOUT: '26863447609979190',
    ADD_MULTI_ACCOUNT: '25502812266025190',
    MULTI_ACCOUNT_REVOKE: '25846242091639660',
    ADD_TRUSTED_DEVICE: '24522952587403290',
    GET_TRUSTED_DEVICES: '25123358920671964',
    UNTRUST_DEVICE: '26574930682133620',
    DELETE_TRUSTED_DEVICE: '33867503889559536',
    CONTACT_INTEGRITY: '25924358997169496',
    BIZ_INTEGRITY: '25975613018777536',
    MOBILE_CONFIG_FETCH: '25676911271914596',
    LINKED_PROFILES_SET: '25013968611531010',
    LINKED_PROFILES_REMOVE: '24537675509265524',
    LINKED_PROFILES_UPDATE: '24876967165297616',
    MIGRATE_BLOCKLIST_LID: '25028600226770430',
    QR_CODE_SCAN: '26287165600869744'
};
export const USERNAME_QUERY_IDS = {
    CHECK: '26124072630599518',
    CHECK_MULTI: '27134626522840286',
    SET: '27108705368767936',
    GET: '32618050064506055',
    GET_RECOMMENDATIONS: '26077456248616957',
    PIN_SET: '25529696019976770'
};
export const USERNAME_CHECK_RESULT = {
    SUCCESS: 'SUCCESS',
    INVALID: 'INVALID'
};
export const USERNAME_SOURCE = {
    FB: 'FB',
    IG: 'IG',
    USER_INPUT: 'USER_INPUT',
    SUGGESTION: 'SUGGESTION'
};
const memoize = fn => {
    const cache = new Map();
    return key => {
        if (!cache.has(key)) {
            cache.set(key, fn(key));
        }
        return cache.get(key);
    };
};
export const PHONENUMBER_MCC = (() => {
    // property names JS probes on its own
    const RESERVED = new Set(['then', 'toJSON', 'constructor', 'prototype', '__proto__']);
    const countries = getCountries();
    const toISO = memoize(dialCode =>
        countries.find(country => getCountryCallingCode(country) === dialCode)
        ?? null
    );
    const toMCC = memoize(dialCode => {
        const countryCode = toISO(dialCode);
        if (!countryCode) return undefined;
        const entry = mccMncList.find({ countryCode, statusCode: 'Operational' });
        return entry ? Number.parseInt(entry.mcc, 10) : undefined;
    });
    const isLookupKey = key => typeof key === 'string' && !RESERVED.has(key);
    const isDialCode = key => isLookupKey(key) && toISO(key) !== null;
    return new Proxy(Object.create(null), {
        get: (_, key) => isLookupKey(key) ? toMCC(key) : undefined,
        has: (_, key) => isDialCode(key),
        set: () => false,
        deleteProperty: () => false,
        defineProperty: () => false,
        ownKeys: () => [...new Set(countries.map(country => getCountryCallingCode(country)))],
        getOwnPropertyDescriptor: (_, key) => isDialCode(key)
            ? { value: toMCC(key), enumerable: true, configurable: true }
            : undefined
    });
})();