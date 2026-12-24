import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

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
        console.error('[Convert Plugin] Baileys library import failed:', e2.message);
    }
}

const execFileAsync = promisify(execFile);

/**
 * Execute FFmpeg with custom arguments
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
                reject(new Error('FFmpeg failed with code ' + code + ': ' + stderr.slice(-300)));
            }
        });
        proc.on('error', (err) => {
            reject(err);
        });
    });
}

/**
 * Extract audio/video track metadata via FFprobe
 */
async function probeMedia(filePath) {
    try {
        const { stdout } = await execFileAsync('ffprobe', [
            '-v', 'quiet',
            '-print_format', 'json',
            '-show_format',
            '-show_streams',
            filePath
        ]);
        const data = JSON.parse(stdout);
        const duration = parseFloat((data.format && data.format.duration) ? data.format.duration : 0);
        const bitrate = parseInt((data.format && data.format.bit_rate) ? data.format.bit_rate : 0, 10);
        const hasAudio = (data.streams || []).some((s) => s.codec_type === 'audio');
        const hasVideo = (data.streams || []).some((s) => s.codec_type === 'video' && s.codec_name !== 'png' && s.codec_name !== 'mjpeg');
        return { duration, bitrate, hasAudio, hasVideo };
    } catch (err) {
        return { duration: 0, bitrate: 0, hasAudio: false, hasVideo: false };
    }
}

/**
 * Format duration helper (MM:SS)
 */
function formatDuration(sec) {
    const s = Math.floor(sec || 0);
    const m = Math.floor(s / 60);
    const remainSec = s % 60;
    const strM = m < 10 ? '0' + m : '' + m;
    const strS = remainSec < 10 ? '0' + remainSec : '' + remainSec;
    return strM + ':' + strS;
}

/**
 * Bulletproof media resolver for @hiroosy/baileys-lite
 * Handles quoted messages, direct captioned messages, view-once, and ephemerals
 */
function resolveMediaMessage(m) {
    const candidates = [];
    if (m.quoted) candidates.push(m.quoted);
    candidates.push(m);

    for (const candidate of candidates) {
        let msg = candidate.message || candidate.msg || candidate;

        // Unpack nested WhatsApp containers
        if (msg.ephemeralMessage) msg = msg.ephemeralMessage.message || msg.ephemeralMessage;
        if (msg.viewOnceMessage) msg = msg.viewOnceMessage.message || msg.viewOnceMessage;
        if (msg.viewOnceMessageV2) msg = msg.viewOnceMessageV2.message || msg.viewOnceMessageV2;
        if (msg.documentWithCaptionMessage) msg = msg.documentWithCaptionMessage.message || msg.documentWithCaptionMessage;

        const video = msg.videoMessage || (candidate.mtype === 'videoMessage' ? (candidate.msg || msg) : null);
        const audio = msg.audioMessage || (candidate.mtype === 'audioMessage' ? (candidate.msg || msg) : null);
        const doc = msg.documentMessage || (candidate.mtype === 'documentMessage' ? (candidate.msg || msg) : null);

        // Check if Video
        if (video && (video.mimetype || video.directPath || video.url)) {
            return {
                type: 'video',
                downloadType: 'video',
                mimetype: video.mimetype || 'video/mp4',
                mediaObj: video,
                holder: candidate
            };
        }

        // Check if Audio
        if (audio && (audio.mimetype || audio.directPath || audio.url)) {
            return {
                type: 'audio',
                downloadType: 'audio',
                mimetype: audio.mimetype || 'audio/ogg',
                mediaObj: audio,
                holder: candidate
            };
        }

        // Check if Document containing Video or Audio
        if (doc && doc.mimetype) {
            if (/video/i.test(doc.mimetype)) {
                return {
                    type: 'video',
                    downloadType: 'document',
                    mimetype: doc.mimetype,
                    mediaObj: doc,
                    holder: candidate
                };
            }
            if (/audio/i.test(doc.mimetype)) {
                return {
                    type: 'audio',
                    downloadType: 'document',
                    mimetype: doc.mimetype,
                    mediaObj: doc,
                    holder: candidate
                };
            }
        }

        // Fallback root attribute inspection
        const mime = (candidate.mimetype || (candidate.msg && candidate.msg.mimetype) || '').toLowerCase();
        if (mime.includes('video')) {
            return {
                type: 'video',
                downloadType: 'video',
                mimetype: mime,
                mediaObj: candidate.msg || candidate,
                holder: candidate
            };
        }
        if (mime.includes('audio')) {
            return {
                type: 'audio',
                downloadType: 'audio',
                mimetype: mime,
                mediaObj: candidate.msg || candidate,
                holder: candidate
            };
        }
    }

    return null;
}

/**
 * Universal buffer downloader for @hiroosy/baileys-lite
 */
