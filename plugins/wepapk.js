import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import config from '../config.js';

// -------------------------------------------------------------
// CONSTANTS & TIMEOUT SETTINGS
// -------------------------------------------------------------
const GATEWAY_TIMEOUT = 12_000;
const MAX_APK_MB = 120;

/**
 * Universal timeout-safe fetcher
 */
async function fetchSafe(url, options = {}, timeoutMs = GATEWAY_TIMEOUT) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            ...options,
            signal: controller.signal
        });
        return res;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Normalizes input text into a valid HTTPS URL and extracts optional custom app name
 */
function parseUrlAndName(input) {
    const raw = String(input || '').trim();
    if (!raw) return { valid: false };

    const parts = raw.split(/\s+/);
    let targetUrl = parts[0] || '';
    const customName = parts.slice(1).join(' ').trim();

    if (!/^https?:\/\//i.test(targetUrl)) {
        targetUrl = 'https://' + targetUrl;
    }

    try {
        const parsed = new URL(targetUrl);
        if (!parsed.hostname || !parsed.hostname.includes('.')) {
            return { valid: false };
        }
        return {
            valid: true,
            url: parsed.href,
            domain: parsed.hostname.replace(/^www\./i, ''),
            customName: customName || null
        };
    } catch (e) {
        return { valid: false };
    }
}

/**
 * Scrapes website title, theme color and high-resolution favicon
 */
