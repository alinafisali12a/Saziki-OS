import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { execFile, spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import * as S from './simple-shared.js'
const { getTmpDir, FFMPEG_PATH, execFileAsync, proto, jidDecode, areJidsSameUser, generateForwardMessageContent, generateWAMessageFromContent, prepareWAMessageMedia, encryptedStream, getBinaryNodeChild, S_WHATSAPP_NET, generateMessageIDV2, generateWAMessageContent, fileTypeFromBuffer, jimp, JSZip, toReadable, pickHidden, omitHidden, formatIntlNumber, nullish, getStore, jidNormalizedUser, getContentType, downloadContentFromMessage, extractMessageContent } = S

import { toImageBuffer, stickerConvert, stickerAddExif, ensureStickerIsWebp, resolveStickerToBuffer, installSendStickerPack } from './simple-stickers.js'
import * as BTN from './simple-buttons.js'
import { aiRichProps } from './simple-airich.js'
const { LOCATION_THUMB_WIDTH, LOCATION_THUMB_HEIGHT, TEMPLATE_BUTTON_MAX, sendButtonTemplate, nfBuildInteractive, nfBuildBloksWidget } = BTN
export function installExtras(conn) {
  BTN.setConn(conn)
  const props = {
    getFile: { value: S.getFileImpl },
    sendFile: { value: S.sendFileImpl(conn) },
        sendProduct: {
            async value(jid, media, title = '', description = '', quoted, options = {}) {
                const {
                    businessOwnerJid = this.user?.jid || conn.user?.jid,
                    productId = String(Date.now()),
                    currencyCode,
                    priceAmount1000,
                    retailerId,
                    url,
                    salePriceAmount1000,
                    ...rest
                } = options || {}
                const items = Array.isArray(media) ? media : [media]
                if (!items.length) throw new TypeError('conn.sendProduct requires at least one media item')
                const productImageCount = items.length
                const results = []
                for (const item of items) {
                    const file = await conn.getFile(item)
                    let buffer
                    try {
                        buffer = await file.toBuffer()
                        const { imageMessage } = await prepareWAMessageMedia(
                            { image: buffer },
                            { upload: conn.waUploadToServer }
                        )
                        const content = {
                            productMessage: {
                                product: {
                                    productImage: imageMessage,
                                    productId: String(productId),
                                    title,
                                    description,
                                    productImageCount,
                                    ...(currencyCode ? { currencyCode } : {}),
                                    ...(priceAmount1000 != null ? { priceAmount1000: String(priceAmount1000) } : {}),
                                    ...(retailerId ? { retailerId } : {}),
                                    ...(url ? { url } : {}),
                                    ...(salePriceAmount1000 != null ? { salePriceAmount1000: String(salePriceAmount1000) } : {}),
                                },
                                businessOwnerJid,
                                ...rest,
                            }
                        }
                        results.push(await conn.relayMessage(jid, content, { ...(quoted ? { quoted } : {}), ...pickHidden(options) }))
                    } finally {
                        file.clear()
                    }
                }
                return Array.isArray(media) ? results : results[0]
            },
            enumerable: true,
            writable: true,
        },
        sendSticker: {
            async value(jid, img, options = {}, quoted) {
                const {
                    packname = '',
                    author = '',
                    categories = [''],
                    extra = {},
                    url = false,
                    ...rest
                } = (options && typeof options === 'object' && !Buffer.isBuffer(options)) ? options : {}
                let opt = (options && typeof options === 'object' && !Buffer.isBuffer(options)) ? rest : {}
                let quotedMsg = quoted || (Buffer.isBuffer(options) ? undefined : quoted)
                const webpBuffer = await stickerConvert(img, url, categories)
                const sticker = await stickerAddExif(webpBuffer, packname, author, categories, extra)
                return await conn.sendMessage(jid, { sticker, ...opt }, { quoted: quotedMsg, ...opt })
            },
            enumerable: true,
            writable: true,
        },
        resize: {
            async value(buffer, width, height, options = {}) {
                return jimp.resize(await toImageBuffer(buffer), width, height, { out: 'png', ...options })
            },
        },
        crop: {
            async value(buffer, left, top, width, height) {
                return jimp.extract(await toImageBuffer(buffer), { left, top, width, height }, 'jpeg')
            },
        },
        sendContact: {
            async value(jid, data, quoted, options) {
                if (!Array.isArray(data[0]) && typeof data[0] === 'string') data = [data]
                let contacts = []
                for (let [number, name] of data) {
                    number = number.replace(/[^0-9]/g, '')
                    let njid = number + '@s.whatsapp.net'
                    let biz = await conn.getBusinessProfile(njid) || {}
                    let vcard = `
BEGIN:VCARD
VERSION:3.0
N:;${name.replace(/\n/g, '\\n')};;;
FN:${name.replace(/\n/g, '\\n')}
ORG:
item1.TEL;waid=${number}:${formatIntlNumber(number)}
item1.X-ABLabel:Mobile${biz.description ? `
item2.EMAIL;type=INTERNET:${(biz.email || '').replace(/\n/g, '\\n')}
item2.X-ABLabel:Email
PHOTO;BASE64:${(await conn.getFile(await conn.profilePictureUrl(njid)).catch(_ => ({})) || {}).number?.toString('base64')}
X-WA-BIZ-NAME:${(getStore()?.contacts?.[njid]?.vname || conn.getName(njid) || name).replace(/\n/, '\\n')}
X-WA-BIZ-DESCRIPTION:${biz.description.replace(/\n/g, '\\n')}
` : ''}
END:VCARD
        `.trim()
                    contacts.push({ vcard, displayName: name })
                }
                return await conn.sendMessage(jid, {
                    ...options,
                    contacts: {
                        ...options,
                        displayName: (contacts.length >= 2 ? `${contacts.length} contacts` : contacts[0].displayName) || null,
                        contacts,
                    }
                }, { quoted, ...options })
            },
            enumerable: true,
            writable: true,
        },
        sendArrayContact: { async value(jid, data, quoted, options) {
        let contacts = []
        for (let [number, , phone, email] of data) {
            number = number.replace(/[^0-9]/g, '')
            let njid = number + '@s.whatsapp.net'
            let name = conn.getName(njid)
            let biz = await conn.getBusinessProfile(njid) || {}
            let vcard = `
BEGIN:VCARD
VERSION:3.0
FN:${name.replace(/\n/g, '\\n')}
ORG:
item1.TEL;waid=${number}:${formatIntlNumber(number)}
item1.X-ABLabel:📌 ${phone}
item2.EMAIL;type=INTERNET:${email}
item2.X-ABLabel:✉️ Email
X-WA-BIZ-DESCRIPTION:${(biz.description || '').replace(/\n/g, '\\n')}
X-WA-BIZ-NAME:${name.replace(/\n/g, '\\n')}
END:VCARD
`.trim()
            contacts.push({ vcard, displayName: name })
        }
        return await conn.sendMessage(jid, {
            contacts: {
                 ...options,
                displayName: (contacts.length > 1 ? `${contacts.length} contacts` : contacts[0].displayName) || null,
                contacts,
            },
        }, { quoted, ...options, ephemeralExpiration: global.ephemeral })
    }
    },
        react: {
            async value(jid, text = '', key) {
                const sticker = Buffer.isBuffer(text)
                    ? text
                    : text && typeof text === 'object' && text.sticker !== undefined && text.sticker !== null
                        ? text.sticker
                        : null
                if (sticker === null) return conn.sendMessage(jid, { react: { text, key } })
                if (!key) throw new Error('react: message key is required')
                const webp = await ensureStickerIsWebp(await resolveStickerToBuffer(sticker))
                const media = await prepareWAMessageMedia({ sticker: webp }, { upload: conn.waUploadToServer })
                return conn.relayMessage(jid, {
                    ...media,
                    messageContextInfo: {
                        messageSecret: crypto.randomBytes(32),
                        messageAssociation: {
                            associationType: 11,
                            parentMessageKey: key,
                        },
                    },
                }, { additionalAttributes: {} })
            },
        },
        sendLocation: {
            async value(jid, buffer, title = '', address = '', quoted, options) {
                let jpegThumbnail = null
                if (buffer) {
                    const raw = typeof buffer === 'string'
                        ? Buffer.from(await fetch(buffer).then(r => r.arrayBuffer()))
                        : buffer
                    jpegThumbnail = (await conn.resize(raw, 300, 300)).toString('base64')
                }
                return conn.relayMessage(jid, {
                    locationMessage: {
                        degreesLatitude: 0,
                        degreesLongitude: 0,
                        name: title,
                        address,
                        ...(jpegThumbnail && { jpegThumbnail }),
                    },
                }, { quoted, ...options })
            },
            enumerable: true,
            writable: true,
        },
       sendFooter: {
       	value(jid, text, footer, options) {
           return conn.relayMessage(jid, { interactiveMessage:{
                body : { text: text },
                footer : { text : footer },
                nativeFlowMessage : { messageParamsJson : ""},
                contextInfo: {
                groupMentions: [],
                    businessMessageForwardInfo: {
                    businessOwnerJid:conn.user.jid
                },
            }
        }
        }, pickHidden(options))
 }
},
        sendUrlPreview: {
        async value(jid, image, text, title, description, preview = 0, quoted, options = {}) {
            const normalizePreviewType = (v) => {
                if (typeof v === 'string') {
                    const upper = v.trim().toUpperCase()
                    return upper || undefined
                }
                if (typeof v === 'number' && !Number.isNaN(v)) {
                    return v
                }
                return undefined
            }
            let previewType = 0
            let highQuality = false
            if (typeof preview === 'string' || typeof preview === 'number') {
                previewType = normalizePreviewType(preview) ?? previewType
            } else if (typeof preview === 'boolean') {
                highQuality = preview
            } else if (Array.isArray(preview)) {
                for (const v of preview) {
                    if (typeof v === 'string' || typeof v === 'number') {
                        const normalized = normalizePreviewType(v)
                        if (normalized !== undefined) previewType = normalized
                    } else if (typeof v === 'boolean') {
                        highQuality = v
                    }
                }
            } else if (preview && typeof preview === 'object') {
                if (typeof preview.type === 'string' || typeof preview.type === 'number') {
                    const normalized = normalizePreviewType(preview.type)
                    if (normalized !== undefined) previewType = normalized
                }
                if (typeof preview.highQuality === 'boolean') highQuality = preview.highQuality
            }
            const urlRegex = /(https?:\/\/[^\s]+)/i
            const matchedText = options.matchedText || (text.match(urlRegex)?.[0]) || text
            let imageSource
            if (Buffer.isBuffer(image)) {
                imageSource = image
            } else if (typeof image === 'string') {
                if (/^https?:\/\//i.test(image)) {
                    const res = await fetch(image)
                    imageSource = Buffer.from(await res.arrayBuffer())
                } else {
                    imageSource = fs.readFileSync(image)
                }
            } else {
                imageSource = image
            }
            let jpegThumbnail
            let thumbWidth, thumbHeight
            try {
                const img = await jimp.read(imageSource)
                thumbWidth = img.width
                thumbHeight = img.height
                const thumb = img.clone().resize(32, Math.round(32 * img.height / img.width))
                jpegThumbnail = await thumb.getBuffer('image/jpeg', { quality: 50 })
            } catch {}
            const { imageMessage } = await prepareWAMessageMedia({
                image: imageSource,
                ...(jpegThumbnail && { jpegThumbnail }),
                ...(thumbWidth && thumbHeight && { width: thumbWidth, height: thumbHeight })
            }, {
                upload: conn.waUploadToServer,
                mediaTypeOverride: 'thumbnail-link'
            })
            return conn.sendMessage(jid, {
                text,
                linkPreview: {
                    'matched-text': matchedText,
                    title,
                    description,
                    previewType,
                    jpegThumbnail: imageMessage?.jpegThumbnail,
                    ...(highQuality ? { highQualityThumbnail: imageMessage } : {}),
                    ...options
                },
                contextInfo: {
                    ...(options.contextInfo || {})
                }
            }, { quoted })
        }
},
        sendButton: {
        async value (jid, opts = {}, quoted, options) {
        if (opts.template !== undefined && opts.template !== null) return sendButtonTemplate(conn, jid, opts, quoted, options)
        if (opts.nativeFlow || opts.cards || opts.image || opts.video || opts.document || opts.location || opts.caption || (opts.text && !opts.body && !opts.buttons)) {
            const buildAdditionalNodes = () => [{
                tag: 'biz',
                attrs: {},
                content: [{
                    tag: 'interactive',
                    attrs: { type: 'native_flow', v: '1' },
                    content: [{ tag: 'native_flow', attrs: { name: 'mixed', v: '9' } }]
                }]
            }]
            const safeQuoted = (quoted && quoted.message)
                ? { ...quoted, key: { fromMe: false, id: quoted.key?.id || 'BAE5' + Math.random().toString(16).slice(2, 10).toUpperCase(), ...(quoted.key || {}) } }
                : undefined
            const buildContextInfo = (base = {}) => {
                const ctx = {
                    mentionedJid: opts.mentions || [],
                    groupMentions: [],
                    statusAttributions: [],
                    ...base
                }
                if (safeQuoted) {
                    ctx.stanzaId = safeQuoted.key.id
                    ctx.participant = jidNormalizedUser(safeQuoted.key.participant || safeQuoted.key.remoteJid || jid)
                    ctx.quotedMessage = safeQuoted.message
                }
                return ctx
            }
            const genMessageId = () => options?.messageId || 'BAE5' + crypto.randomBytes(8).toString('hex').toUpperCase()
            if (Array.isArray(opts.cards) && opts.cards.length) {
                const cards = []
                for (const card of opts.cards) {
                    const interactive = await nfBuildInteractive(card)
                    cards.push({ ...interactive, footer: { text: String(card.footer || opts.footer || '') } })
                }
                const content = {
                    interactiveMessage: {
                        body: { text: String(opts.text || opts.caption || opts.body || '') },
                        footer: { text: String(opts.footer || '') },
                        carouselMessage: { cards },
                        contextInfo: buildContextInfo()
                    }
                }
                const additionalNodes = buildAdditionalNodes()
                const messageId = genMessageId()
                await conn.relayMessage(jid, content, { messageId, additionalNodes, ...(options || {}) })
                return { key: { remoteJid: jid, fromMe: true, id: messageId }, message: content }
            }
            const interactive = await nfBuildInteractive(opts)
            const content = {
                interactiveMessage: {
                    ...interactive,
                    contextInfo: buildContextInfo(interactive.contextInfo || {}),
                    ...(opts.interactiveAsTemplate ? { interactiveAsTemplate: true } : {}),
                    ...(opts.widget ? { bloksWidget: nfBuildBloksWidget(opts.widget) } : {})
                }
            }
            const additionalNodes = buildAdditionalNodes()
            const messageId = genMessageId()
            try {
                await conn.relayMessage(jid, content, { messageId, additionalNodes, ...(options || {}) })
            } catch (e) {
                throw new Error(`sendButton (native flow) relayMessage failed: ${e?.message || e?.toString?.() || JSON.stringify(e) || 'unknown error'}`)
            }
            return { key: { remoteJid: jid, fromMe: true, id: messageId }, message: content }
        }
        const { head = '', body = '', footer = '', buttons = [], sections = [], copy = [], url = [], order = ['list', 'button', 'copy', 'url'], attachment = null, type = null } = opts
        const hasButtons    = buttons.length > 0
        const hasSections   = sections.length > 0
        const hasCopy       = copy.length > 0
        const hasUrl        = url.length > 0
        const hasAttachment = !!attachment
        const isMultiSections = hasSections && Array.isArray(sections[0]) && (
        typeof sections[0][0] === 'string' || Array.isArray(sections[0][0])
        )
        let parsedButtons = []
        if (isMultiSections) {
        parsedButtons = sections.map((item) => {
            let title = ' '
            let sectionList = []
            if (typeof item[0] === 'string') {
                title = item[0]
                sectionList = item[1]
            } else {
                sectionList = item
            }
            return {
                name: 'single_select',
                buttonParamsJson: JSON.stringify({ title, sections: sectionList })
            }
        })
        } else if (hasSections) {
        let parsedSections = []
        let selectTitle = ' '
        if (typeof sections[0] === 'string') {
            selectTitle = sections[0]
            parsedSections = sections[1]
        } else {
            parsedSections = sections
        }
        parsedButtons = [{
            name: 'single_select',
            buttonParamsJson: JSON.stringify({ title: selectTitle, sections: parsedSections })
        }]
        }
        const quickButtons = hasButtons
        ? buttons.map(([display_text, id]) => ({
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({ display_text, id })
        }))
        : []
        const copyButtons = hasCopy
        ? copy.map(([display_text, copy_code]) => ({
            name: 'cta_copy',
            buttonParamsJson: JSON.stringify({ display_text, copy_code })
        }))
        : []
        const urlButtons = hasUrl
        ? url.map(([display_text, url_link, merchant_url]) => ({
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({
                display_text,
                url: url_link,
                merchant_url: merchant_url ?? url_link
            })
        }))
        : []
        const buttonGroups = {
        list:   parsedButtons,
        button: quickButtons,
        copy:   copyButtons,
        url:    urlButtons
        }
        const mappedButtons = order
        .filter(key => key in buttonGroups)
        .flatMap(key => buttonGroups[key])
        const additionalNodes = [{
        tag: 'biz',
        attrs: {},
        content: [{
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { name: 'mixed', v: '9' } }]
        }]
        }]
        let typeKey   = null
        let typeExtra = null
        if (Array.isArray(type)) {
        typeKey   = type[0]
        typeExtra = Array.isArray(type[1]) ? type[1] : null
        } else if (typeof type === 'string') {
        typeKey = type
        }
        const isLocation = typeKey === 'location'
        const isDocument = typeKey === 'document'
        let header = {}
        if (isLocation) {
        const locName    = typeExtra?.[0] ?? ''
        const locAddress = typeExtra?.[1] ?? ''
        const thumb = hasAttachment
            ? await conn.resize(
                Buffer.isBuffer(attachment) ? attachment : await fetch(attachment).then(r => r.arrayBuffer()).then(Buffer.from),
                LOCATION_THUMB_WIDTH, LOCATION_THUMB_HEIGHT, { fit: 'cover' }
            )
            : null
        header = {
            hasMediaAttachment: true,
            locationMessage: {
                degreesLatitude: 0,
                degreesLongitude: 0,
                name: locName,
                address: locAddress,
                ...(thumb && { jpegThumbnail: thumb.toString('base64') })
            }
        }
        } else if (hasAttachment) {
        if (isDocument) {
            const fileName = typeExtra?.[0] ?? ''
            let   mimetype = typeExtra?.[1] ?? null
            const buffer = Buffer.isBuffer(attachment)
                ? attachment
                : await fetch(attachment).then(r => r.arrayBuffer()).then(Buffer.from)
            if (!mimetype) {
                try {
                    const meta = jimp.metadata(buffer)
                    mimetype = meta.format ? `image/${meta.format}` : 'application/octet-stream'
                } catch {
                    mimetype = 'application/octet-stream'
                }
            }
            const thumb = await conn.resize(buffer, 300, 300)
            const media = await prepareWAMessageMedia(
                { document: buffer },
                { upload: conn.waUploadToServer }
            )
            header = {
                title: head,
                hasMediaAttachment: true,
                documentMessage: {
                    ...media.documentMessage,
                    mimetype,
                    jpegThumbnail: thumb.toString('base64'),
                    fileLength: '99999999999999',
                    ...(fileName && { fileName })
                }
            }
        } else {
            let resolvedType = typeKey
            if (!resolvedType) {
                try {
                    const buffer = Buffer.isBuffer(attachment)
                        ? attachment
                        : await fetch(attachment).then(r => r.arrayBuffer()).then(Buffer.from)
                    const hex = buffer.slice(0, 12).toString('hex')
                    const isVideo = (hex.startsWith('000000') && (hex.includes('66747970') || hex.includes('6d6f6f76') || hex.includes('6d646174')))
                        || buffer.slice(0, 4).toString() === 'RIFF'
                        || buffer.slice(0, 4).toString('hex') === '1a45dfa3'
                    if (isVideo) {
                        resolvedType = 'video'
                    } else {
                        jimp.metadata(buffer)
                        resolvedType = 'image'
                    }
                } catch {
                    const url = typeof attachment === 'string' ? attachment : ''
                    const videoExt = /\.(mp4|mkv|avi|mov|webm)$/i
                    resolvedType = videoExt.test(url) ? 'video' : 'document'
                }
            }
            const media = await prepareWAMessageMedia(
                { [resolvedType]: Buffer.isBuffer(attachment) ? attachment : { url: attachment } },
                { upload: conn.waUploadToServer }
            )
            header = { title: head, hasMediaAttachment: true, ...media }
        }
        } else {
        header = { title: head, subtitle: head, hasMediaAttachment: false }
        }
        return conn.relayMessage(jid, {
        interactiveMessage: {
            header,
            body:   { text: body },
            footer: { text: footer },
            nativeFlowMessage: { buttons: mappedButtons },
            contextInfo: {
                mentionedJid: [],
                groupMentions: [],
                statusAttributions: []
            }
        }
        }, { quoted, additionalNodes, ...pickHidden(options) })
}
},
        cMod: {
            value(jid, message, text = '', sender = conn.user.jid, options = {}) {
                if (options.mentions && !Array.isArray(options.mentions)) options.mentions = [options.mentions]
                let copy = message.toJSON()
                delete copy.message.messageContextInfo
                delete copy.message.senderKeyDistributionMessage
                let mtype = Object.keys(copy.message)[0]
                let msg = copy.message
                let content = msg[mtype]
                if (!content) throw new Error('The quoted message has no editable content (e.g. a poll, reaction, or system message)')
                if (typeof content === 'string') msg[mtype] = text || content
                else if (content.caption) content.caption = text || content.caption
                else if (content.text) content.text = text || content.text
                if (typeof content !== 'string') {
                    msg[mtype] = { ...content, ...options }
                    msg[mtype].contextInfo = {
                        ...(content.contextInfo || {}),
                        mentionedJid: options.mentions || content.contextInfo?.mentionedJid || []
                    }
                }
                if (copy.participant) sender = copy.participant = sender || copy.participant
                else if (copy.key.participant) sender = copy.key.participant = sender || copy.key.participant
                if (copy.key.remoteJid.includes('@s.whatsapp.net')) sender = sender || copy.key.remoteJid
                else if (copy.key.remoteJid.includes('@broadcast')) sender = sender || copy.key.remoteJid
                copy.key.remoteJid = jid
                copy.key.fromMe = areJidsSameUser(sender, conn.user.id) || false
                return proto.WebMessageInfo.fromObject(copy)
            },
            enumerable: true,
            writable: true,
        },
        copyNForward: {
            async value(jid, message, forwardingScore = true, options = {}) {
                let vtype
                if (options.readViewOnce && message.message.viewOnceMessage?.message) {
                    vtype = Object.keys(message.message.viewOnceMessage.message)[0]
                    delete message.message.viewOnceMessage.message[vtype].viewOnce
                    message.message = proto.Message.fromObject(
                        JSON.parse(JSON.stringify(message.message.viewOnceMessage.message))
                    )
                    message.message[vtype].contextInfo = message.message.viewOnceMessage.contextInfo
                }
                let mtype = getContentType(message.message)
                let m = generateForwardMessageContent(message, !!forwardingScore)
                let ctype = getContentType(m)
                if (forwardingScore && typeof forwardingScore === 'number' && forwardingScore > 1) m[ctype].contextInfo.forwardingScore += forwardingScore
                m[ctype].contextInfo = {
                    ...(message.message[mtype].contextInfo || {}),
                    ...(m[ctype].contextInfo || {})
                }
                m = generateWAMessageFromContent(jid, m, {
                    ...options,
                    userJid: conn.user.jid
                })
                await conn.relayMessage(jid, m.message, { ...pickHidden(options), messageId: m.key.id, additionalAttributes: omitHidden(options) })
                return m
            },
            enumerable: true,
            writable: true,
        },
        downloadM: {
            async value(m, type, opts) {
                let filename
                if (!m || !(m.url || m.directPath)) return Buffer.alloc(0)
                const stream = await downloadContentFromMessage(m, type)
                if (opts.asStream) {
                }
                let buffers = []
                for await (const chunk of stream) buffers.push(chunk)
                buffers = Buffer.concat(buffers)
                stream.destroy()
                if (opts.saveToFile) ({ filename } = await conn.getFile(buffers, true))
                return opts.saveToFile && fs.existsSync(filename) ? filename : buffers
            },
            enumerable: true,
            writable: true,
        },
        parseMention: {
            value(text = '') {
                return [...text.matchAll(/@([0-9]{5,16}|0)/g)].map(v => v[1] + '@s.whatsapp.net')
            },
            enumerable: true,
            writable: true,
        },
        sendGroupV4Invite: {
            async value(jid, participant, inviteCode, inviteExpiration, groupName = 'unknown subject', caption = 'Invitation to join my WhatsApp group', jpegThumbnail, options = {}) {
                const msg = proto.Message.fromObject({
                    groupInviteMessage: proto.GroupInviteMessage.fromObject({
                        inviteCode,
                        inviteExpiration: parseInt(inviteExpiration) || + new Date(new Date + (3 * 86400000)),
                        groupJid: jid,
                        groupName: (groupName ? groupName : await conn.getName(jid)) || null,
                        jpegThumbnail: Buffer.isBuffer(jpegThumbnail) ? jpegThumbnail.toString('base64') : null,
                        caption
                    })
                })
                const message = generateWAMessageFromContent(participant, msg, options)
                await conn.relayMessage(participant, message.message, { ...pickHidden(options), messageId: message.key.id, additionalAttributes: omitHidden(options) })
                return message
            },
            enumerable: true,
            writable: true,
        },
  }
  Object.assign(props, aiRichProps(conn))
  for (const d of Object.values(props)) {
    if ('value' in d) d.writable = true
    d.enumerable = true
    d.configurable = true
  }
  Object.defineProperties(conn, props)
  installSendStickerPack(conn)
  return conn
}

