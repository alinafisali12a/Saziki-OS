import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import https from 'node:https'
import { spawn } from 'node:child_process'
import { Buffer } from 'node:buffer'

const MAX_SIZE = 25 * 1024 * 1024 // 25MB max
const MAX_AUDIO_SECONDS = 30
const PICK_TTL_MS = 90 * 1000

if (!global.__sazikiPendingAudioStickers) {
    global.__sazikiPendingAudioStickers = new Map()
}
const pendingPicks = global.__sazikiPendingAudioStickers

const STICKER_CREDIT = {
    'sticker-pack-id': 'saziki-audio-sticker',
    'sticker-pack-name': 'Saziki Audio Sticker',
    'sticker-pack-publisher': 'alinafis',
    'sticker-pack-publisher-website': 'https://whatsapp.com/channel/0029VbB8fdr4inolWgXQ8l2a',
    'emojis': ['🎙️', '⚡', '🎵']
}

// Fallback high-contrast clean SVG sticker if no visual is provided
const DEFAULT_SVG_STICKER = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">' +
    '<rect width="512" height="512" rx="120" fill="#0d1117"/>' +
    '<circle cx="256" cy="256" r="180" fill="#161b22" stroke="#a3e635" stroke-width="8"/>' +
    '<path d="M210 160 L350 256 L210 352 Z" fill="#a3e635"/>' +
    '<text x="256" y="440" font-family="sans-serif" font-size="28" font-weight="bold" fill="#ffffff" text-anchor="middle">SAZIKI AUDIO STICKER</text>' +
    '</svg>'

function skipQuota(m, extra) {
    if (m && typeof m === 'object') m.skipLimit = true
    if (extra && typeof extra === 'object') extra.skipLimit = true
}

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest()
}

function varint(n) {
    const o = []
    let num = n
    while (num > 127) {
        o.push((num % 128) | 128)
        num = Math.floor(num / 128)
    }
    o.push(num)
    return Buffer.from(o)
}

function ld(f, body) {
    return Buffer.concat([varint(f * 8 + 2), varint(body.length), body])
}

function runFFmpeg(args, inputBuffer = null) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args)
        const outChunks = []
        let errStr = ''

        proc.stdout.on('data', (d) => outChunks.push(d))
        proc.stderr.on('data', (d) => { errStr += d.toString() })

        proc.on('error', (err) => reject(err))
        proc.on('close', (code) => {
            if (code !== 0) {
                return reject(new Error(errStr.slice(-300) || ('FFmpeg exited with code ' + code)))
            }
            resolve(Buffer.concat(outChunks))
        })

        if (inputBuffer) {
            proc.stdin.on('error', () => {})
            proc.stdin.end(inputBuffer)
        } else {
            proc.stdin.end()
        }
    })
}

async function convertVideoToWebp(inputBuffer) {
    return await runFFmpeg([
        '-v', 'error',
        '-i', 'pipe:0',
        '-frames:v', '1',
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-q:v', '75',
        '-f', 'webp',
        'pipe:1'
    ], inputBuffer)
}

async function convertVideoToOpus(inputBuffer) {
    const buf = await runFFmpeg([
        '-v', 'error',
        '-i', 'pipe:0',
        '-vn',
        '-map_metadata', '-1',
        '-t', String(MAX_AUDIO_SECONDS),
        '-af', 'highpass=f=80,lowpass=f=8000,dynaudnorm=p=0.9:s=5',
        '-c:a', 'libopus',
        '-b:a', '64k',
        '-ar', '48000',
        '-ac', '1',
        '-f', 'ogg',
        'pipe:1'
    ], inputBuffer)

    return { buf: buf, mimetype: 'audio/ogg; codecs=opus' }
}

