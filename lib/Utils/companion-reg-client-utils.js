import { unfurl } from 'unfurl.js'

export const CompanionWebClientType = Object.freeze({ UNKNOWN: 0, CHROME: 1, EDGE: 2, FIREFOX: 3, IE: 4, OPERA: 5, SAFARI: 6, ELECTRON: 7, UWP: 8, OTHER_WEB_CLIENT: 9 })

const BROWSER_TO_COMPANION = {
    Chrome: CompanionWebClientType.CHROME,
    Edge: CompanionWebClientType.EDGE,
    Firefox: CompanionWebClientType.FIREFOX,
    IE: CompanionWebClientType.IE,
    Opera: CompanionWebClientType.OPERA,
    Safari: CompanionWebClientType.SAFARI,
    Android: CompanionWebClientType.CHROME
}

export const getCompanionWebClientType = ([os, browserName]) => {
    if (browserName === 'Desktop') return os === 'Windows' ? CompanionWebClientType.UWP : CompanionWebClientType.ELECTRON
    return BROWSER_TO_COMPANION[browserName] ?? CompanionWebClientType.OTHER_WEB_CLIENT
}

export const getCompanionPlatformId = browser => getCompanionWebClientType(browser).toString()

export const buildPairingQRData = (ref, noiseKeyB64, identityKeyB64, advB64, browser) =>
    'https://wa.me/settings/linked_devices#' + [ref, noiseKeyB64, identityKeyB64, advB64, getCompanionPlatformId(browser)].join(',')

export const autoDetectCompanionPlatform = async (config, logger, creds) => {
    const apply = (biz) => {
        config.companionPlatform = biz ? 'business' : 'personal'
        config.isBusiness = biz; config.isMobile = !biz
        if (creds) creds.companionProfile = config.companionPlatform
        logger?.info({ companionPlatform: config.companionPlatform }, 'Companion platform resolved')
    }
    if (creds?.companionProfile) return apply(creds.companionProfile === 'business')
    if (config.companionPlatform !== 'auto') return
    const digits = String(config.phoneNumber || creds?.me?.id?.split('@')[0].split(':')[0] || '').replace(/\D/g, '')
    if (!digits) return apply(false)
    try {
        const meta = await unfurl(`https://wa.me/${digits}`, { timeout: 4500 })
        apply(/Business Account/i.test(meta?.open_graph?.description ?? ''))
    } catch { apply(false) }
}