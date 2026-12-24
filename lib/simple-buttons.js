import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { execFile, spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import * as S from './simple-shared.js'
const { getTmpDir, FFMPEG_PATH, execFileAsync, proto, jidDecode, areJidsSameUser, generateForwardMessageContent, generateWAMessageFromContent, prepareWAMessageMedia, encryptedStream, getBinaryNodeChild, S_WHATSAPP_NET, generateMessageIDV2, generateWAMessageContent, fileTypeFromBuffer, jimp, JSZip, toReadable, pickHidden, omitHidden, formatIntlNumber, nullish, getStore, jidNormalizedUser, getContentType, downloadContentFromMessage, extractMessageContent } = S
let conn = null
export const setConn = (c) => { conn = c }

export function nfNormalizeRow(row = {}) {
    return {
        header: String(row.header || ''),
        title: String(row.title || row.id || ''),
        description: String(row.description || ''),
        id: String(row.id || row.rowId || row.title || '')
    }
}
export function nfNormalizeSections(sections = []) {
    return (sections || []).map(section => ({
        title: String(section.title || ''),
        ...(section.highlight_label ? { highlight_label: String(section.highlight_label) } : {}),
        rows: (section.rows || []).map(nfNormalizeRow)
    }))
}
export function nfBuildPaymentButton(item = {}) {
    const p = item.payment || {}
    const amount = {
        value: Number(p.value ?? p.amount ?? 0),
        offset: Number(p.offset ?? 100)
    }
    const itemName = String(p.itemName || p.item_name || item.text || 'Payment')
    const order = p.order || {
        status: 'pending',
        subtotal: amount,
        order_type: 'ORDER',
        items: [{
            name: itemName,
            amount,
            quantity: Number(p.quantity || 1),
            sale_amount: amount
        }]
    }
    const paymentSettings = p.paymentSettings || p.payment_settings || [{
        type: 'payment_key',
        payment_key: {
            type: String(p.accountType || p.institutionType || 'IDPAYMENTACCOUNT'),
            key: String(p.accountKey || p.key || ''),
            name: String(p.accountName || p.name || ''),
            institution_name: String(p.institution || p.institution_name || ''),
            full_name_on_account: String(p.fullName || p.full_name_on_account || '')
        }
    }]
    return {
        name: 'payment_key_info',
        buttonParamsJson: JSON.stringify({
            currency: String(p.currency || 'IDR'),
            total_amount: amount,
            reference_id: String(p.referenceId || p.reference_id || `INV-${Date.now()}`),
            type: String(p.type || 'physical-goods'),
            order,
            payment_settings: paymentSettings,
            share_payment_status: !!p.sharePaymentStatus,
            is_soft_deleted: false,
            referral: String(p.referral || 'chat_attachment')
        })
    }
}
export function nfBuildButton(item = {}) {
    if (item.payment) {
        return nfBuildPaymentButton(item)
    }
    if (item.sections) {
        return {
            name: 'single_select',
            buttonParamsJson: JSON.stringify({
                title: String(item.text || ''),
                sections: nfNormalizeSections(item.sections)
            })
        }
    }
    if (item.call) {
        return {
            name: 'cta_call',
            buttonParamsJson: JSON.stringify({
                display_text: String(item.text || ''),
                phone_number: String(item.call)
            })
        }
    }
    if (item.copy) {
        return {
            name: 'cta_copy',
            buttonParamsJson: JSON.stringify({
                display_text: String(item.text || ''),
                copy_code: String(item.copy)
            })
        }
    }
    if (item.url) {
        return {
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({
                display_text: String(item.text || ''),
                url: String(item.url),
                merchant_url: String(item.url),
                webview_interaction: !!item.useWebview
            })
        }
    }
    return {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
            display_text: String(item.text || ''),
            id: String(item.id || item.text || '')
        })
    }
}
export function nfBuildButtons(nativeFlow = [], { optionText, optionTitle } = {}) {
    const list = (Array.isArray(nativeFlow) ? nativeFlow : [nativeFlow])
        .filter(item => item && typeof item === 'object' && (item.text || item.id || item.call || item.copy || item.url || item.sections || item.payment))
    if (!list.length) return []
    const built = list.map(nfBuildButton)
    if (optionTitle && optionText) {
        return built
    }
    return [{}, ...built]
}
export function nfBuildMessageParams(buttons = [], { optionText, optionTitle, couponText, couponUrl, couponCode, couponExpiration } = {}) {
    const params = {}
    if (optionTitle || optionText) {
        const listTitle = String(optionText || optionTitle || 'Select')
        const buttonTitle = String(optionTitle || optionText || 'Select')
        const namedIndices = (buttons || [])
            .map((b, i) => (b && b.name) ? i : -1)
            .filter(i => i >= 0)
        const dividerIndices = namedIndices.length ? namedIndices : [0]
        params.bottom_sheet = {
            in_thread_buttons_limit: 1,
            divider_indices: dividerIndices,
            list_title: listTitle,
            button_title: buttonTitle
        }
    }
    if (couponText || couponUrl || couponCode) {
        params.limited_time_offer = {
            text: String(couponText || ''),
            ...(couponUrl ? { url: String(couponUrl) } : {}),
            ...(couponCode ? { copy_code: String(couponCode) } : {}),
            ...(couponExpiration ? { expiration_time: Number(couponExpiration) } : {})
        }
    }
    return Object.keys(params).length ? JSON.stringify(params) : undefined
}
export function nfBuildOffer({ offerText, offerCode, offerUrl, offerExpiration } = {}) {
    if (!offerText && !offerCode && !offerUrl) return null
    return {
        text: String(offerText || ''),
        ...(offerCode ? { code: String(offerCode) } : {}),
        ...(offerUrl ? { url: String(offerUrl) } : {}),
        ...(offerExpiration ? { expiration: Number(offerExpiration) } : {})
    }
}
export const LOCATION_THUMB_WIDTH = 300
export const LOCATION_THUMB_HEIGHT = 173
export const TEMPLATE_BUTTON_MAX = 3

