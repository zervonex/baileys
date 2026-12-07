import axios from 'axios'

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
    if (config.companionPlatform && config.companionPlatform !== 'auto') return
    const raw = config.phoneNumber || creds?.me?.id?.split('@')[0].split(':')[0] || ''
    const digits = String(raw).replace(/\D/g, '')
    const setConfig = (isBusiness) => {
        config.companionPlatform = isBusiness ? 'business' : 'personal'
        config.isBusiness = isBusiness
        config.isMobile = !isBusiness
        logger.info({ companionPlatform: config.companionPlatform }, 'Auto-detected companion platform')
    }
    if (!digits) return setConfig(false)
    try {
        const { data } = await axios.get(`https://wa.me/${digits}`, { timeout: 4500, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en-US,en;q=0.9' } })
        setConfig(/content="Business Account"/i.test(data))
    } catch {
        setConfig(false)
    }
}