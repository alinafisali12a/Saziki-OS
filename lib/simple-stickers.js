import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { execFile, spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import * as S from './simple-shared.js'
const { getTmpDir, FFMPEG_PATH, execFileAsync, proto, jidDecode, areJidsSameUser, generateForwardMessageContent, generateWAMessageFromContent, prepareWAMessageMedia, encryptedStream, getBinaryNodeChild, S_WHATSAPP_NET, generateMessageIDV2, generateWAMessageContent, fileTypeFromBuffer, jimp, JSZip, toReadable, pickHidden, omitHidden, formatIntlNumber, nullish, getStore, jidNormalizedUser, getContentType, downloadContentFromMessage, extractMessageContent } = S

export async function toImageBuffer(input) {
    if (Buffer.isBuffer(input)) return input
    if (typeof input === 'string' && /^https?:\/\//i.test(input)) {
        const res = await fetch(input)
        if (!res.ok) throw new Error(`Failed to fetch image: ${res.status} ${res.statusText}`)
        return Buffer.from(await res.arrayBuffer())
    }
    if (typeof input === 'string') return input
    throw new Error('Unsupported input type for image buffer (expected Buffer, URL, or file path)')
}
export function parseRiffChunks(buffer) {
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
        throw new Error('Not a valid WebP file')
    }
    const chunks = []
    let offset = 12
    while (offset < buffer.length) {
        const fourCC = buffer.toString('ascii', offset, offset + 4)
        const size = buffer.readUInt32LE(offset + 4)
        const dataStart = offset + 8
        const data = buffer.subarray(dataStart, dataStart + size)
        chunks.push({ fourCC, data })
        offset = dataStart + size + (size % 2)
    }
    return chunks
}
export function buildWebpFromChunks(chunks) {
    const parts = []
    for (const { fourCC, data } of chunks) {
        const size = data.length
        const header = Buffer.alloc(8)
        header.write(fourCC, 0, 'ascii')
        header.writeUInt32LE(size, 4)
        parts.push(header, data)
        if (size % 2 !== 0) parts.push(Buffer.from([0]))
    }
    const body = Buffer.concat(parts)
    const riffHeader = Buffer.alloc(12)
    riffHeader.write('RIFF', 0, 'ascii')
    riffHeader.writeUInt32LE(body.length + 4, 4)
    riffHeader.write('WEBP', 8, 'ascii')
    return Buffer.concat([riffHeader, body])
}
export function setWebpExifChunk(webpBuffer, exifBuffer) {
    const chunks = parseRiffChunks(webpBuffer)
    const filtered = chunks.filter(c => c.fourCC !== 'EXIF')
    filtered.push({ fourCC: 'EXIF', data: exifBuffer })
    const vp8xIndex = filtered.findIndex(c => c.fourCC === 'VP8X')
    if (vp8xIndex !== -1) {
        const vp8x = Buffer.from(filtered[vp8xIndex].data)
        vp8x[0] = vp8x[0] | 0x08
        filtered[vp8xIndex] = { fourCC: 'VP8X', data: vp8x }
    } else {
        const vp8Chunk = filtered.find(c => c.fourCC === 'VP8 ' || c.fourCC === 'VP8L')
        if (vp8Chunk) {
            const { width, height } = getWebpDimensions(vp8Chunk)
            const vp8x = Buffer.alloc(10)
            vp8x[0] = 0x08
            vp8x.writeUIntLE(width - 1, 4, 3)
            vp8x.writeUIntLE(height - 1, 7, 3)
            filtered.unshift({ fourCC: 'VP8X', data: vp8x })
        }
    }
    filtered.sort((a, b) => (a.fourCC === 'VP8X' ? -1 : b.fourCC === 'VP8X' ? 1 : 0))
    return buildWebpFromChunks(filtered)
}
export function getWebpExifChunk(webpBuffer) {
    const chunks = parseRiffChunks(webpBuffer)
    const exifChunk = chunks.find(c => c.fourCC === 'EXIF')
    return exifChunk ? Buffer.from(exifChunk.data) : null
}
export function getWebpDimensions({ fourCC, data }) {
    if (fourCC === 'VP8 ') {
        const width = data.readUInt16LE(6) & 0x3fff
        const height = data.readUInt16LE(8) & 0x3fff
        return { width, height }
    }
    if (fourCC === 'VP8L') {
        const b = data
        const width = 1 + (((b[2] & 0x3f) << 8) | b[1])
        const height = 1 + (((b[4] & 0x0f) << 10) | (b[3] << 2) | ((b[2] & 0xc0) >> 6))
        return { width, height }
    }
    return { width: 512, height: 512 }
}
export async function stickerConvert(img, url, categories = ['']) {
    if (url) {
        let res = await fetch(url)
        if (res.status !== 200) throw await res.text()
        img = Buffer.from(await res.arrayBuffer())
    }
    const type = await fileTypeFromBuffer(img) || {
        mime: 'application/octet-stream',
        ext: 'bin'
    }
    if (type.ext == 'bin') throw new Error('Unsupported file type')
    if (/webp/i.test(type.mime)) return img
    const tmpDir = getTmpDir()
    const tmp = path.join(tmpDir, `${+new Date()}.${type.ext}`)
    const out = `${tmp}.webp`
    await fs.promises.writeFile(tmp, img)
    try {
        const args = ['-y']
        if (/video/i.test(type.mime)) args.push('-f', type.ext)
        args.push(
            '-i', tmp,
            '-vcodec', 'libwebp',
            '-vf', `scale='min(320,iw)':min'(320,ih)':force_original_aspect_ratio=decrease,fps=15, pad=320:320:-1:-1:color=white@0.0, split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse`,
            out
        )
        await execFileAsync(FFMPEG_PATH, args)
    } catch (err) {
        fs.promises.unlink(tmp).catch(() => {})
        throw err
    }
    fs.promises.unlink(tmp).catch(() => {})
    const webpBuffer = await fs.promises.readFile(out)
    fs.promises.unlink(out).catch(() => {})
    return webpBuffer
}
export async function stickerAddExif(webpSticker, packname, author, categories = [''], extra = {}) {
    const stickerPackId = crypto.randomBytes(32).toString('hex')
    const json = { 'sticker-pack-id': stickerPackId, 'sticker-pack-name': packname, 'sticker-pack-publisher': author, 'emojis': categories, ...extra }
    let exifAttr = Buffer.from([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00])
    let jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8')
    let exif = Buffer.concat([exifAttr, jsonBuffer])
    exif.writeUIntLE(jsonBuffer.length, 14, 4)
    try {
        return setWebpExifChunk(webpSticker, exif)
    } catch {
        return webpSticker
    }
}
export function stickerToB64Url(buffer) {
    return Buffer.from(buffer)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '')
}
export function stickerIsWebP(buffer) {
    return buffer.length >= 12 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
}
export function stickerIsAnimatedWebP(buffer) {
    if (!stickerIsWebP(buffer)) return false
    let offset = 12
    while (offset < buffer.length - 8) {
        const chunk = buffer.toString('ascii', offset, offset + 4)
        const size = buffer.readUInt32LE(offset + 4)
        if (chunk === 'VP8X' && (buffer[offset + 8] & 0x02)) return true
        if (chunk === 'ANIM' || chunk === 'ANMF') return true
        offset += 8 + size + (size % 2)
    }
    return false
}
export function classifyStickerPackItem(buffer, stickerMessage) {
    if (stickerMessage?.isLottie) {
        return { ext: 'json', mimetype: 'application/json', isAnimated: true, isLottie: true }
    }
    return { ext: 'webp', mimetype: 'image/webp', isAnimated: stickerIsAnimatedWebP(buffer), isLottie: false }
}
export const STICKER_ANIM_MAX_BYTES = 480 * 1024
export const STICKER_ANIM_PROFILES = [
    { fps: 12, quality: 50 },
    { fps: 10, quality: 35 },
    { fps: 8, quality: 25 },
]
export const STICKER_NICE_PATH = fs.existsSync('/usr/bin/nice') ? '/usr/bin/nice' : null
export async function runStickerFfmpeg(args) {
    const bin = STICKER_NICE_PATH || FFMPEG_PATH
    const pre = STICKER_NICE_PATH ? ['-n', '10', FFMPEG_PATH] : []
    await execFileAsync(bin, [...pre, '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '1', '-filter_threads', '1', ...args], { maxBuffer: 1024 * 1024 * 16 })
}
export async function withStickerTmp(buffer, ext, fn) {
    const tmpDir = getTmpDir()
    const base = path.join(tmpDir, `stk_${Date.now()}_${Math.random().toString(36).slice(2)}`)
    const input = `${base}.${ext || 'bin'}`
    const cleanup = [input]
    try {
        await fs.promises.writeFile(input, buffer)
        return await fn(input, (suffix) => {
            const f = `${base}${suffix}`
            cleanup.push(f)
            return f
        })
    } finally {
        for (const f of cleanup) fs.promises.unlink(f).catch(() => {})
    }
}
export async function convertToAnimatedWebp(buffer, ext) {
    const isWebm = ext === 'webm' || ext === 'mkv'
    return await withStickerTmp(buffer, ext, async (input, tmpName) => {
        const out = tmpName('.webp')
        let best = null
        for (const { fps, quality } of STICKER_ANIM_PROFILES) {
            const vf = [
                `fps=${fps}`,
                'scale=512:512:force_original_aspect_ratio=decrease:flags=bilinear',
                'format=rgba',
                'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0',
                'setsar=1',
            ].join(',')
            const encode = ['-vf', vf, '-vcodec', 'libwebp_anim', '-lossless', '0', '-q:v', String(quality), '-compression_level', '0', '-loop', '0', '-an', '-vsync', '0', out]
            if (isWebm) {
                try {
                    await runStickerFfmpeg(['-t', '10', '-c:v', 'libvpx-vp9', '-i', input, ...encode])
                } catch {
                    await runStickerFfmpeg(['-t', '10', '-i', input, ...encode])
                }
            } else {
                await runStickerFfmpeg(['-t', '10', '-i', input, ...encode])
            }
            best = await fs.promises.readFile(out)
            if (best.length <= STICKER_ANIM_MAX_BYTES) break
        }
        return best
    })
}
export async function stickerFirstFramePng(buffer, ext) {
    const isWebm = ext === 'webm' || ext === 'mkv'
    return await withStickerTmp(buffer, ext, async (input, tmpName) => {
        const out = tmpName('.png')
        const tail = ['-frames:v', '1', out]
        if (isWebm) {
            try {
                await runStickerFfmpeg(['-c:v', 'libvpx-vp9', '-i', input, ...tail])
            } catch {
                await runStickerFfmpeg(['-i', input, ...tail])
            }
        } else {
            await runStickerFfmpeg(['-i', input, ...tail])
        }
        return await fs.promises.readFile(out)
    })
}
export async function makeStickerTrayFromAny(buffer) {
    try {
        const type = await fileTypeFromBuffer(buffer).catch(() => null)
        const isVideo = type && (/video/i.test(type.mime) || type.ext === 'gif' || type.ext === 'webm')
        const source = isVideo ? await stickerFirstFramePng(buffer, type.ext) : buffer
        return await jimp.resize(source, 252, 252, { fit: 'cover', out: 'webp' })
    } catch {
        return null
    }
}
export async function ensureStickerIsWebp(buffer, stickerMessage) {
    if (stickerMessage?.isLottie) return buffer
    if (stickerIsWebP(buffer)) return buffer
    const type = await fileTypeFromBuffer(buffer).catch(() => null)
    if (type && (/video/i.test(type.mime) || type.ext === 'gif')) {
        return await convertToAnimatedWebp(buffer, type.ext)
    }
    return await jimp.resize(buffer, 512, 512, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0, alpha: 0 },
        out: 'webp',
    })
}
export async function resolveStickerToBuffer(input) {
    if (!input) throw new Error('Media is empty')
    if (Buffer.isBuffer(input)) return input
    if (typeof input === 'string') return resolveStickerToBuffer({ url: input })
    if (input.buffer && Buffer.isBuffer(input.buffer)) return input.buffer
    if (input.url) {
        const url = input.url
        if (typeof url !== 'string') throw new Error('invalid url')
        if (/^data:/i.test(url)) {
            const base64 = url.split(',')[1] ?? ''
            return Buffer.from(base64, 'base64')
        }
        if (/^https?:\/\//i.test(url)) {
            const res = await fetch(url)
            if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`)
            return Buffer.from(await res.arrayBuffer())
        }
        return await fs.promises.readFile(url)
    }
    throw new Error('Unrecognized media format (requires url/buffer)')
}
export async function uploadStickerToServer(conn, buffer, { hkdf, mediaPath, mediaKey = crypto.randomBytes(32) }) {
    const expanded = Buffer.from(
        crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(32), Buffer.from(hkdf), 112),
    )
    const iv = expanded.subarray(0, 16)
    const cipherKey = expanded.subarray(16, 48)
    const macKey = expanded.subarray(48, 80)
    const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
    const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()])
    const mac = crypto
        .createHmac('sha256', macKey)
        .update(iv)
        .update(encrypted)
        .digest()
        .subarray(0, 10)
    const encBuffer = Buffer.concat([encrypted, mac])
    const fileSha256 = crypto.createHash('sha256').update(buffer).digest()
    const fileEncSha256 = crypto.createHash('sha256').update(encBuffer).digest()
    const iq = await conn.query({
        tag: 'iq',
        attrs: {
            id: conn.generateMessageTag?.() ?? Date.now().toString(),
            to: 's.whatsapp.net',
            type: 'set',
            xmlns: 'w:m',
        },
        content: [{ tag: 'media_conn', attrs: {} }],
    })
    const mediaConn = iq.content?.find(v => v.tag === 'media_conn')
    if (!mediaConn) throw new Error('media_conn not found')
    const auth = mediaConn.attrs?.auth
    if (!auth) throw new Error('auth media_conn not found')
    const hosts = (mediaConn.content || [])
        .filter(v => v.tag === 'host')
        .map(v => v.attrs?.hostname)
        .filter(Boolean)
    if (!hosts.length) throw new Error('upload host not found')
    const token = encodeURIComponent(
        fileEncSha256.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''),
    )
    let lastError
    for (const host of hosts) {
        try {
            const json = await new Promise((resolve, reject) => {
                const url = new URL(
                    `https://${host}${mediaPath}/${token}?auth=${encodeURIComponent(auth)}&token=${token}`,
                )
                const req = https.request(
                    {
                        hostname: url.hostname,
                        port: 443,
                        path: url.pathname + url.search,
                        method: 'POST',
                        headers: {
                            Origin: 'https://web.whatsapp.com',
                            Referer: 'https://web.whatsapp.com/',
                            'Content-Type': 'application/octet-stream',
                            'Content-Length': encBuffer.length,
                        },
                    },
                    (res) => {
                        let body = ''
                        res.on('data', c => body += c)
                        res.on('end', () => {
                            if (res.statusCode < 200 || res.statusCode >= 300) {
                                return reject(new Error(`Upload failed with status ${res.statusCode}: ${body}`))
                            }
                            try {
                                resolve(JSON.parse(body))
                            } catch {
                                reject(new Error(`Response is not JSON: ${body}`))
                            }
                        })
                    },
                )
                req.on('error', reject)
                req.write(encBuffer)
                req.end()
            })
            const directPath = json.direct_path ?? json.directPath ?? json.url ?? json.path
            if (!directPath) throw new Error('directPath not found')
            return {
                mediaKey,
                fileLength: buffer.length,
                fileSha256,
                fileEncSha256,
                directPath,
                ...json,
            }
        } catch (e) {
            lastError = e
        }
    }
    throw lastError ?? new Error('All upload hosts failed')
}
export async function buildStickerPackMessage(conn, items, { trayBuffer, name, publisher, description } = {}) {
    if (!items?.length) throw new Error('Pack cannot be empty')
    const zip = new JSZip()
    const stickersMetadata = []
    for (const item of items) {
        const stampedBuffer = (!item.isLottie && item.mimetype === 'image/webp')
            ? await stickerAddExif(item.buffer, name || 'Sticker Pack', publisher || '')
            : item.buffer
        const fileName = `${stickerToB64Url(crypto.createHash('sha256').update(stampedBuffer).digest())}.${item.ext}`
        zip.file(fileName, stampedBuffer)
        stickersMetadata.push({
            fileName,
            isAnimated: item.isAnimated,
            emojis: [''],
            accessibilityLabel: '',
            isLottie: item.isLottie,
            mimetype: item.mimetype,
        })
    }
    const trayIconFileName = 'tray_icon.webp'
    let resolvedTray = trayBuffer ? await makeStickerTrayFromAny(trayBuffer) : null
    if (!resolvedTray) {
        for (const it of items) {
            if (it.isLottie) continue
            resolvedTray = await makeStickerTrayFromAny(it.source || it.buffer)
            if (resolvedTray) break
        }
    }
    if (!resolvedTray) resolvedTray = await jimp.create(252, 252, 0x00000000).getBuffer('image/webp')
    zip.file(trayIconFileName, resolvedTray)
    const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' })
    const packUpload = await uploadStickerToServer(conn, archive, {
        hkdf: 'WhatsApp Sticker Pack Keys',
        mediaPath: '/mms/sticker-pack',
    })
    const thumbnailBuffer = await jimp.resize(resolvedTray, 252, 252, { fit: 'cover', out: 'jpeg' })
    const thumbUpload = await uploadStickerToServer(conn, thumbnailBuffer, {
        hkdf: 'WhatsApp Sticker Pack Thumbnail Keys',
        mediaPath: '/mms/thumbnail-sticker-pack',
        mediaKey: packUpload.mediaKey,
    })
    return {
        messageContextInfo: {
            messageSecret: crypto.randomBytes(32),
        },
        stickerPackMessage: {
            stickerPackId: 'Pack_' + crypto.randomBytes(8).toString('hex'),
            name: name || 'Sticker Pack',
            publisher: publisher || '',
            packDescription: description || '',
            stickers: stickersMetadata,
            fileLength: packUpload.fileLength,
            fileSha256: packUpload.fileSha256,
            fileEncSha256: packUpload.fileEncSha256,
            mediaKey: packUpload.mediaKey,
            directPath: packUpload.directPath,
            mediaKeyTimestamp: Math.floor(Date.now() / 1000),
            stickerPackSize: packUpload.fileLength,
            stickerPackOrigin: 2,
            trayIconFileName,
            thumbnailDirectPath: thumbUpload.directPath,
            thumbnailSha256: thumbUpload.fileSha256,
            thumbnailEncSha256: thumbUpload.fileEncSha256,
            thumbnailHeight: 252,
            thumbnailWidth: 252,
            imageDataHash: thumbUpload.fileSha256.toString('base64'),
        },
    }
}
export function installSendStickerPack(conn) {
    conn.sendStickerPack = async (jid, options = {}, quoted) => {
        const { cover, stickers, name, publisher, description, concurrency = 1 } = options
        if (!stickers?.length) throw new Error('stickers cannot be empty')
        const results = new Array(stickers.length).fill(null)
        let cursor = 0
        const worker = async () => {
            while (cursor < stickers.length) {
                const i = cursor++
                const s = stickers[i]
                const descriptor = s?.data ?? s
                try {
                    const source = await resolveStickerToBuffer(descriptor)
                    const buffer = await ensureStickerIsWebp(source, s)
                    const type = classifyStickerPackItem(buffer, s)
                    results[i] = { buffer, source: (i < 3 && buffer !== source) ? source : undefined, ...type }
                } catch {}
            }
        }
        await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, stickers.length)) }, worker))
        const items = results.filter(Boolean)
        if (!items.length) throw new Error('All stickers failed to process')
        let trayBuffer
        if (cover) {
            try {
                const first = stickers[0]?.data ?? stickers[0]
                trayBuffer = (cover.url && first?.url === cover.url && results[0])
                    ? (results[0].source ?? results[0].buffer)
                    : await resolveStickerToBuffer(cover)
            } catch {}
        }
        const message = await buildStickerPackMessage(conn, items, {
            trayBuffer,
            name,
            publisher,
            description,
        })
        return conn.relayMessage(jid, message, { ...(quoted ? { quoted } : {}), ...pickHidden(options) })
    }
    return conn
}

