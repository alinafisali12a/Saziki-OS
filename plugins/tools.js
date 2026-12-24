import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import config from '../config.js';

// Dynamically resolve downloadContentFromMessage from @hiroosy/baileys-lite
let downloadContentFromMessage = null;
try {
    const baileysModule = await import('@hiroosy/baileys-lite');
    downloadContentFromMessage = baileysModule.downloadContentFromMessage;
} catch (e1) {
    try {
        const baileysModule = await import('@whiskeysockets/baileys');
        downloadContentFromMessage = baileysModule.downloadContentFromMessage;
    } catch (e2) {
        console.error('[Sticker Plugin] Baileys import failed:', e2.message);
    }
}

const cleanDigits = (val) => String(val || '').replace(/\D/g, '');

/**
 * Execute FFmpeg process
 */
function runFFmpeg(args) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args);
        let stderr = '';
        proc.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
        });
        proc.on('close', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error('FFmpeg error (code ' + code + '): ' + stderr.slice(-300)));
            }
        });
        proc.on('error', (err) => {
            reject(err);
        });
    });
}

/**
 * Build WhatsApp Sticker EXIF Metadata Chunk
 */
function injectWebpExif(webpBuffer, packname, author) {
    const json = {
        'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
        'sticker-pack-name': packname || config.botName || 'Saziki Bot',
        'sticker-pack-publisher': author || config.author || 'alinafis',
        'emojis': ['⚡']
    };

    const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
    const exifHeader = Buffer.from([
        0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    exifHeader.writeUInt32LE(jsonBuffer.length, 14);

    const exifData = Buffer.concat([exifHeader, jsonBuffer]);
    let exifChunkLen = exifData.length;
    let pad = exifChunkLen % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
    let exifHeaderChunk = Buffer.from('EXIF');
    let lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(exifChunkLen, 0);
    const fullExifChunk = Buffer.concat([exifHeaderChunk, lenBuf, exifData, pad]);

    if (webpBuffer.slice(0, 4).toString() === 'RIFF' && webpBuffer.slice(8, 12).toString() === 'WEBP') {
        const chunkType = webpBuffer.slice(12, 16).toString();
        if (chunkType === 'VP8X') {
            webpBuffer[20] = webpBuffer[20] | 0x08; // Set EXIF bit flag
            const result = Buffer.concat([webpBuffer, fullExifChunk]);
            result.writeUInt32LE(result.length - 8, 4);
            return result;
        }
    }
    return webpBuffer;
}

/**
 * Universal media resolver for Baileys Lite
 */
function resolveMediaMessage(m) {
    const candidates = [];
    if (m.quoted) candidates.push(m.quoted);
    candidates.push(m);

    for (const candidate of candidates) {
        let msg = candidate.message || candidate.msg || candidate;

        if (msg.ephemeralMessage) msg = msg.ephemeralMessage.message || msg.ephemeralMessage;
        if (msg.viewOnceMessage) msg = msg.viewOnceMessage.message || msg.viewOnceMessage;
        if (msg.viewOnceMessageV2) msg = msg.viewOnceMessageV2.message || msg.viewOnceMessageV2;
        if (msg.documentWithCaptionMessage) msg = msg.documentWithCaptionMessage.message || msg.documentWithCaptionMessage;

        const image = msg.imageMessage || (candidate.mtype === 'imageMessage' ? (candidate.msg || msg) : null);
        const video = msg.videoMessage || (candidate.mtype === 'videoMessage' ? (candidate.msg || msg) : null);
        const sticker = msg.stickerMessage || (candidate.mtype === 'stickerMessage' ? (candidate.msg || msg) : null);

        if (image && (image.mimetype || image.directPath || image.url)) {
            return { type: 'image', downloadType: 'image', mediaObj: image, holder: candidate };
        }
        if (video && (video.mimetype || video.directPath || video.url)) {
            return { type: 'video', downloadType: 'video', mediaObj: video, holder: candidate };
        }
        if (sticker && (sticker.mimetype || sticker.directPath || sticker.url)) {
            return { type: 'sticker', downloadType: 'sticker', mediaObj: sticker, holder: candidate };
        }

        const mime = (candidate.mimetype || (candidate.msg && candidate.msg.mimetype) || '').toLowerCase();
        if (mime.includes('image')) return { type: 'image', downloadType: 'image', mediaObj: candidate.msg || candidate, holder: candidate };
        if (mime.includes('video')) return { type: 'video', downloadType: 'video', mediaObj: candidate.msg || candidate, holder: candidate };
        if (mime.includes('webp')) return { type: 'sticker', downloadType: 'sticker', mediaObj: candidate.msg || candidate, holder: candidate };
    }
    return null;
}

/**
 * Universal buffer downloader
 */
async function fetchMediaBuffer(resolved, conn) {
    if (resolved.holder && typeof resolved.holder.download === 'function') {
        return await resolved.holder.download();
    }
    if (conn && typeof conn.downloadMediaMessage === 'function') {
        return await conn.downloadMediaMessage(resolved.holder);
    }
    if (downloadContentFromMessage) {
        const stream = await downloadContentFromMessage(resolved.mediaObj, resolved.downloadType);
        let buffer = Buffer.from([]);
        for await (const chunk of stream) {
            buffer = Buffer.concat([buffer, chunk]);
        }
        return buffer;
    }
    throw new Error('No media downloader available.');
}

const buildVCard = (number, name, org = config.botName || 'Saziki Bot') => {
    const digits = cleanDigits(number);
    return [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${name}`,
        `ORG:${org};`,
        `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
        'END:VCARD'
    ].join('\n');
};

const sendOwnerContacts = async (conn, chat, owners, quoted) => {
    const validOwners = (owners || []).map(cleanDigits).filter(Boolean);
    if (!validOwners.length) return false;

    if (typeof conn.sendContact === 'function') {
        try {
            const contactList = validOwners.map((num, idx) => [
                num,
                idx === 0 ? `${config.author || 'Owner'} (${config.botName})` : `Owner #${idx + 1}`
            ]);
            await conn.sendContact(chat, contactList, quoted);
            return true;
        } catch (e) {}
    }

    const contacts = validOwners.map((num, idx) => {
        const displayName = idx === 0 ? `${config.author || 'Owner'} • ${config.botName}` : `${config.botName} Owner #${idx + 1}`;
        return { displayName, vcard: buildVCard(num, displayName) };
    });

    await conn.sendMessage(chat, {
        contacts: {
            displayName: contacts.length === 1 ? contacts[0].displayName : `${config.botName} Owners`,
            contacts
        }
    }, { quoted });
    return true;
};

const handler = async (m, { conn, command, args, usedPrefix, plugins, commands }) => {
    const cmd = command.toLowerCase();
    const quotedMsg = m.raw || m;

    switch (cmd) {
        case 'sticker':
        case 'stiker':
        case 's': {
            const resolved = resolveMediaMessage(m);

            if (!resolved) {
                return m.reply(
                    [
                        '⌘ *𝗦𝗧𝗜𝗖𝗞𝗘𝗥 𝗠𝗔𝗞𝗘𝗥* ⌘',
                        '',
                        `> ◈ *Usage:* Send or reply to an image/video with *${usedPrefix}${cmd}*`,
                        '> ◈ *Supported:* Static Images, Animated GIFs, Short Videos'
                    ].join('\n')
                );
            }

            await m.react?.('⏳').catch(() => {});

            const runId = crypto.randomBytes(6).toString('hex');
            const tempDir = os.tmpdir();
            const inputExt = resolved.type === 'video' ? '.mp4' : (resolved.type === 'image' ? '.png' : '.webp');
            const inputPath = path.join(tempDir, 'stk_in_' + runId + inputExt);
            const outputPath = path.join(tempDir, 'stk_out_' + runId + '.webp');
            const cleanFiles = [inputPath, outputPath];

            try {
                const buffer = await fetchMediaBuffer(resolved, conn);
                if (!buffer || buffer.length === 0) {
                    await m.react?.('✕').catch(() => {});
                    return m.reply('〘 ✕ 〙 *Download Failed*\n▷ _Unable to read media buffer._');
                }

                await fs.writeFile(inputPath, buffer);

                // Convert Image or Video into a WhatsApp 512x512 WebP Sticker
                if (resolved.type === 'video') {
                    // Maximum 6 seconds, 15 fps, scale & pad with transparent background
                    await runFFmpeg([
                        '-y',
                        '-t', '6',
                        '-i', inputPath,
                        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
                        '-c:v', 'libwebp',
                        '-lossless', '0',
                        '-qscale', '40',
                        '-preset', 'default',
                        '-loop', '0',
                        '-an',
                        '-vsync', '0',
                        outputPath
                    ]);
                } else {
                    // Static image to 512x512 WebP
                    await runFFmpeg([
                        '-y',
                        '-i', inputPath,
                        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
                        '-c:v', 'libwebp',
                        '-lossless', '0',
                        '-qscale', '75',
                        '-preset', 'default',
                        '-an',
                        outputPath
                    ]);
                }

                let finalWebpBuffer = await fs.readFile(outputPath);

                // Inject EXIF Metadata (Pack Name & Author)
                try {
                    finalWebpBuffer = injectWebpExif(
                        finalWebpBuffer,
                        config.botName || 'Saziki Bot',
                        config.author || 'alinafis'
                    );
                } catch (exifErr) {
                    console.error('[Sticker EXIF Warning]:', exifErr.message);
                }

                await conn.sendMessage(m.chat, { sticker: finalWebpBuffer }, { quoted: quotedMsg });
                await m.react?.('✓').catch(() => {});

            } catch (err) {
                console.error('[Sticker Render Error]:', err);
                await m.react?.('✕').catch(() => {});
                return m.reply('〘 ✕ 〙 *Conversion Failed*\n▷ _Error processing media with FFmpeg._');
            } finally {
                for (const file of cleanFiles) {
                    try {
                        if (existsSync(file)) await fs.unlink(file);
                    } catch (e) {}
                }
            }
            break;
        }

        case 'getpp':
        case 'profile': {
            let target = m.mentionedJid?.[0] || m.quoted?.sender;
            if (!target && args[0]) {
                const digits = cleanDigits(args[0]);
                if (digits.length >= 7) target = `${digits}@s.whatsapp.net`;
            }
            if (!target) target = m.sender;

            const userTag = target.split('@')[0];

            try {
                const url = await conn.profilePictureUrl(target, 'image').catch(() => null);
                if (!url) {
                    return m.reply('〘 ✕ 〙 *Profile Picture Unavailable*\n▷ _This user has no profile photo or their privacy settings hide it._');
                }

                await conn.sendMessage(
                    m.chat,
                    {
                        image: { url },
                        caption: [
                            '⌘ *𝗣𝗥𝗢𝗙𝗜𝗟𝗘 𝗣𝗜𝗖𝗧𝗨𝗥𝗘* ⌘',
                            '',
                            `> ✦ *User:* @${userTag}`,
                            `> ✦ *JID:* \`${target}\``
                        ].join('\n'),
                        mentions: [target]
                    },
                    { quoted: quotedMsg }
                );
            } catch (e) {
                return m.reply('〘 ✕ 〙 *Fetch Error*\n▷ _Unable to retrieve profile picture._');
            }
            break;
        }

        case 'id':
        case 'cekid': {
            const lines = [
                '⌘ *𝗜𝗗𝗘𝗡𝗧𝗜𝗧𝗬 & 𝗖𝗛𝗔𝗧 𝗜𝗡𝗙𝗢* ⌘',
                '',
                `> ✦ *Chat ID:* \`${m.chat}\``,
                `> ✦ *Sender JID:* \`${m.sender}\``,
                m.senderPn ? `> ✦ *Phone Number:* \`+${m.senderPn}\`` : null,
                m.senderLid ? `> ✦ *LID Identity:* \`${m.senderLid}@lid\`` : null,
                `> ✦ *Chat Type:* ${m.isGroup ? 'Group Chat' : 'Private Chat'}`,
                m.isGroup ? `> ◈ *User Admin:* ${m.senderIsAdmin ? 'Yes ✓' : 'No ✕'}` : null,
                m.isGroup ? `> ◈ *Bot Admin:* ${m.botIsAdmin ? 'Yes ✓' : 'No ✕'}` : null,
                '',
                '▷ _Use these identifiers for debugging or configuration._'
            ].filter(Boolean);

            return m.reply(lines.join('\n'));
        }

        case 'owner':
        case 'creator': {
            const owners = config.ownerNumbers || [];
            if (!owners.length) {
                return m.reply('〘 ✕ 〙 *No Owner Configured*\n▷ _Owner contact information is not set in config.js._');
            }
            await sendOwnerContacts(conn, m.chat, owners, quotedMsg);
            break;
        }

        case 'about':
        case 'bot': {
            const totalPlugins = plugins?.size || 0;
            const totalCommands = commands?.size || 0;
            const ownersFormatted = (config.ownerNumbers || []).map((n) => `+${cleanDigits(n)}`).join(', ');

            const lines = [
                `⌘ *${(config.botName || 'SAZIKI BOT').toUpperCase()}* ⌘`,
                '',
                `> ✦ *Description:* ${config.description || 'Multi-Device WhatsApp Assistant'}`,
                `> ✦ *Version:* v${config.version || '2.5.0'}`,
                `> ✦ *Author:* ${config.author || 'alinafis'}`,
                `> ✦ *Primary Prefix:* \`${config.prefix || '.'}\``,
                `> ✦ *Loaded Modules:* ${totalPlugins} Plugins (${totalCommands} Commands)`,
                `> ✦ *Owner:* ${ownersFormatted || 'None'}`,
                config.channelUrl ? `> ◈ *Channel:* ${config.channelUrl}` : null,
                '',
                `▷ _Type *${usedPrefix}menu* to explore all available commands._`
            ].filter(Boolean);

            return m.reply(lines.join('\n'));
        }

        case 'report':
        case 'bug': {
            const reportText = args.join(' ').trim();
            if (!reportText) {
                return m.reply(
                    [
                        '〘 ✕ 〙 *𝗠𝗜𝗦𝗦𝗜𝗡𝗚 𝗥𝗘𝗣𝗢𝗥𝗧 𝗠𝗘𝗦𝗦𝗔𝗚𝗘*',
                        '',
                        `> ◈ *Usage:* ${usedPrefix}${cmd} <describe the issue>`,
                        `> ◈ *Example:* ${usedPrefix}${cmd} The video converter timed out.`
                    ].join('\n')
                );
            }

            const owners = (config.ownerNumbers || []).map(cleanDigits).filter(Boolean);
            if (!owners.length) {
                return m.reply('〘 ✕ 〙 *Delivery Error*\n▷ _No owner number is configured to receive reports._');
            }

            const payload = [
                '⌘ *𝗡𝗘𝗪 𝗨𝗦𝗘𝗥 𝗥𝗘𝗣𝗢𝗥𝗧* ⌘',
                '',
                `> ✦ *From:* ${m.pushName || 'User'} (\`${m.senderPn ? '+' + m.senderPn : m.sender}\`)`,
                `> ✦ *Chat:* \`${m.chat}\``,
                `> ✦ *Message:* ${reportText}`,
                '',
                '▷ _Sent via the automated report system._'
            ].join('\n');

            for (const ownerNum of owners) {
                await conn.sendMessage(`${ownerNum}@s.whatsapp.net`, { text: payload }).catch(() => {});
            }

            return m.reply(
                [
                    '〘 ✓ 〙 *𝗥𝗘𝗣𝗢𝗥𝗧 𝗦𝗨𝗕𝗠𝗜𝗧𝗧𝗘𝗗*',
                    '',
                    '> ✦ *Status:* Delivered to Bot Owner',
                    '',
                    '▷ _Thank you for helping improve Saziki Bot._'
                ].join('\n')
            );
        }
    }
};

handler.help = ['sticker', 'getpp [@user]', 'id', 'owner', 'about', 'report <text>'];
handler.tags = ['tools', 'main'];
handler.command = [
    'sticker',
    'stiker',
    's',
    'getpp',
    'profile',
    'id',
    'cekid',
    'owner',
    'creator',
    'about',
    'bot',
    'report',
    'bug'
];

export default handler;