function parseWebp(b) {
    if (b.length < 30 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') {
        throw new Error('Invalid WebP buffer structure')
    }
    const chunkType = b.toString('ascii', 12, 16)
    if (chunkType === 'VP8 ') {
        return {
            width: b.readUInt16LE(26) & 0x3fff,
            height: b.readUInt16LE(28) & 0x3fff,
            isAnimated: false
        }
    }
    if (chunkType === 'VP8L') {
        return {
            width: 1 + (b[21] | ((b[22] & 0x3f) << 8)),
            height: 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10)),
            isAnimated: false
        }
    }
    if (chunkType === 'VP8X') {
        return {
            width: 1 + b.readUIntLE(24, 3),
            height: 1 + b.readUIntLE(27, 3),
            isAnimated: (b[20] & 2) !== 0
        }
    }
    return { width: 512, height: 512, isAnimated: false }
}

function buildExifPayload(obj) {
    const jsonStr = JSON.stringify(obj)
    const jsonBuf = Buffer.from(jsonStr, 'utf8')
    const head = Buffer.from([
        0x49, 0x49, 0x2A, 0x00,
        0x08, 0x00, 0x00, 0x00,
        0x01, 0x00,
        0x41, 0x57,
        0x07, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x16, 0x00, 0x00, 0x00
    ])
    head.writeUInt32LE(jsonBuf.length, 14)
    return Buffer.concat([head, jsonBuf])
}

function addStickerExif(webpBuffer, payload) {
    const chunks = []
    let off = 12
    while (off + 8 <= webpBuffer.length) {
        const size = webpBuffer.readUInt32LE(off + 4)
        chunks.push({
            type: webpBuffer.toString('ascii', off, off + 4),
            data: webpBuffer.subarray(off, off + 8 + size + (size % 2))
        })
        off += 8 + size + (size % 2)
    }

    if (!chunks.length) throw new Error('No valid WebP chunks found')
    const info = parseWebp(webpBuffer)
    const kept = []
    let vp8x = null

    for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i]
        if (c.type === 'EXIF') continue
        if (c.type === 'VP8X') {
            vp8x = Buffer.from(c.data)
            continue
        }
        kept.push(c.data)
    }

    if (vp8x) {
        vp8x[8] = vp8x[8] | 0x08
    } else {
        vp8x = Buffer.alloc(18)
        vp8x.write('VP8X', 0, 'ascii')
        vp8x.writeUInt32LE(10, 4)
        vp8x[8] = 0x08
        vp8x.writeUIntLE(info.width - 1, 12, 3)
        vp8x.writeUIntLE(info.height - 1, 15, 3)
    }

    const exifChunk = Buffer.alloc(8 + payload.length + (payload.length % 2))
    exifChunk.write('EXIF', 0, 'ascii')
    exifChunk.writeUInt32LE(payload.length, 4)
    payload.copy(exifChunk, 8)

    const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), vp8x].concat(kept).concat([exifChunk]))
    const out = Buffer.alloc(8 + body.length)
    out.write('RIFF', 0, 'ascii')
    out.writeUInt32LE(body.length, 4)
    body.copy(out, 8)
    return out
}

const HKDF_INFO = { audio: 'WhatsApp Audio Keys', sticker: 'WhatsApp Image Keys' }