async function fetchMediaBuffer(resolved, conn) {
    // 1. Try native helper method if present on object
    if (resolved.holder && typeof resolved.holder.download === 'function') {
        return await resolved.holder.download();
    }
    // 2. Try connection helper
    if (conn && typeof conn.downloadMediaMessage === 'function') {
        return await conn.downloadMediaMessage(resolved.holder);
    }
    // 3. Fallback to stream extraction
    if (downloadContentFromMessage) {
        const stream = await downloadContentFromMessage(resolved.mediaObj, resolved.downloadType);
        let buffer = Buffer.from([]);
        for await (const chunk of stream) {
            buffer = Buffer.concat([buffer, chunk]);
        }
        return buffer;
    }
    throw new Error('No media downloader available in current environment.');
}

let handler = async (m, { conn, args, usedPrefix, command }) => {
    const resolved = resolveMediaMessage(m);

    // Guide panel if no audio or video was found
    if (!resolved) {
        let helpText = '';
        helpText += '⌘ *𝗠𝗘𝗗𝗜𝗔 𝗖𝗢𝗡𝗩𝗘𝗥𝗧𝗘𝗥 𝗘𝗡𝗚𝗜𝗡𝗘* ⌘\n\n';
        helpText += '✦ *𝗔𝗩𝗔𝗜𝗟𝗔𝗕𝗟𝗘 𝗠𝗢𝗗𝗘𝗦*\n';
        helpText += '> ◈ *Video to Audio:* Send/reply to a video with *' + usedPrefix + 'toaudio* or *' + usedPrefix + 'convert*\n';
        helpText += '> ◈ *Video to Voice Note:* Send/reply to a video with *' + usedPrefix + 'tovn* or *' + usedPrefix + 'convert vn*\n';
        helpText += '> ◈ *Audio to Video (Spectrum):* Send/reply to audio with *' + usedPrefix + 'tovideo* or *' + usedPrefix + 'convert*\n\n';
        helpText += '✦ *𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗔𝗟𝗜𝗔𝗦𝗘𝗦*\n';
        helpText += '> ✦ *' + usedPrefix + 'convert* - Auto-detect and invert media\n';
        helpText += '> ✦ *' + usedPrefix + 'toaudio* / *' + usedPrefix + 'tomp3* - Extract MP3 (320 kbps)\n';
        helpText += '> ✦ *' + usedPrefix + 'tovn* / *' + usedPrefix + 'toptt* - Convert to WhatsApp Voice Note\n';
        helpText += '> ✦ *' + usedPrefix + 'tovideo* / *' + usedPrefix + 'tomp4* - Synthesize spectrum MP4\n\n';
        helpText += '▷ _Supported formats: MP4, MOV, MKV, WebM, MP3, M4A, OGG, WAV, FLAC, Opus._';
        return m.reply(helpText);
    }

    const cmd = (command || '').toLowerCase();
    const subArg = (args[0] || '').toLowerCase();
    const wantsVoiceNote = cmd === 'tovn' || cmd === 'toptt' || subArg === 'vn' || subArg === 'ptt' || subArg === 'voice';
    const forceAudio = cmd === 'toaudio' || cmd === 'tomp3' || wantsVoiceNote;
    const forceVideo = cmd === 'tovideo' || cmd === 'tomp4';

    const runId = crypto.randomBytes(6).toString('hex');
    const tempDir = os.tmpdir();
    const inputExt = resolved.type === 'video' ? '.mp4' : '.ogg';
    const inputPath = path.join(tempDir, 'in_' + runId + inputExt);
    const outputPath = path.join(tempDir, 'out_' + runId);
    const cleanFiles = [inputPath];

    await m.reply('〘 ⏳ 〙 *Processing media conversion, please wait...*');

    try {
        const mediaBuffer = await fetchMediaBuffer(resolved, conn);
        if (!mediaBuffer || mediaBuffer.length === 0) {
            return m.reply('〘 ✕ 〙 *Download Error:* Received empty media buffer.');
        }

        await fs.writeFile(inputPath, mediaBuffer);
        const probe = await probeMedia(inputPath);
        const startTime = Date.now();

        // ---------------------------------------------------------
        // SCENARIO 1: VIDEO -> AUDIO / VOICE NOTE
        // ---------------------------------------------------------
        if ((resolved.type === 'video' && !forceVideo) || forceAudio) {
            if (!probe.hasAudio) {
                return m.reply('〘 ✕ 〙 *Conversion Error:* Video does not contain an audio stream.');
            }

            const targetAudioFile = outputPath + (wantsVoiceNote ? '.opus' : '.mp3');
            cleanFiles.push(targetAudioFile);

            if (wantsVoiceNote) {
                // WhatsApp Native Voice Note (48kHz Mono Opus)
                await runFFmpeg([
                    '-y',
                    '-i', inputPath,
                    '-vn',
                    '-c:a', 'libopus',
                    '-b:a', '64k',
                    '-vbr', 'on',
                    '-compression_level', '10',
                    '-ar', '48000',
                    '-ac', '1',
                    targetAudioFile
                ]);
            } else {
                // High-Fidelity MP3 Audio (320kbps Stereo)
                await runFFmpeg([
                    '-y',
                    '-i', inputPath,
                    '-vn',
                    '-c:a', 'libmp3lame',
                    '-b:a', '320k',
                    '-ar', '44100',
                    '-ac', '2',
                    targetAudioFile
                ]);
            }

            const outBuffer = await fs.readFile(targetAudioFile);
            const renderTime = ((Date.now() - startTime) / 1000).toFixed(2);

            let statusCard = '';
            statusCard += '⌘ *𝗩𝗜𝗗𝗘𝗢 𝗧𝗢 𝗔𝗨𝗗𝗜𝗢 𝗖𝗢𝗡𝗩𝗘𝗥𝗧𝗘𝗗* ⌘\n\n';
            statusCard += '✦ *𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*\n';
            statusCard += '> ✦ *Type:* ' + (wantsVoiceNote ? 'PTT Voice Note (Opus)' : 'HQ Audio (MP3)') + '\n';
            statusCard += '> ✦ *Duration:* ' + formatDuration(probe.duration) + '\n';
            statusCard += '> ✦ *Bitrate:* ' + (wantsVoiceNote ? '64 kbps (Mono)' : '320 kbps (Stereo)') + '\n';
            statusCard += '> ◈ *Render Speed:* ' + renderTime + 's\n\n';
            statusCard += '〘 ✓ 〙 *Audio extracted successfully.*';

            if (wantsVoiceNote) {
                await conn.sendMessage(m.chat, {
                    audio: outBuffer,
                    mimetype: 'audio/ogg; codecs=opus',
                    ptt: true
                }, { quoted: m });
            } else {
                await conn.sendMessage(m.chat, {
                    audio: outBuffer,
                    mimetype: 'audio/mp4',
                    ptt: false,
                    fileName: 'audio_' + runId + '.mp3',
                    caption: statusCard
                }, { quoted: m });
            }
            return;
        }

        // ---------------------------------------------------------
        // SCENARIO 2: AUDIO -> VIDEO (CYBER SPECTRUM SYNTHESIS)
        // ---------------------------------------------------------
        if (resolved.type === 'audio' || forceVideo) {
            const targetVideoFile = outputPath + '.mp4';
            cleanFiles.push(targetVideoFile);

            // Obsidian background with Neon Lime (#a3e635) and Sky Cyan (#38bdf8) spectrum waves
            const filterGraph = '[0:a]showwaves=s=1280x720:mode=cline:colors=0xa3e635@0.9|0x38bdf8@0.9:scale=cbrt,format=yuv420p[v]';

            await runFFmpeg([
                '-y',
                '-i', inputPath,
                '-filter_complex', filterGraph,
                '-map', '[v]',
                '-map', '0:a',
                '-c:v', 'libx264',
                '-preset', 'veryfast',
                '-crf', '22',
                '-c:a', 'aac',
                '-b:a', '192k',
                '-pix_fmt', 'yuv420p',
                '-shortest',
                targetVideoFile
            ]);

            const outBuffer = await fs.readFile(targetVideoFile);
            const renderTime = ((Date.now() - startTime) / 1000).toFixed(2);

            let statusCard = '';
            statusCard += '⌘ *𝗔𝗨𝗗𝗜𝗢 𝗧𝗢 𝗩𝗜𝗗𝗘𝗢 𝗦𝗬𝗡𝗧𝗛𝗘𝗦𝗜𝗭𝗘𝗗* ⌘\n\n';
            statusCard += '✦ *𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*\n';
            statusCard += '> ✦ *Resolution:* 1280x720 HD\n';
            statusCard += '> ✦ *Duration:* ' + formatDuration(probe.duration) + '\n';
            statusCard += '> ✦ *Visualizer:* Neon Cline Spectrum\n';
            statusCard += '> ✦ *Audio Codec:* AAC 192 kbps\n';
            statusCard += '> ◈ *Render Speed:* ' + renderTime + 's\n\n';
            statusCard += '〘 ✓ 〙 *Spectrum video rendered successfully.*';

            await conn.sendMessage(m.chat, {
                video: outBuffer,
                mimetype: 'video/mp4',
                caption: statusCard
            }, { quoted: m });
            return;
        }

    } catch (error) {
        console.error('[Converter Error]:', error);
        return m.reply('〘 ✕ 〙 *Conversion Failed:* ' + (error.message || 'Unknown processing error.'));
    } finally {
        for (const file of cleanFiles) {
            try {
                if (existsSync(file)) {
                    await fs.unlink(file);
                }
            } catch (err) {}
        }
    }
};

handler.help = ['convert', 'toaudio', 'tovideo', 'tovn', 'tomp3', 'tomp4'];
handler.tags = ['converter'];
handler.command = /^(convert|toaudio|tovideo|tovn|tomp3|tomp4|toptt)$/i;
handler.limit = true;

export default handler;