export async function nfBuildHeader({ image, video, document, location, product, title = '', subtitle = '', mimetype, fileName, fileLength, jpegThumbnail } = {}) {
    const readSource = async (source) => {
        if (Buffer.isBuffer(source)) return source
        if (source && typeof source === 'object' && !Buffer.isBuffer(source) && Buffer.isBuffer(source.url)) return source.url
        if (source && typeof source === 'object' && source.url) source = source.url
        if (typeof source === 'string') {
            if (/^https?:\/\//i.test(source)) return Buffer.from(await (await fetch(source)).arrayBuffer())
            return fs.readFileSync(source)
        }
        return null
    }
    const resolveThumb = async (thumb) => {
        if (!thumb) return null
        if (Buffer.isBuffer(thumb)) return thumb.toString('base64')
        if (typeof thumb === 'string') return thumb
        return null
    }
    if (location) {
        const {
            buffer, image: locImage,
            latitude = 0, longitude = 0,
            name: locName = '', address = '', url: locUrl = ''
        } = typeof location === 'object' ? location : {}
        const rawSource = buffer ?? locImage
        let thumb = null
        if (rawSource) {
            const raw = typeof rawSource === 'string'
                ? Buffer.from(await (await fetch(rawSource)).arrayBuffer())
                : rawSource
            thumb = (await conn.resize(raw, LOCATION_THUMB_WIDTH, LOCATION_THUMB_HEIGHT, { fit: 'cover' })).toString('base64')
        }
        return {
            title, subtitle, hasMediaAttachment: true,
            locationMessage: {
                degreesLatitude: latitude,
                degreesLongitude: longitude,
                name: locName,
                address,
                url: locUrl,
                ...(thumb && { jpegThumbnail: thumb })
            }
        }
    }
    if (image) {
        const buf = await readSource(image)
        const media = await prepareWAMessageMedia({ image: buf }, { upload: conn.waUploadToServer })
        if (mimetype && media.imageMessage) media.imageMessage.mimetype = mimetype
        return { title, subtitle, hasMediaAttachment: true, ...media }
    }
    if (video) {
        const buf = await readSource(video)
        const media = await prepareWAMessageMedia({ video: buf }, { upload: conn.waUploadToServer })
        if (mimetype && media.videoMessage) media.videoMessage.mimetype = mimetype
        return { title, subtitle, hasMediaAttachment: true, ...media }
    }
    if (document) {
        const source = typeof document === 'object' && !Buffer.isBuffer(document) ? document : { url: document }
        const buf = Buffer.isBuffer(document) ? document : await readSource(source)
        if (!buf) throw new Error('document source could not be read')
        const media = await prepareWAMessageMedia({
            document: buf,
            mimetype: mimetype || source.mimetype || 'application/octet-stream',
            fileName: fileName || source.fileName || source.filename || 'file'
        }, { upload: conn.waUploadToServer })
        const thumb = await resolveThumb(jpegThumbnail || source.jpegThumbnail || source.thumbnail)
        if (media.documentMessage) {
            if (thumb) media.documentMessage.jpegThumbnail = thumb
            if (fileLength) media.documentMessage.fileLength = String(fileLength)
            if (fileName) media.documentMessage.fileName = fileName
            if (mimetype) media.documentMessage.mimetype = mimetype
        }
        return { title, subtitle, hasMediaAttachment: true, ...media }
    }
    if (product) {
        const {
            image: productImage,
            title: productTitle = '',
            description: productDescription = '',
            url: productUrl = '',
            currencyCode = '',
            retailerId = '',
            businessOwnerJid = '0@s.whatsapp.net'
        } = typeof product === 'object' ? product : {}
        const buf = await readSource(productImage)
        const { imageMessage } = await prepareWAMessageMedia({ image: buf }, { upload: conn.waUploadToServer })
        return {
            title,
            subtitle,
            hasMediaAttachment: true,
            productMessage: {
                product: {
                    productImage: imageMessage,
                    title: productTitle,
                    description: productDescription,
                    currencyCode,
                    retailerId,
                    url: productUrl,
                    productImageCount: 1
                },
                businessOwnerJid
            }
        }
    }
    return { title, subtitle, hasMediaAttachment: false }
}
export async function nfBuildInteractive(opts = {}) {
    const {
        image, video, document, location, product,
        caption = '', text = '', body = '',
        footer = '',
        optionText, optionTitle,
        offerText, offerCode, offerUrl, offerExpiration,
        couponText, couponUrl, couponCode, couponExpiration,
        mimetype, fileName, fileLength, jpegThumbnail,
        mentions,
        nativeFlow = []
    } = opts
    const header = await nfBuildHeader({ image, video, document, location, product, mimetype, fileName, fileLength, jpegThumbnail })
    const buttons = nfBuildButtons(nativeFlow, { optionText, optionTitle })
    const messageParamsJson = nfBuildMessageParams(buttons, { optionText, optionTitle, couponText, couponUrl, couponCode, couponExpiration })
    const offer = nfBuildOffer({ offerText, offerCode, offerUrl, offerExpiration })
    return {
        header,
        body: { text: String(caption || text || body || '') },
        footer: { text: String(footer || '') },
        nativeFlowMessage: {
            buttons,
            ...(messageParamsJson ? { messageParamsJson } : {})
        },
        ...(mentions ? { contextInfo: { mentionedJid: mentions } } : {}),
        ...(offer ? {
            contextInfo: {
                ...(mentions ? { mentionedJid: mentions } : {}),
                externalAdReply: {
                    title: offer.text,
                    body: offer.code || '',
                    thumbnailUrl: offer.url,
                    mediaType: 1,
                    renderLargerThumbnail: false
                }
            }
        } : {}),
    }
}
export async function sendButtonTemplate(conn, jid, opts = {}, quoted, options) {
    const { head = '', text = '', body = '', caption = '', footer = '', template = [], image = null, document = null, mimetype = null, fileName = null, jpegThumbnail = null, location = null, mentions = [] } = opts
    if (!Array.isArray(template)) throw new Error('sendButton template must be an array of buttons.')
    if (!template.length) throw new Error('sendButton template needs at least one button.')
    if (template.length > TEMPLATE_BUTTON_MAX) throw new Error(`sendButton template allows up to ${TEMPLATE_BUTTON_MAX} buttons.`)
    for (const item of template) {
        if (!item || typeof item !== 'object' || !item.text || !item.id) throw new Error('sendButton template buttons need text and id.')
        if (['url', 'call', 'copy', 'sections', 'payment'].some(key => key in item)) throw new Error('sendButton template only supports quick reply buttons.')
    }
    const templateBlockedKey = ['product', 'widget', 'nativeFlow', 'cards', 'video', 'optionText', 'optionTitle', 'couponText', 'couponUrl', 'couponCode', 'couponExpiration', 'offerText', 'offerCode', 'offerUrl', 'offerExpiration'].find(key => opts[key] !== undefined && opts[key] !== null)
    if (templateBlockedKey) throw new Error(`sendButton template does not support "${templateBlockedKey}", send without template instead.`)
    const readMedia = async (source) => {
        if (source && typeof source === 'object' && !Buffer.isBuffer(source) && source.url) source = source.url
        if (typeof source !== 'string') return source
        return /^https?:\/\//i.test(source) ? Buffer.from(await (await fetch(source)).arrayBuffer()) : fs.readFileSync(source)
    }
    const thumbToBase64 = (thumb) => {
        if (Buffer.isBuffer(thumb)) return thumb.toString('base64')
        return typeof thumb === 'string' && thumb ? thumb : null
    }
    let header = { headerType: 1 }
    if (location) {
        const loc = Buffer.isBuffer(location) || typeof location === 'string' ? { buffer: location } : location
        const source = loc.buffer ?? loc.url ?? null
        const thumb = source ? await conn.resize(await readMedia(source), LOCATION_THUMB_WIDTH, LOCATION_THUMB_HEIGHT, { fit: 'cover' }) : null
        header = {
            headerType: 6,
            locationMessage: {
                degreesLatitude: loc.latitude ?? 0,
                degreesLongitude: loc.longitude ?? 0,
                name: loc.name ?? '',
                address: loc.address ?? '',
                ...(thumb && { jpegThumbnail: thumb.toString('base64') })
            }
        }
    } else if (document) {
        const buffer = await readMedia(document)
        const media = await prepareWAMessageMedia({
            document: buffer,
            mimetype: mimetype || 'application/octet-stream',
            fileName: fileName || 'file'
        }, { upload: conn.waUploadToServer })
        let thumb = thumbToBase64(jpegThumbnail)
        if (!thumb) thumb = await conn.resize(buffer, 100, 100).then(b => b.toString('base64')).catch(() => null)
        header = {
            headerType: 3,
            documentMessage: {
                ...media.documentMessage,
                mimetype: mimetype || 'application/octet-stream',
                fileName: fileName || 'file',
                ...(thumb && { jpegThumbnail: thumb })
            }
        }
    } else if (image) {
        const media = await prepareWAMessageMedia({ image: await readMedia(image) }, { upload: conn.waUploadToServer })
        header = { headerType: 4, imageMessage: media.imageMessage }
    } else if (head) {
        header = { headerType: 2, text: String(head) }
    }
    const contextInfo = {
        mentionedJid: Array.isArray(mentions) ? mentions : [],
        groupMentions: [],
        statusAttributions: []
    }
    if (quoted && quoted.message) {
        contextInfo.stanzaId = quoted.key?.id || 'BAE5' + crypto.randomBytes(8).toString('hex').toUpperCase()
        contextInfo.participant = jidNormalizedUser(quoted.key?.participant || quoted.key?.remoteJid || jid)
        contextInfo.quotedMessage = quoted.message
    }
    const content = {
        buttonsMessage: {
            buttons: template.map(item => ({
                buttonId: String(item.id),
                buttonText: { displayText: String(item.text) },
                type: 1
            })),
            ...header,
            contentText: String(text || body || caption || ''),
            footerText: String(footer || ''),
            contextInfo
        }
    }
    const messageId = options?.messageId || 'BAE5' + crypto.randomBytes(8).toString('hex').toUpperCase()
    const additionalNodes = [{
        tag: 'biz',
        attrs: {},
        content: [{
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
        }]
    }]
    try {
        await conn.relayMessage(jid, content, { messageId, additionalNodes, ...(options || {}) })
    } catch (e) {
        throw new Error(`sendButton (template) relayMessage failed: ${e?.message || e?.toString?.() || JSON.stringify(e) || 'unknown error'}`)
    }
    return { key: { remoteJid: jid, fromMe: true, id: messageId }, message: content }
}
export const ICON_ASCII_MAP = {
    accountCircle: '[user]', add: '[+]', arrowBack: '[<]', arrowForward: '[>]', attachFile: '[attach]',
    calendarToday: '[date]', call: '[call]', camera: '[camera]', check: '[ok]', close: '[x]', delete: '[delete]',
    download: '[download]', edit: '[edit]', event: '[event]', error: '[!]', fastForward: '[>>]', favorite: '[fav]',
    favoriteOff: '[fav]', folder: '[folder]', help: '[?]', home: '[home]', info: '[i]', locationOn: '[location]',
    lock: '[lock]', lockOpen: '[unlock]', mail: '[mail]', menu: '[menu]', moreVert: '[more]', moreHoriz: '[more]',
    notificationsOff: '[muted]', notifications: '[alert]', pause: '[pause]', payment: '[pay]', person: '[user]',
    phone: '[phone]', photo: '[photo]', play: '[play]', print: '[print]', refresh: '[refresh]', rewind: '[<<]',
    search: '[search]', send: '[send]', settings: '[settings]', share: '[share]', shoppingCart: '[cart]',
    skipNext: '[next]', skipPrevious: '[prev]', star: '[star]', starHalf: '[star]', starOff: '[star]',
    stop: '[stop]', upload: '[upload]', visibility: '[show]', visibilityOff: '[hide]', volumeDown: '[vol-]',
    volumeMute: '[mute]', volumeOff: '[mute]', volumeUp: '[vol+]', warning: '[!]'
}
export const ICON_SYMBOL_MAP = {
    accountCircle: '☺', add: '+', arrowBack: '<', arrowForward: '>', attachFile: '@',
    calendarToday: '#', call: '☎', camera: '◉', check: '✓', close: '✕', delete: '✕',
    download: '↓', edit: '✎', event: '#', error: '!', fastForward: '»', favorite: '♥',
    favoriteOff: '♡', folder: '▤', help: '?', home: '⌂', info: 'i', locationOn: '⚑',
    lock: '⚿', lockOpen: '⚿', mail: '✉', menu: '≡', moreVert: '⋮', moreHoriz: '…',
    notificationsOff: '⌇', notifications: '☏', pause: '‖', payment: '$', person: '☺',
    phone: '☎', photo: '▨', play: '▶', print: '⎙', refresh: '↻', rewind: '«',
    search: '⚲', send: '➤', settings: '⚙', share: '⤴', shoppingCart: '⛁',
    skipNext: '»', skipPrevious: '«', star: '★', starHalf: '★', starOff: '☆',
    stop: '■', upload: '↑', visibility: '◉', visibilityOff: '◎', volumeDown: '◑',
    volumeMute: '◌', volumeOff: '◌', volumeUp: '◕', warning: '!'
}

export function nfBuildWidgetItem(item = {}, id, components) {
    if (item.image) {
        components.push({ id, component: 'Image', url: item.image, variant: item.variant || 'header', fit: item.fit || 'cover', ...(item.description ? { description: String(item.description) } : {}) })
    } else if (item.text) {
        components.push({ id, component: 'Text', text: String(item.text), variant: item.variant || 'body' })
    } else if (item.icon || item.name) {
        const iconName = item.icon || item.name
        if (item.native) {
            components.push({ id, component: 'Icon', name: iconName })
        } else {
            const map = item.style === 'symbol' ? ICON_SYMBOL_MAP : ICON_ASCII_MAP
            const fallback = item.style === 'symbol' ? '•' : `[${iconName}]`
            components.push({ id, component: 'Text', text: map[iconName] || fallback, variant: item.variant || 'body' })
        }
    } else if (item.video) {
        components.push({ id, component: 'Video', url: item.video })
    } else if (item.audio) {
        components.push({ id, component: 'AudioPlayer', url: item.audio, ...(item.description ? { description: String(item.description) } : {}) })
    } else if (item.divider) {
        components.push({ id, component: 'Divider', axis: typeof item.divider === 'string' ? item.divider : 'horizontal' })
    } else if (item.button) {
        const textId = `${id}_text`
        components.push(
            { id, component: 'Button', child: textId, variant: item.variant || 'primary', action: { call: 'openUrl', args: { url: String(item.url || '') } } },
            { id: textId, component: 'Text', text: String(item.button), variant: 'body' }
        )
    } else if (item.input) {
        components.push({
            id, component: 'TextField',
            label: String(item.label || item.input),
            ...(item.value !== undefined ? { value: String(item.value) } : {}),
            variant: item.variant || 'shortText',
            ...(item.validationRegexp ? { validationRegexp: item.validationRegexp } : {})
        })
    } else if (item.checkbox) {
        components.push({ id, component: 'CheckBox', label: String(item.checkbox), value: !!item.value })
    } else if (item.choice) {
        components.push({
            id, component: 'ChoicePicker',
            ...(item.label ? { label: String(item.label) } : {}),
            options: item.choice.map(o => typeof o === 'string' ? { label: o, value: o } : { label: String(o.label), value: String(o.value) }),
            value: item.value ? (Array.isArray(item.value) ? item.value.map(String) : [String(item.value)]) : [],
            variant: item.variant || 'mutuallyExclusive',
            ...(item.displayStyle ? { displayStyle: item.displayStyle } : {}),
            ...(item.filterable !== undefined ? { filterable: !!item.filterable } : {})
        })
    } else if (item.slider !== undefined) {
        components.push({
            id, component: 'Slider',
            ...(item.label ? { label: String(item.label) } : {}),
            min: item.min ?? 0,
            max: item.slider,
            value: item.value ?? item.min ?? 0
        })
    } else if (item.datetime) {
        components.push({
            id, component: 'DateTimeInput',
            value: item.value !== undefined ? String(item.value) : '',
            enableDate: item.enableDate !== undefined ? !!item.enableDate : true,
            enableTime: !!item.enableTime,
            ...(item.min ? { min: String(item.min) } : {}),
            ...(item.max ? { max: String(item.max) } : {}),
            ...(item.label ? { label: String(item.label) } : {})
        })
    } else if (item.row) {
        const childIds = item.row.map((sub, j) => nfBuildWidgetItem(sub, `${id}_${j}`, components)).filter(Boolean)
        components.push({ id, component: 'Row', children: childIds, justify: item.justify || 'start', align: item.align || 'stretch' })
    } else if (item.column) {
        const childIds = item.column.map((sub, j) => nfBuildWidgetItem(sub, `${id}_${j}`, components)).filter(Boolean)
        components.push({ id, component: 'Column', children: childIds, justify: item.justify || 'start', align: item.align || 'stretch' })
    } else if (item.list) {
        const childIds = item.list.map((sub, j) => nfBuildWidgetItem(sub, `${id}_${j}`, components)).filter(Boolean)
        components.push({ id, component: 'List', children: childIds, direction: item.direction || 'vertical', align: item.align || 'stretch' })
    } else {
        return null
    }
    return id
}
export function nfWidgetItemFallback(item = {}) {
    if (item.image) return '[photo]'
    if (item.text) return String(item.text)
    if (item.icon || item.name) return ICON_ASCII_MAP[item.icon || item.name] || `[${item.icon || item.name}]`
    if (item.video) return '[video]'
    if (item.audio) return '[audio]'
    if (item.button) return `${item.button}: ${item.url || ''}`
    if (item.input) return `${item.label || item.input}: ${item.value ?? ''}`
    if (item.checkbox) return `[ ] ${item.checkbox}`
    if (item.choice) return `${item.label || ''} ${(Array.isArray(item.value) ? item.value : [item.value]).filter(Boolean).join(', ')}`.trim()
    if (item.slider !== undefined) return `${item.label || 'slider'}: ${item.value ?? item.min ?? 0}/${item.slider}`
    if (item.datetime) return `${item.label || 'date'}: ${item.value || ''}`
    if (item.row) return item.row.map(nfWidgetItemFallback).filter(Boolean).join(' | ')
    if (item.column || item.list) return (item.column || item.list).map(nfWidgetItemFallback).filter(Boolean).join('\n')
    return ''
}
export function nfBuildBloksWidget(widget = {}) {
    const {
        align = 'center',
        items = [],
        fallback
    } = widget
    const uuid = crypto.randomUUID()
    const components = []
    const children = items
        .map((item, i) => nfBuildWidgetItem(item, `item_${i}`, components))
        .filter(Boolean)
    components.unshift({ id: 'root', component: 'Column', justify: 'center', align, children })
    const data = JSON.stringify({
        version: 'v0.9',
        createSurface: {
            surfaceId: uuid,
            catalogId: 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json',
            components
        }
    })
    const autoFallback = items.map(nfWidgetItemFallback).filter(Boolean).join('\n')
    return {
        uuid,
        data,
        type: 'im_a2ui',
        fallback: fallback || autoFallback || 'Cannot load Widget A2UI'
    }
}