async function uploadEncrypted(conn, plainBuffer, kind) {
    const mediaKey = crypto.randomBytes(32)
    const expanded = Buffer.from(crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(32), Buffer.from(HKDF_INFO[kind]), 112))
    const iv = expanded.subarray(0, 16)
    const cipherKey = expanded.subarray(16, 48)
    const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
    const enc = Buffer.concat([cipher.update(plainBuffer), cipher.final()])
    const mac = crypto.createHmac('sha256', expanded.subarray(48, 80)).update(iv).update(enc).digest().subarray(0, 10)
    const file = Buffer.concat([enc, mac])
    const fileEncSha256 = sha256(file)

    const base = {
        mediaKey: mediaKey,
        fileEncSha256: fileEncSha256,
        fileSha256: sha256(plainBuffer),
        fileLength: plainBuffer.length,
        mediaKeyTimestamp: Math.floor(Date.now() / 1000)
    }

    // Method 1: Baileys upload helper
    if (typeof conn.waUploadToServer === 'function') {
        const tmpPath = path.join(os.tmpdir(), 'saziki_enc_' + kind + '_' + crypto.randomBytes(6).toString('hex') + '.enc')
        fs.writeFileSync(tmpPath, file)
        try {
            const res = await conn.waUploadToServer(tmpPath, {
                fileEncSha256B64: fileEncSha256.toString('base64'),
                mediaType: kind
            })
            if (!res || !res.directPath) throw new Error(kind + ' upload returned no directPath')
            base.url = res.mediaUrl || ('https://mmg.whatsapp.net' + res.directPath)
            base.directPath = res.directPath
            return base
        } finally {
            try { fs.unlinkSync(tmpPath) } catch (err) {}
        }
    }

    // Method 2: Direct MMG endpoint query
    if (typeof conn.query !== 'function') throw new Error('Upload engine unavailable on this socket')
    const tag = conn.generateMessageTag ? conn.generateMessageTag() : String(Date.now())
    const iq = await conn.query({
        tag: 'iq',
        attrs: { id: tag, to: 's.whatsapp.net', type: 'set', xmlns: 'w:m' },
        content: [{ tag: 'media_conn', attrs: {} }]
    })
    const mediaConn = (iq.content || []).find((v) => v.tag === 'media_conn')
    if (!mediaConn || !mediaConn.attrs || !mediaConn.attrs.auth) throw new Error('WhatsApp media authentication token missing')

    const auth = mediaConn.attrs.auth
    const hosts = (mediaConn.content || []).filter((v) => v.tag === 'host').map((v) => v.attrs ? v.attrs.hostname : null).filter(Boolean)
    if (!hosts.length) throw new Error('No WhatsApp media upload hosts returned')

    const token = encodeURIComponent(fileEncSha256.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''))
    const mediaPath = '/mms/' + kind
    let lastError = null

    for (const host of hosts) {
        try {
            const json = await new Promise((resolve, reject) => {
                const url = new URL('https://' + host + mediaPath + '/' + token + '?auth=' + encodeURIComponent(auth) + '&token=' + token)
                const req = https.request({
                    hostname: url.hostname,
                    port: 443,
                    path: url.pathname + url.search,
                    method: 'POST',
                    headers: {
                        'Origin': 'https://web.whatsapp.com',
                        'Referer': 'https://web.whatsapp.com/',
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': file.length
                    }
                }, (res) => {
                    let body = ''
                    res.on('data', (c) => { body += c })
                    res.on('end', () => {
                        if (res.statusCode < 200 || res.statusCode >= 300) {
                            return reject(new Error('MMG upload failed (' + res.statusCode + '): ' + body))
                        }
                        try {
                            resolve(JSON.parse(body))
                        } catch (err) {
                            reject(new Error('MMG response was not JSON: ' + body))
                        }
                    })
                })
                req.on('error', reject)
                req.write(file)
                req.end()
            })

            const directPath = json.direct_path || json.directPath || json.url || json.path
            if (!directPath) throw new Error('MMG returned no directPath')
            base.url = 'https://mmg.whatsapp.net' + directPath
            base.directPath = directPath
            return base
        } catch (err) {
            lastError = err
        }
    }

    throw lastError || new Error('All MMG upload hosts failed')
}

