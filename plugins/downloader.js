import { existsSync, statSync, createReadStream } from 'node:fs';
import path from 'node:path';
import {
    extractUrl,
    detectPlatform,
    probeMedia,
    downloadMedia,
    downloadDocument,
    downloadSmart,
    describeResult,
    safeUnlink
} from '../lib/downloader.js';

// -------------------------------------------------------------
// SETTINGS
// -------------------------------------------------------------
const MAX_BATCH_URLS = 3;          // maximum links processed per message
const SEND_AS_MEDIA_MAX_MB = 95;   // above this size, video is sent as document
const HARD_LIMIT_MB = 1900;        // WhatsApp upload ceiling
const busyUsers = new Set();

// -------------------------------------------------------------
// COMMAND MODES
// -------------------------------------------------------------
const MODE_BY_COMMAND = {
    tiktok: 'video',
    tt: 'video',
    ig: 'video',
    igdl: 'video',
    fb: 'video',
    fbdl: 'video',
    snapchat: 'video',
    snap: 'video',
    media: 'video',
    dlmp3: 'audio',
    dlaudio: 'audio',
    any: 'smart',
    universal: 'smart',
    custom: 'smart',
    all: 'smart',
    download: 'smart',
    dl: 'smart',
    get: 'smart',
    doc: 'document',
    document: 'document',
    playinfo: 'info',
    ytinfo: 'info'
};

const MODE_LABEL = {
    video: 'Video Stream',
    audio: 'Audio Extract (MP3)',
    smart: 'Universal Engine',
    document: 'Original File',
    info: 'Media Probe'
};

// -------------------------------------------------------------
// HELPERS
// -------------------------------------------------------------
function fmtSize(bytes) {
    const mb = bytes / 1048576;
    if (mb >= 1) return mb.toFixed(2) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function fmtDuration(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600);
    const mi = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pm = mi < 10 ? '0' + mi : '' + mi;
    const ps = s < 10 ? '0' + s : '' + s;
    return h > 0 ? h + ':' + pm + ':' + ps : pm + ':' + ps;
}

function progressBar(step, total) {
    let out = '';
    for (let i = 0; i < total; i++) {
        out += i < step ? '▰' : '▱';
    }
    return out;
}