export function protoType() {
    Buffer.prototype.toArrayBuffer = function toArrayBufferV2() {
        const ab = new ArrayBuffer(this.length)
        const view = new Uint8Array(ab)
        for (let i = 0; i < this.length; ++i) {
            view[i] = this[i]
        }
        return ab;
    }
    Buffer.prototype.toArrayBufferV2 = function toArrayBuffer() {
        return this.buffer.slice(this.byteOffset, this.byteOffset + this.byteLength)
    }
    ArrayBuffer.prototype.toBuffer = function toBuffer() {
        const buf = Buffer.alloc(this.byteLength)
        const view = new Uint8Array(this)
        for (let i = 0; i < buf.length; ++i) {
            buf[i] = view[i]
        }
        return buf;
    }
    Uint8Array.prototype.getFileType =
        ArrayBuffer.prototype.getFileType =
        Buffer.prototype.getFileType = function getFileType() {
            return fileTypeFromBuffer(this)
        }
    String.prototype.isNumber =
        Number.prototype.isNumber = function isNumber() {
            const int = parseInt(this)
            return typeof int === 'number' && !isNaN(int)
        }
    String.prototype.capitalize = function capitalize() {
        return this.charAt(0).toUpperCase() + this.slice(1, this.length)
    }
    String.prototype.sensorText = function sensorText() {
  var str = this.toString()
  var firstChar = str.charAt(0);
  var lastChar = str.charAt(str.length - 1);
  var middleChars = str.slice(1, -1);
  var regex = new RegExp("[a-zA-Z0-9]", "g");
  var hiddenText = middleChars.replace(regex, "*");
  var finalText = firstChar + hiddenText + lastChar;
return finalText;
    }
    String.prototype.capitalizeV2 = function capitalizeV2() {
        const str = this.split(' ')
        return str.map(v => v.capitalize()).join(' ')
    }
    String.prototype.decodeJid = function decodeJid() {
        if (/:\d+@/gi.test(this)) {
            const decode = jidDecode(this) || {}
            return (decode.user && decode.server && decode.user + '@' + decode.server || this).trim()
        } else return this.trim()
    }
    Number.prototype.toTimeString = function toTimeString() {
        const seconds = Math.floor((this / 1000) % 60)
        const minutes = Math.floor((this / (60 * 1000)) % 60)
        const hours = Math.floor((this / (60 * 60 * 1000)) % 24)
        const days = Math.floor((this / (24 * 60 * 60 * 1000)))
        return (
            (days ? `${days} day(s) ` : '') +
            (hours ? `${hours} hour(s) ` : '') +
            (minutes ? `${minutes} minute(s) ` : '') +
            (seconds ? `${seconds} second(s)` : '')
        ).trim()
    }
    Number.prototype.toSimpleNumber = function toSimpleNumber() {
  let number = this.toString()
  let result = ''
  const suffixes = ["", "K", "M", "B", "T", "Qr", "Qt", "Sx"];
  let suffixIndex = 0;
  if (this >= 1000) {
  while (number >= 1000 && suffixIndex < suffixes.length - 1) {
    number /= 1000;
    suffixIndex++;
  }
  result = number.toFixed(2) + suffixes[suffixIndex];
  } else if(this < 1000) { result = number }
  return result
}
    Number.prototype.getRandom =
        String.prototype.getRandom =
        Array.prototype.getRandom = function getRandom() {
            if (Array.isArray(this) || this instanceof String) return this[Math.floor(Math.random() * this.length)]
            return Math.floor(Math.random() * this)
        }
}
protoType()