function extractMediaCandidates(m) {
    const unwrap = (msgObj) => {
        if (!msgObj || typeof msgObj !== 'object') return null
        if (msgObj.ephemeralMessage && msgObj.ephemeralMessage.message) return unwrap(msgObj.ephemeralMessage.message)
        if (msgObj.viewOnceMessage && msgObj.viewOnceMessage.message) return unwrap(msgObj.viewOnceMessage.message)
        if (msgObj.viewOnceMessageV2 && msgObj.viewOnceMessageV2.message) return unwrap(msgObj.viewOnceMessageV2.message)
        if (msgObj.documentWithCaptionMessage && msgObj.documentWithCaptionMessage.message) return unwrap(msgObj.documentWithCaptionMessage.message)
        return msgObj
    }

    const candidates = []
    const quotedRaw = (m.quoted && m.quoted.message) ||
        (m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo
            ? m.message.extendedTextMessage.contextInfo.quotedMessage
            : null)

    if (quotedRaw) candidates.push({ msg: unwrap(quotedRaw), isQuoted: true })
    if (m.message) candidates.push({ msg: unwrap(m.message), isQuoted: false })

    for (const item of candidates) {
        const msg = item.msg
        if (!msg) continue
        if (msg.videoMessage) {
            return {
                content: msg.videoMessage,
                mediaType: 'video',
                mime: msg.videoMessage.mimetype || 'video/mp4',
                seconds: Number(msg.videoMessage.seconds) || 0,
                isQuoted: item.isQuoted
            }
        }
        if (msg.audioMessage) {
            return {
                content: msg.audioMessage,
                mediaType: 'audio',
                mime: msg.audioMessage.mimetype || 'audio/ogg',
                seconds: Number(msg.audioMessage.seconds) || 0,
                isQuoted: item.isQuoted
            }
        }
        if (msg.stickerMessage) {
            return {
                content: msg.stickerMessage,
                mediaType: 'sticker',
                mime: 'image/webp',
                seconds: 0,
                isQuoted: item.isQuoted
            }
        }
        if (msg.imageMessage) {
            return {
                content: msg.imageMessage,
                mediaType: 'image',
                mime: msg.imageMessage.mimetype || 'image/jpeg',
                seconds: 0,
                isQuoted: item.isQuoted
            }
        }
    }

    return null
}

async function downloadPayloadBuffer(m, targetMedia) {
    if (m.quoted && typeof m.quoted.download === 'function' && targetMedia.isQuoted) {
        try {
            const buf = await m.quoted.download()
            if (Buffer.isBuffer(buf) && buf.length > 0) return buf
        } catch (err) {}
    }

    try {
        const baileysModule = await import('@hiroosy/baileys-lite').catch(() => import('baileys'))
        const downloadFn = baileysModule.downloadContentFromMessage
        const stream = await downloadFn(targetMedia.content, targetMedia.mediaType)
        const chunks = []
        for await (const chunk of stream) chunks.push(chunk)
        return Buffer.concat(chunks)
    } catch (err) {}

    return null
}

function buildUsageHelp(usedPrefix, command) {
    return [
        '⌘ *𝗔𝗨𝗗𝗜𝗢 𝗦𝗧𝗜𝗖𝗞𝗘𝗥 𝗘𝗡𝗚𝗜𝗡𝗘* ⌘',
        '',
        '✦ *𝗢𝗩𝗘𝗥𝗩𝗜𝗘𝗪*',
        '> ◈ Generate a real, single-bubble WhatsApp Audio-Sticker (ملصق صوتي مدمج) that plays sound from the sticker itself when tapped.',
        '',
        '✦ *𝗠𝗘𝗧𝗛𝗢𝗗 𝟭: 𝗩𝗜𝗗𝗘𝗢 𝗖𝗟𝗜𝗣 (𝗙𝗔𝗦𝗧𝗘𝗦𝗧)*',
        '> ✦ Send a short video with `' + usedPrefix + command + '` in the caption, or reply to any video with `' + usedPrefix + command + '`.',
        '> ◈ The bot automatically turns the video frame into a 512×512 sticker and embeds the video sound track.',
        '',
        '✦ *𝗠𝗘𝗧𝗛𝗢𝗗 𝟮: 𝗖𝗨𝗦𝗧𝗢𝗠 𝗦𝗧𝗜𝗖𝗞𝗘𝗥 + 𝗩𝗢𝗜𝗖𝗘 𝗡𝗢𝗧𝗘*',
        '> ✦ 1. Reply to any image or sticker with `' + usedPrefix + command + '` to lock the visual.',
        '> ✦ 2. Within 90 seconds, reply to your voice note or audio with `' + usedPrefix + command + '` to fuse them into one audio-sticker.',
        '',
        '▷ _Works natively on modern WhatsApp clients supporting Field 134 audio-stickers._'
    ].join('\n')
}