function clip(value, max) {
    const s = String(value || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function platformName(url) {
    try {
        const p = detectPlatform(url);
        if (!p) return 'Web';
        const s = String(p);
        return s.charAt(0).toUpperCase() + s.slice(1);
    } catch (e) {
        return 'Web';
    }
}

/**
 * Collect up to MAX_BATCH_URLS unique links from args, text and quoted message
 */
function collectUrls(m, args, text) {
    const pool = [];
    pool.push((args || []).join(' '));
    pool.push(text || '');
    pool.push((m.quoted && m.quoted.text) ? m.quoted.text : '');

    const found = [];
    const rx = /https?:\/\/[^\s<>"']+/gi;
    for (const chunk of pool) {
        const matches = String(chunk).match(rx) || [];
        for (const raw of matches) {
            const clean = raw.replace(/[),.;!?]+$/, '');
            if (!found.includes(clean)) found.push(clean);
        }
    }

    if (!found.length) {
        for (const chunk of pool) {
            const single = extractUrl(chunk);
            if (single && !found.includes(single)) found.push(single);
        }
    }
    return found.slice(0, MAX_BATCH_URLS);
}

// -------------------------------------------------------------
// UI CARDS
// -------------------------------------------------------------
function usageCard(prefix) {
    let t = '';
    t += '⌘ *𝗨𝗡𝗜𝗩𝗘𝗥𝗦𝗔𝗟 𝗗𝗢𝗪𝗡𝗟𝗢𝗔𝗗𝗘𝗥* ⌘\n\n';
    t += '✦ *𝗦𝗢𝗖𝗜𝗔𝗟 𝗣𝗟𝗔𝗧𝗙𝗢𝗥𝗠𝗦*\n';
    t += '> ✦ *TikTok:* ' + prefix + 'tiktok <url>\n';
    t += '> ✦ *Instagram:* ' + prefix + 'ig <url>\n';
    t += '> ✦ *Facebook:* ' + prefix + 'fb <url>\n';
    t += '> ✦ *Snapchat:* ' + prefix + 'snapchat <url>\n\n';
    t += '✦ *𝗦𝗠𝗔𝗥𝗧 𝗠𝗢𝗗𝗘𝗦*\n';
    t += '> ◈ *Universal:* ' + prefix + 'any <url>\n';
    t += '> ◈ *Auto Detect:* ' + prefix + 'download <url>\n';
    t += '> ◈ *Audio Only (MP3):* ' + prefix + 'dlmp3 <url>\n';
    t += '> ◈ *Original File:* ' + prefix + 'doc <url>\n';
    t += '> ◈ *Media Probe:* ' + prefix + 'playinfo <url>\n\n';
    t += '▷ _Paste up to ' + MAX_BATCH_URLS + ' links in one message, or reply to a message that contains a link._';
    return t;
}

function statusCard(platform, modeLabel, stepText, step, total) {
    let t = '';
    t += '⌘ *𝗠𝗘𝗗𝗜𝗔 𝗘𝗡𝗚𝗜𝗡𝗘* ⌘\n\n';
    t += '✦ *𝗟𝗜𝗩𝗘 𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*\n';
    t += '> ✦ *Platform:* ' + platform + '\n';
    t += '> ✦ *Mode:* ' + modeLabel + '\n';
    t += '> ◈ *Stage:* ' + stepText + '\n';
    t += '> ◈ *Progress:* ' + progressBar(step, total) + '\n\n';
    t += '〘 ⏳ 〙 *Working, please wait...*';
    return t;
}

function resultCard(platform, modeLabel, result, sizeBytes, seconds, index, count) {
    let details = '';
    try {
        const d = describeResult(result);
        if (typeof d === 'string' && d.trim()) details = clip(d.replace(/\*/g, ''), 160);
    } catch (e) {}

    let t = '';
    t += '⌘ *𝗗𝗢𝗪𝗡𝗟𝗢𝗔𝗗 𝗖𝗢𝗠𝗣𝗟𝗘𝗧𝗘* ⌘\n\n';
    t += '✦ *𝗣𝗔𝗬𝗟𝗢𝗔𝗗*\n';
    t += '> ✦ *Platform:* ' + platform + '\n';
    t += '> ✦ *Mode:* ' + modeLabel + '\n';
    t += '> ✦ *File:* ' + clip(result.fileName || path.basename(result.file || 'media'), 45) + '\n';
    t += '> ✦ *Size:* ' + fmtSize(sizeBytes) + '\n';
    t += '> ◈ *Time:* ' + seconds + 's\n';
    if (count > 1) t += '> ◈ *Batch:* ' + index + ' / ' + count + '\n';
    if (details) t += '> ◈ *Info:* ' + details + '\n';
    t += '\n〘 ✓ 〙 *Delivered successfully.*';
    return t;
}

function errorCard(title, reason, prefix) {
    let t = '';
    t += '〘 ✕ 〙 *' + title + '*\n\n';
    t += '> ◈ *Reason:* ' + clip(reason, 200) + '\n\n';
    t += '▷ _Check the link is public, then try ' + prefix + 'any <url> for the universal engine._';
    return t;
}

// -------------------------------------------------------------
// MESSAGE EDIT HELPER (silent fallback if edit is unsupported)
// -------------------------------------------------------------
async function editStatus(conn, m, statusMsg, text) {
    try {
        const key = statusMsg && statusMsg.key ? statusMsg.key : null;
        if (key) {
            await conn.sendMessage(m.chat, { text: text, edit: key });
            return true;
        }
    } catch (e) {}
    return false;
}

// -------------------------------------------------------------
// SENDER (streams from disk, falls back to document on failure)
// -------------------------------------------------------------
async function deliverFile(m, conn, result, caption, forceDocument) {
    if (!result || !result.file || !existsSync(result.file)) {
        throw new Error('Downloaded file is missing on disk.');
    }

    const sizeBytes = statSync(result.file).size;
    const sizeMb = sizeBytes / 1048576;
    if (sizeMb > HARD_LIMIT_MB) {
        throw new Error('File is ' + sizeMb.toFixed(0) + ' MB and exceeds the WhatsApp upload limit.');
    }

    const quoted = { quoted: m.raw || m };
    const makeStream = () => createReadStream(result.file);
    const fileName = result.fileName || path.basename(result.file);
    const mime = result.mime || 'application/octet-stream';
    const kind = result.kind || 'video';

    const sendAsDocument = async (note) => {
        await conn.sendMessage(m.chat, {
            document: { stream: makeStream() },
            mimetype: mime,
            fileName: fileName,
            caption: note ? caption + '\n\n▷ _Sent as document: ' + clip(note, 80) + '_' : caption
        }, quoted);
    };

    if (forceDocument || kind === 'document') {
        await sendAsDocument('');
        return sizeBytes;
    }

    try {
        if (kind === 'audio') {
            await conn.sendMessage(m.chat, {
                audio: { stream: makeStream() },
                mimetype: 'audio/mpeg',
                fileName: fileName,
                ptt: false
            }, quoted);
            await conn.sendMessage(m.chat, { text: caption }, quoted);
        } else if (kind === 'image') {
            await conn.sendMessage(m.chat, {
                image: { stream: makeStream() },
                caption: caption
            }, quoted);
        } else if (sizeMb > SEND_AS_MEDIA_MAX_MB) {
            await sendAsDocument('large file');
        } else {
            await conn.sendMessage(m.chat, {
                video: { stream: makeStream() },
                mimetype: 'video/mp4',
                fileName: fileName,
                caption: caption
            }, quoted);
        }
    } catch (err) {
        await sendAsDocument(err.message || 'media send failed');
    }

    return sizeBytes;
}

// -------------------------------------------------------------
// SINGLE LINK PIPELINE
// -------------------------------------------------------------
async function processLink(m, conn, url, mode, index, count, prefix) {
    const platform = platformName(url);
    const modeLabel = MODE_LABEL[mode] || 'Download';
    const startTime = Date.now();
    let result = null;

    let statusMsg = null;
    try {
        statusMsg = await m.reply(statusCard(platform, modeLabel, 'Resolving link', 1, 4));
    } catch (e) {}

    try {
        await editStatus(conn, m, statusMsg, statusCard(platform, modeLabel, 'Downloading media', 2, 4));

        if (mode === 'document') {
            result = await downloadDocument(url);
        } else if (mode === 'smart') {
            result = await downloadSmart(url);
        } else if (mode === 'audio') {
            result = await downloadMedia(url, { audio: true });
        } else {
            result = await downloadMedia(url, { audio: false });
        }

        await editStatus(conn, m, statusMsg, statusCard(platform, modeLabel, 'Uploading to chat', 3, 4));

        const sizeBytes = existsSync(result.file) ? statSync(result.file).size : 0;
        const seconds = ((Date.now() - startTime) / 1000).toFixed(1);
        const caption = resultCard(platform, modeLabel, result, sizeBytes, seconds, index, count);

        await deliverFile(m, conn, result, caption, mode === 'document');

        await editStatus(conn, m, statusMsg, statusCard(platform, modeLabel, 'Completed', 4, 4));
        return true;
    } catch (err) {
        console.error('[Downloader Error]:', err);
        const text = errorCard('Download Failed', err.message || 'Unknown error', prefix);
        const edited = await editStatus(conn, m, statusMsg, text);
        if (!edited) await m.reply(text).catch(() => {});
        return false;
    } finally {
        try {
            if (result && result.file) safeUnlink(result.file);
        } catch (e) {}
    }
}

// -------------------------------------------------------------
// PROBE (media info card with thumbnail)
// -------------------------------------------------------------
async function runProbe(m, conn, url, prefix) {
    const platform = platformName(url);
    try {
        const info = await probeMedia(url);

        let t = '';
        t += '⌘ *𝗠𝗘𝗗𝗜𝗔 𝗣𝗥𝗢𝗕𝗘* ⌘\n\n';
        t += '✦ *𝗠𝗘𝗧𝗔𝗗𝗔𝗧𝗔*\n';
        t += '> ✦ *Title:* ' + clip(info.title || 'Untitled Media', 80) + '\n';
        t += '> ✦ *Platform:* ' + (info.platform || platform) + '\n';
        if (info.duration) t += '> ✦ *Duration:* ' + fmtDuration(info.duration) + '\n';
        if (info.source) t += '> ◈ *Engine:* ' + info.source + '\n';
        t += '> ◈ *Link:* ' + url + '\n\n';
        t += '▷ _Use ' + prefix + 'any <url> to download this media._';

        if (info.thumbnail) {
            try {
                await conn.sendMessage(m.chat, {
                    image: { url: info.thumbnail },
                    caption: t
                }, { quoted: m.raw || m });
                return;
            } catch (e) {}
        }
        await m.reply(t);
    } catch (err) {
        await m.reply(errorCard('Probe Failed', err.message || 'Unable to read media metadata.', prefix));
    }
}

// -------------------------------------------------------------
// MAIN HANDLER
// -------------------------------------------------------------
let handler = async (m, { conn, command, args, text, usedPrefix }) => {
    const cmd = String(command || '').toLowerCase();
    const mode = MODE_BY_COMMAND[cmd] || 'smart';
    const urls = collectUrls(m, args, text);

    if (!urls.length) {
        return m.reply(usageCard(usedPrefix));
    }

    if (mode === 'info') {
        return runProbe(m, conn, urls[0], usedPrefix);
    }

    const lockKey = m.chat + ':' + m.sender;
    if (busyUsers.has(lockKey)) {
        return m.reply('〘 ⚠ 〙 *A download is already running for you.*\n▷ _Please wait until it finishes._');
    }
    busyUsers.add(lockKey);

    try {
        await m.react?.('⏳').catch(() => {});

        let okCount = 0;
        for (let i = 0; i < urls.length; i++) {
            const ok = await processLink(m, conn, urls[i], mode, i + 1, urls.length, usedPrefix);
            if (ok) okCount++;
        }

        await m.react?.(okCount > 0 ? '✓' : '✕').catch(() => {});
    } catch (err) {
        console.error('[Downloader Fatal]:', err);
        await m.react?.('✕').catch(() => {});
        await m.reply(errorCard('Downloader Error', err.message || 'Unexpected failure.', usedPrefix));
    } finally {
        busyUsers.delete(lockKey);
    }
};

handler.help = ['tiktok <url>', 'ig <url>', 'fb <url>', 'snapchat <url>', 'any <url>', 'download <url>', 'dlmp3 <url>', 'doc <url>', 'playinfo <url>'];
handler.tags = ['downloader'];
handler.command = [
    'tiktok', 'tt',
    'ig', 'igdl',
    'fb', 'fbdl',
    'snapchat', 'snap',
    'any', 'universal', 'custom', 'all',
    'download', 'dl', 'get',
    'media',
    'dlmp3', 'dlaudio',
    'doc', 'document',
    'playinfo', 'ytinfo'
];
handler.cooldown = 8000;
handler.limit = false;

export default handler;