async function extractMetadata(targetUrl, customName) {
    let title = customName || '';
    let iconUrl = '';

    try {
        const res = await fetchSafe(targetUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8'
            }
        }, 5000);

        if (res && res.ok) {
            const html = await res.text();

            if (!title) {
                const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
                const docTitle = html.match(/<title[^>]*>([^<]+)<\/title>/i);
                if (ogTitle && ogTitle[1]) title = ogTitle[1].trim();
                else if (docTitle && docTitle[1]) title = docTitle[1].trim();
            }

            const apple = html.match(/<link[^>]+rel=["']apple-touch-icon(?:-precomposed)?["'][^>]+href=["']([^"']+)["']/i);
            const fav = html.match(/<link[^>]+rel=["'](?:shortcut icon|icon)["'][^>]+href=["']([^"']+)["']/i);
            const ogImg = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);

            let detected = (apple && apple[1]) || (fav && fav[1]) || (ogImg && ogImg[1]) || '';
            if (detected) {
                if (detected.startsWith('//')) iconUrl = 'https:' + detected;
                else if (detected.startsWith('/')) {
                    const u = new URL(targetUrl);
                    iconUrl = u.origin + detected;
                } else if (!/^https?:\/\//i.test(detected)) {
                    const u = new URL(targetUrl);
                    iconUrl = u.origin + '/' + detected;
                } else {
                    iconUrl = detected;
                }
            }
        }
    } catch (e) {}

    const domain = new URL(targetUrl).hostname.replace(/^www\./i, '');
    if (!title) {
        title = domain.split('.')[0].toUpperCase();
    }
    if (!iconUrl) {
        iconUrl = 'https://www.google.com/s2/favicons?sz=256&domain_url=' + encodeURIComponent(targetUrl);
    }

    title = title.replace(/[^\w\s\-\.]+/gi, ' ').trim().slice(0, 32) || 'Web App';

    return {
        url: targetUrl,
        domain: domain,
        appName: title,
        iconUrl: iconUrl,
        packageId: 'com.saziki.' + domain.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 18)
    };
}

/**
 * Validates if buffer is a real ZIP/APK archive (Magic Bytes: 0x50 0x4B 0x03 0x04)
 */
function isValidApk(buffer) {
    if (!buffer || buffer.length < 50_000) return false;
    return buffer[0] === 0x50 && buffer[1] === 0x4b;
}

/**
 * Finds the most likely download link inside any JSON shape (the public APIs all
 * use different field names and change them often).
 */
function findDownloadUrl(node, depth = 0) {
    if (depth > 5 || node == null) return null;
    const found = [];
    const walk = (value, key, level) => {
        if (level > 5 || value == null) return;
        if (typeof value === 'string') {
            if (/^https?:\/\/\S+$/i.test(value)) found.push({ url: value, key: String(key || '').toLowerCase() });
        } else if (Array.isArray(value)) {
            value.forEach((v) => walk(v, key, level + 1));
        } else if (typeof value === 'object') {
            Object.entries(value).forEach(([k, v]) => walk(v, k, level + 1));
        }
    };
    walk(node, '', 0);
    const score = (f) =>
        (/\.apk(\?|$)/i.test(f.url) ? 4 : 0) +
        (/(download|apk)/.test(f.key) ? 2 : 0) +
        (/\.(png|jpe?g|webp|ico|gif|svg)(\?|$)/i.test(f.url) ? -5 : 0) +
        (/(icon|image|thumb|logo)/.test(f.key) ? -3 : 0);
    found.sort((x, y) => score(y) - score(x));
    return found[0] && score(found[0]) > -3 ? found[0].url : null;
}

/**
 * Cloud gateways. Extra ones can be added without touching the code:
 *   WEBAPK_API="https://host/api?url={url}&name={name}"  (comma separated list)
 */
function gatewayList(meta) {
    const u = encodeURIComponent(meta.url);
    const n = encodeURIComponent(meta.appName);
    const custom = String(process.env.WEBAPK_API || config.webapkApi || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .map((tpl, i) => ({ name: 'custom' + (i + 1), url: tpl.replace('{url}', u).replace('{name}', n) }));

    return [
        ...custom,
        { name: 'siputzx', url: 'https://api.siputzx.my.id/api/tools/web2apk?url=' + u },
        { name: 'delirius', url: 'https://api.delirius.lat/tools/web2apk?url=' + u + '&name=' + n },
        { name: 'widipe', url: 'https://widipe.com/web2apk?url=' + u },
        { name: 'vreden', url: 'https://api.vreden.my.id/api/web2apk?url=' + u },
        { name: 'botcahx', url: 'https://api.botcahx.eu.org/api/tools/web2apk?url=' + u + '&apikey=botcahx' },
        { name: 'agatz', url: 'https://api.agatz.xyz/api/web2apk?url=' + u }
    ];
}

async function tryGateway(gw) {
    const res = await fetchSafe(gw.url, { headers: { 'User-Agent': 'Mozilla/5.0 SazikiBot' } }, 15000);
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const raw = Buffer.from(await res.arrayBuffer());
    if (isValidApk(raw)) return raw; // API answered with the APK itself

    let json;
    try {
        json = JSON.parse(raw.toString('utf8'));
    } catch {
        throw new Error('invalid response (not JSON/APK)');
    }
    const link = findDownloadUrl(json);
    if (!link) throw new Error('no download link in response' + (json?.message || json?.error ? ': ' + String(json.message || json.error).slice(0, 60) : ''));

    const dl = await fetchSafe(link, {}, 45000);
    if (!dl.ok) throw new Error('download HTTP ' + dl.status);
    const buf = Buffer.from(await dl.arrayBuffer());
    if (!isValidApk(buf)) throw new Error('downloaded file is not an APK (' + buf.length + ' bytes)');
    return buf;
}

async function compileWebApk(meta) {
    const failures = [];
    for (const gw of gatewayList(meta)) {
        try {
            return await tryGateway(gw);
        } catch (e) {
            const reason = e?.name === 'AbortError' ? 'timeout' : (e?.cause?.code || e?.message || 'error');
            failures.push(gw.name + ': ' + reason);
            console.warn('[WebAPK] ' + gw.name + ' failed: ' + reason);
        }
    }
    throw new Error('All WebAPK compiler nodes failed.\n' + failures.map((f) => '> ' + f).join('\n'));
}

// -------------------------------------------------------------
// COMMAND HANDLER
// -------------------------------------------------------------
let handler = async (m, { conn, args, usedPrefix, command }) => {
    let input = (args || []).join(' ').trim();

    if (!input && m.quoted && m.quoted.text) {
        input = m.quoted.text.trim();
    }

    const parsed = parseUrlAndName(input);

    if (!parsed.valid) {
        let helpText = '';
        helpText += '⌘ *𝗪𝗘𝗕-𝗧𝗢-𝗔𝗣𝗞 𝗘𝗡𝗚𝗜𝗡𝗘* ⌘\n\n';
        helpText += '✦ *𝗨𝗦𝗔𝗚𝗘*\n';
        helpText += '> ◈ *Syntax:* `' + usedPrefix + command + ' <url> [App Name]`\n';
        helpText += '> ◈ *Example 1:* `' + usedPrefix + command + ' https://github.com GitHub Mobile`\n';
        helpText += '> ◈ *Example 2:* `' + usedPrefix + command + ' https://pinterest.com`\n';
        helpText += '> ◈ *Example 3:* `' + usedPrefix + command + ' sazikibot.spcfy.eu Saziki Web`\n\n';
        helpText += '✦ *𝗙𝗘𝗔𝗧𝗨𝗥𝗘𝗦*\n';
        helpText += '> ✦ Direct Android WebAPK package compilation\n';
        helpText += '> ✦ Chromium WebView with HTML5, Cookies & DOM Storage\n';
        helpText += '> ✦ Auto-extracts Favicons, App Title, and Metadata\n';
        helpText += '> ✦ Generates installable `.apk` packages for Android 5.0 to 15\n\n';
        helpText += '▷ _Send any website URL to generate your application._';
        return m.reply(helpText);
    }

    await m.react?.('⏳').catch(() => {});

    // Scrape site metadata
    const meta = await extractMetadata(parsed.url, parsed.customName);

    // Initial Telemetry Notification
    let statusText = '';
    statusText += '⌘ *𝗪𝗘𝗕-𝗧𝗢-𝗔𝗣𝗞 𝗖𝗢𝗠𝗣𝗜𝗟𝗘𝗥* ⌘\n\n';
    statusText += '✦ *𝗣𝗔𝗖𝗞𝗔𝗚𝗜𝗡𝗚 𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*\n';
    statusText += '> ✦ *Application:* ' + meta.appName + '\n';
    statusText += '> ✦ *Website URL:* ' + meta.url + '\n';
    statusText += '> ✦ *Target Package:* `' + meta.packageId + '`\n';
    statusText += '> ◈ *Status:* Synthesizing Android package...\n\n';
    statusText += '▷ _Compiling WebView assets. Please wait a moment..._';

    await m.reply(statusText);

    const startTime = Date.now();
    const tempDir = os.tmpdir();
    const runId = crypto.randomBytes(4).toString('hex');
    const safeFileName = meta.appName.replace(/[^a-zA-Z0-9_\-\.]/g, '_') + '.apk';
    const tempApkPath = path.join(tempDir, 'app_' + runId + '.apk');

    try {
        const apkBuffer = await compileWebApk(meta);

        if (apkBuffer.length / 1048576 > MAX_APK_MB) {
            throw new Error('Generated APK exceeds ' + MAX_APK_MB + ' MB limit.');
        }

        await fs.writeFile(tempApkPath, apkBuffer);

        const apkSizeMb = (apkBuffer.length / 1048576).toFixed(2);
        const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

        let deliveryCard = '';
        deliveryCard += '⌘ *𝗔𝗣𝗞 𝗖𝗢𝗠𝗣𝗜𝗟𝗔𝗧𝗜𝗢𝗡 𝗖𝗢𝗠𝗣𝗟𝗘𝗧𝗘* ⌘\n\n';
        deliveryCard += '✦ *𝗔𝗣𝗣 𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*\n';
        deliveryCard += '> ✦ *Application:* ' + meta.appName + '\n';
        deliveryCard += '> ✦ *Package ID:* `' + meta.packageId + '`\n';
        deliveryCard += '> ✦ *File Size:* ' + apkSizeMb + ' MB\n';
        deliveryCard += '> ✦ *Build Time:* ' + durationSec + 's\n';
        deliveryCard += '> ◈ *Target Platform:* Android Universal (ARM64 / x86_64)\n\n';
        deliveryCard += '〘 ✓ 〙 *Ready to install. Tap the file below to install on Android.*';

        const quotedMsg = m.raw || m;

        // Deliver as native Android APK document
        await conn.sendMessage(
            m.chat,
            {
                document: apkBuffer,
                mimetype: 'application/vnd.android.package-archive',
                fileName: safeFileName,
                caption: deliveryCard,
                contextInfo: {
                    externalAdReply: {
                        title: meta.appName,
                        body: 'Android WebAPK • ' + meta.domain,
                        thumbnailUrl: meta.iconUrl,
                        sourceUrl: meta.url,
                        mediaType: 1
                    }
                }
            },
            { quoted: quotedMsg }
        );

        await m.react?.('✓').catch(() => {});

    } catch (err) {
        console.error('[WebAPK Engine Error]:', err);
        await m.react?.('✕').catch(() => {});
        return m.reply('〘 ✕ 〙 *Compilation Failed:* ' + (err.message || 'Unable to build WebAPK package.'));
    } finally {
        try {
            if (existsSync(tempApkPath)) await fs.unlink(tempApkPath);
        } catch (e) {}
    }
};

handler.help = ['webapk <url> [name]', 'wepapk <url> [name]', 'web2apk <url>', 'wep2apk <url>'];
handler.tags = ['tools', 'downloader'];
handler.command = [
    'webapk',
    'wepapk',
    'web2apk',
    'wep2apk',
    'site2apk',
    'url2apk',
    'apkweb'
];
handler.limit = true;

export default handler