export default async function handler(m, extra = {}) {
    const sock = extra.sock || extra.conn
    const usedPrefix = extra.usedPrefix || '.'
    const command = extra.command || 'sticksond'
    const chatId = m.chat || (m.key && m.key.remoteJid) || m.sender
    const senderId = m.sender || (m.key && m.key.participant) || chatId
    const pickKey = chatId + '|' + senderId

    const target = extractMediaCandidates(m)

    if (!target) {
        skipQuota(m, extra)
        return m.reply(buildUsageHelp(usedPrefix, command))
    }

    // Step A: Handle Sticker or Image locking (Custom visual pick)
    if (target.mediaType === 'sticker' || target.mediaType === 'image') {
        skipQuota(m, extra)
        const visualBuf = await downloadPayloadBuffer(m, target)
        if (!visualBuf || !visualBuf.length) {
            return m.reply('〘 ✕ 〙 *Could not download image/sticker visual payload.*')
        }

        pendingPicks.set(pickKey, {
            buf: visualBuf,
            mediaType: target.mediaType,
            timestamp: Date.now()
        })

        try {
            if (typeof sock.sendMessage === 'function' && m.key) {
                await sock.sendMessage(chatId, { react: { text: '🎵', key: m.key } })
            }
        } catch (err) {}

        return m.reply(
            [
                '〘 ✓ 〙 *Visual Sticker Locked*',
                '',
                '> ✦ *Next Step:* Reply to any voice note or audio track with `' + usedPrefix + command + '` within 90 seconds.',
                '> ◈ The bot will fuse your audio directly into this sticker.'
            ].join('\n')
        )
    }

    // Step B: Processing Video or Audio Input
    await m.reply(
        [
            '〘 ⏳ 〙 *Synthesizing Native Audio-Sticker...*',
            '',
            '> ◈ *Stage:* Encoding WebP visual + 48kHz Opus audio track into Field 134 envelope...'
        ].join('\n')
    )

    try {
        const rawMediaBuf = await downloadPayloadBuffer(m, target)
        if (!rawMediaBuf || !rawMediaBuf.length) {
            skipQuota(m, extra)
            throw new Error('Could not download media stream from WhatsApp.')
        }

        if (rawMediaBuf.length > MAX_SIZE) {
            skipQuota(m, extra)
            throw new Error('Media file exceeds the 25MB processing threshold.')
        }

        let stickerBuf = null
        let opusPayload = null

        if (target.mediaType === 'video') {
            // Direct Video: Convert frame to 512x512 WebP & extract Opus audio stream
            const [webpResult, opusResult] = await Promise.all([
                convertVideoToWebp(rawMediaBuf),
                convertVideoToOpus(rawMediaBuf)
            ])
            stickerBuf = webpResult
            opusPayload = opusResult
        } else if (target.mediaType === 'audio') {
            // Audio Message: Check for locked custom sticker or fallback to clean vector badge
            opusPayload = rawMediaBuf.subarray(0, 4).toString('ascii') === 'OggS'
                ? { buf: rawMediaBuf, mimetype: 'audio/ogg; codecs=opus' }
                : await convertVideoToOpus(rawMediaBuf)

            const existingPick = pendingPicks.get(pickKey)
            if (existingPick && (Date.now() - existingPick.timestamp <= PICK_TTL_MS)) {
                pendingPicks.delete(pickKey)
                if (existingPick.mediaType === 'sticker') {
                    stickerBuf = existingPick.buf
                } else {
                    stickerBuf = await convertVideoToWebp(existingPick.buf)
                }
            } else {
                stickerBuf = await runFFmpeg([
                    '-v', 'error',
                    '-i', 'pipe:0',
                    '-vf', 'scale=512:512',
                    '-c:v', 'libwebp',
                    '-f', 'webp',
                    'pipe:1'
                ], Buffer.from(DEFAULT_SVG_STICKER, 'utf8'))
            }
        }

        if (!stickerBuf || !opusPayload) {
            throw new Error('Failed to prepare sticker visual or Opus audio buffer.')
        }

        const webpInfo = parseWebp(stickerBuf)

        // Inject EXIF metadata
        try {
            stickerBuf = addStickerExif(stickerBuf, buildExifPayload(STICKER_CREDIT))
        } catch (exifErr) {}

        // Upload both assets encrypted to WhatsApp MMG servers in parallel
        const [audioEnc, stickerEnc] = await Promise.all([
            uploadEncrypted(sock, opusPayload.buf, 'audio'),
            uploadEncrypted(sock, stickerBuf, 'sticker')
        ])

        const baileysModule = await import('@hiroosy/baileys-lite').catch(() => import('baileys'))
        const proto = baileysModule.proto
        if (!proto || !proto.Message) {
            throw new Error('Baileys Protobuf engine is not available on this host.')
        }

        const mediaDomainInfo = (key) => ld(74, Buffer.concat([
            Buffer.from([0x08, 0x01]),
            ld(2, key)
        ]))

        const audioBytes = Buffer.concat([
            Buffer.from(proto.Message.AudioMessage.encode(
                proto.Message.AudioMessage.create({
                    url: audioEnc.url,
                    mimetype: opusPayload.mimetype,
                    fileSha256: audioEnc.fileSha256,
                    fileEncSha256: audioEnc.fileEncSha256,
                    fileLength: audioEnc.fileLength,
                    mediaKey: audioEnc.mediaKey,
                    directPath: audioEnc.directPath,
                    mediaKeyTimestamp: audioEnc.mediaKeyTimestamp
                })
            ).finish()),
            ld(17, mediaDomainInfo(audioEnc.mediaKey))
        ])

        const stickerBase = Buffer.concat([
            Buffer.from(proto.Message.StickerMessage.encode(
                proto.Message.StickerMessage.create({
                    url: stickerEnc.url,
                    fileSha256: stickerEnc.fileSha256,
                    fileEncSha256: stickerEnc.fileEncSha256,
                    mediaKey: stickerEnc.mediaKey,
                    mimetype: 'image/webp',
                    height: webpInfo.height || 512,
                    width: webpInfo.width || 512,
                    directPath: stickerEnc.directPath,
                    fileLength: stickerEnc.fileLength,
                    mediaKeyTimestamp: stickerEnc.mediaKeyTimestamp,
                    isAnimated: Boolean(webpInfo.isAnimated),
                    stickerSentTs: Date.now()
                })
            ).finish()),
            ld(17, Buffer.concat([
                mediaDomainInfo(stickerEnc.mediaKey),
                ld(82, varint(13001))
            ]))
        ])

        // Field 134: FutureProof containing Sticker + child Audio stream
        const futureProofBody = ld(
            1,
            ld(26, Buffer.concat([
                stickerBase,
                ld(26, audioBytes)
            ]))
        )

        const RAW_KEY = Symbol('rawAudioStickerFields')
        const payload = proto.Message.create({
            messageContextInfo: {
                messageSecret: crypto.randomBytes(32)
            }
        })
        payload[RAW_KEY] = [[134, futureProofBody]]

        const originalEncode = proto.Message.encode
        proto.Message.encode = function (msg, writer) {
            const outWriter = originalEncode.call(this, msg, writer)
            if (msg && msg[RAW_KEY]) {
                for (const pair of msg[RAW_KEY]) {
                    outWriter.uint32(pair[0] * 8 + 2).bytes(pair[1])
                }
            }
            return outWriter
        }

        try {
            await sock.relayMessage(chatId, payload, {})
        } finally {
            proto.Message.encode = originalEncode
        }
    } catch (err) {
        skipQuota(m, extra)
        await m.reply(
            [
                '〘 ✕ 〙 *Audio-Sticker Creation Failed*',
                '',
                '> ✦ *Reason:* ' + (err && err.message ? err.message : 'Unexpected Protobuf/FFmpeg error.'),
                '> ◈ *Tip:* Ensure the video contains an audio track and FFmpeg is installed on the host.',
                '',
                '▷ _No daily limit was deducted for this request._'
            ].join('\n')
        )
    }
}

handler.help = ['sticksond', 'stickeraudio', 'soundsticker']
handler.tags = ['sticker', 'tools']
handler.command = /^(sticksond|sticksound|stickeraudio|audiosticker|sndstk|v2as)$/i
handler.limit = 1