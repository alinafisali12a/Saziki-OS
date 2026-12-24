import fs from 'fs'
import path from 'path'
import planStore from '../lib/planStore.js'
import logger from '../lib/print.js'

/* ------------------------------------------------------------------ */
/* Messages (Arabic) and card helpers                                  */
/* ------------------------------------------------------------------ */

const PANEL = '⌘ *𝗞𝗔𝗡𝗕𝗔𝗡 𝗣𝗟𝗔𝗡𝗡𝗘𝗥* ⌘'
const STATUS_AR = { todo: 'قيد الانتظار', doing: 'قيد التنفيذ', done: 'مكتملة' }
const SCOPE_AR = { personal: 'شخصي', group: 'مجموعة' }

const ERRORS = {
    no_board: 'لا توجد لوحة نشطة. أنشئ مشروعًا أولاً.',
    empty_title: 'اكتب اسم المشروع.',
    empty_task: 'اكتب عنوان المهمة.',
    limit_boards: 'وصلت للحد الأقصى من المشاريع (' + planStore.LIMITS.boardsPerScope + ').',
    limit_tasks: 'وصلت للحد الأقصى من المهام في اللوحة (' + planStore.LIMITS.tasksPerBoard + ').',
    not_found: 'لم يتم العثور على المشروع المطلوب.',
    forbidden: 'فقط منشئ المشروع أو المالك يمكنه حذفه.',
    bad_status: 'حالة غير صالحة. استخدم todo أو doing أو done.'
}

function card(head, rows, hint) {
    let out = head + '\n\n'
    for (let i = 0; i < rows.length; i++) {
        out += '> ' + (i % 2 === 0 ? '✦' : '◈') + ' *' + rows[i][0] + ':* ' + rows[i][1] + '\n'
    }
    if (hint) out += '\n▷ _' + hint + '_'
    return out.trim()
}

function failCard(reason, hint) {
    return card('〘 ✕ 〙 *تعذّر تنفيذ الأمر*', [['السبب', reason]], hint)
}

function bar(percent) {
    const filled = Math.round(percent / 10)
    return '▰'.repeat(filled) + '▱'.repeat(10 - filled) + ' ' + percent + '%'
}

function errorText(code) {
    return ERRORS[code] || 'حدث خطأ غير متوقع.'
}

function helpText(prefix) {
    const p = prefix
    return PANEL + '\n\n' +
        '✦ *𝗖𝗢𝗠𝗠𝗔𝗡𝗗𝗦*\n' +
        '> ✦ *' + p + 'plan create <اسم>:* إنشاء مشروع أو التبديل إليه\n' +
        '> ◈ *' + p + 'plan add <مهمة> [@شخص]:* إضافة مهمة\n' +
        '> ✦ *' + p + 'plan doing <رقم>:* نقل إلى قيد التنفيذ\n' +
        '> ◈ *' + p + 'plan done <رقم>:* إنهاء المهمة\n' +
        '> ✦ *' + p + 'plan move <رقم> <todo|doing|done>:* نقل بين الأعمدة\n' +
        '> ◈ *' + p + 'plan del <رقم>:* حذف مهمة\n' +
        '> ✦ *' + p + 'plan view:* عرض اللوحة كصورة\n' +
        '> ◈ *' + p + 'plan list:* قائمة المشاريع\n' +
        '> ✦ *' + p + 'plan switch <رقم|اسم>:* تبديل المشروع\n' +
        '> ◈ *' + p + 'plan drop:* حذف المشروع الحالي\n\n' +
        '▷ _يمكن كتابة عدة أرقام: ' + p + 'plan done 1 2 3_'
}

/* ------------------------------------------------------------------ */
/* Input parsing                                                       */
/* ------------------------------------------------------------------ */

const SUBS = {
    create: 'create', new: 'create', c: 'create',
    add: 'add', a: 'add',
    todo: 'todo',
    doing: 'doing', start: 'doing',
    done: 'done', finish: 'done', complete: 'done',
    move: 'move', mv: 'move',
    del: 'del', delete: 'del', rm: 'del', remove: 'del',
    view: 'view', show: 'view', v: 'view',
    list: 'list', boards: 'list',
    switch: 'switch', use: 'switch', open: 'switch',
    drop: 'drop', deleteboard: 'drop',
    help: 'help', h: 'help'
}

const STATUS_ALIASES = {
    todo: 'todo', backlog: 'todo',
    doing: 'doing', progress: 'doing', wip: 'doing', start: 'doing', started: 'doing',
    done: 'done', complete: 'done', completed: 'done', finish: 'done', finished: 'done'
}

/** ctx.text still contains the command word, so strip it when present. */
function argsText(text, command) {
    let t = String(text || '').trim()
    const first = (t.split(/\s+/)[0] || '').toLowerCase()
    if (first === command) t = t.slice(first.length).trim()
    return t
}

function parseNumbers(text) {
    const ascii = String(text || '').replace(/[\u0660-\u0669]/g, function (d) {
        return String(d.charCodeAt(0) - 0x0660)
    })
    const found = ascii.match(/[0-9]+/g) || []
    const out = []
    for (let i = 0; i < found.length; i++) {
        const n = parseInt(found[i], 10)
        if (n >= 1 && n <= 9999 && out.indexOf(n) < 0) out.push(n)
        if (out.length >= 20) break
    }
    return out
}

/* ------------------------------------------------------------------ */
/* Mentions / assignee                                                 */
/* ------------------------------------------------------------------ */

function findContextInfo(msg) {
    let cur = msg
    for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
        if (cur.ephemeralMessage && cur.ephemeralMessage.message) { cur = cur.ephemeralMessage.message; continue }
        if (cur.viewOnceMessage && cur.viewOnceMessage.message) { cur = cur.viewOnceMessage.message; continue }
        if (cur.documentWithCaptionMessage && cur.documentWithCaptionMessage.message) { cur = cur.documentWithCaptionMessage.message; continue }
        const keys = Object.keys(cur)
        for (let i = 0; i < keys.length; i++) {
            const part = cur[keys[i]]
            if (part && typeof part === 'object' && part.contextInfo) return part.contextInfo
        }
        return null
    }
    return null
}

function collectMentionIds(m) {
    const out = []
    function push(list) {
        if (!Array.isArray(list)) return
        for (let i = 0; i < list.length; i++) {
            const v = String(list[i] || '')
            if (v && out.indexOf(v) < 0) out.push(v)
        }
    }
    push(m.mentionedJid)
    push(m.mentions)
    const sources = [m.message, m.msg, m.raw && m.raw.message]
    for (let i = 0; i < sources.length; i++) {
        const info = findContextInfo(sources[i])
        if (info) push(info.mentionedJid)
    }
    return out
}

async function groupLidToPn(conn, m, lidDigits) {
    try {
        let meta = m.groupMetadata || null
        if (!meta && typeof conn.getGroupMetadata === 'function') meta = await conn.getGroupMetadata(m.chat, false)
        if (!meta && typeof conn.groupMetadata === 'function') meta = await conn.groupMetadata(m.chat)
        const list = meta && Array.isArray(meta.participants) ? meta.participants : []
        for (let i = 0; i < list.length; i++) {
            const p = list[i] || {}
            const ids = [p.id, p.lid, p.jid, p.pn, p.phoneNumber]
            let hit = false
            for (let j = 0; j < ids.length; j++) {
                if (ids[j] && planStore.digitsOnly(ids[j]) === lidDigits) { hit = true; break }
            }
            if (!hit) continue
            const phoneSrc = p.jid || p.pn || p.phoneNumber || (!String(p.id || '').endsWith('@lid') ? p.id : '')
            const d = planStore.digitsOnly(phoneSrc)
            if (phoneSrc && !String(phoneSrc).endsWith('@lid') && /^[0-9]{7,15}$/.test(d)) return d
        }
    } catch (err) {}
    return ''
}

async function lidToPhone(conn, m, lidJid) {
    const lid = planStore.digitsOnly(lidJid)
    let pn = planStore.lidToPn(lid)
    if (pn) return pn
    try {
        if (conn.signalRepository && conn.signalRepository.lidMapping &&
            typeof conn.signalRepository.lidMapping.getPNForLID === 'function') {
            const res = await conn.signalRepository.lidMapping.getPNForLID(lid + '@lid')
            const d = planStore.digitsOnly(res)
            if (/^[0-9]{7,15}$/.test(d)) return d
        }
    } catch (err) {}
    if (m.isGroup) pn = await groupLidToPn(conn, m, lid)
    return pn
}

async function lookupName(conn, jid) {
    try {
        if (typeof conn.getName === 'function') {
            const n = await Promise.resolve(conn.getName(jid))
            if (typeof n === 'string' && n && n.indexOf('@') < 0 && !/^[+0-9\s]+$/.test(n)) return n
        }
    } catch (err) {}
    return ''
}

/**
 * Extract the first mentioned user (normalized to a phone JID when possible).
 * @returns {Promise<{jid: string, name: string}|null>}
 */
async function resolveAssignee(conn, m, text) {
    const ids = collectMentionIds(m)
    let rawJid = ids.length ? ids[0] : ''
    if (!rawJid) {
        const mt = String(text || '').match(/@([0-9]{7,15})\b/)
        if (mt) rawJid = mt[1] + '@s.whatsapp.net'
    }
    if (!rawJid) return null

    let pn = ''
    if (String(rawJid).endsWith('@lid')) {
        pn = await lidToPhone(conn, m, rawJid)
    } else {
        const d = planStore.digitsOnly(rawJid)
        if (/^[0-9]{7,15}$/.test(d)) pn = d
    }
    const jid = pn ? pn + '@s.whatsapp.net' : String(rawJid)
    let name = await lookupName(conn, jid)
    if (!name) name = pn ? '+' + pn : 'Member'
    return { jid: jid, name: planStore.cleanText(name, 30) || 'Member' }
}

/* ------------------------------------------------------------------ */
/* Canvas renderer                                                     */
/* ------------------------------------------------------------------ */

const FONT = '"Segoe UI", "Noto Sans", "Noto Sans Arabic", "DejaVu Sans", Arial, sans-serif'
const W = 1200
const PAD = 40
const GAP = 24
const COL_W = Math.floor((W - PAD * 2 - GAP * 2) / 3)
const HEADER_H = 190
const COL_HEAD_H = 58
const FOOTER_H = 56
const MIN_H = 720
const MAX_H = 3600
const CARD_PAD = 16
const CARD_GAP = 12
const TITLE_SIZE = 20
const LINE_H = 27
const MAX_LINES = 4
const EMPTY_H = 120
const MORE_H = 34

const C = {
    bg: '#0b0d12',
    panel: '#12151d',
    card: '#1a1e29',
    border: '#262b3a',
    text: '#e8eaf0',
    muted: '#8b93a7',
    lime: '#a3e635',
    lavender: '#c084fc'
}

const COLUMNS = [
    { key: 'todo', label: 'TODO', color: '#f59e0b', empty: 'Nothing planned yet' },
    { key: 'doing', label: 'DOING', color: '#22d3ee', empty: 'Nothing in progress' },
    { key: 'done', label: 'DONE', color: '#10b981', empty: 'Nothing completed yet' }
]

let canvasMod = null

function registerFonts(mod) {
    try {
        const gf = mod.GlobalFonts || (mod.default && mod.default.GlobalFonts)
        const dir = path.resolve('./assets/fonts')
        if (!gf || !fs.existsSync(dir)) return
        fs.readdirSync(dir).forEach(function (f) {
            if (/\.(ttf|otf)$/i.test(f)) gf.registerFromPath(path.join(dir, f))
        })
    } catch (err) {}
}

async function loadCanvas() {
    if (canvasMod) return canvasMod
    let mod = null
    try {
        mod = await import('@napi-rs/canvas')
    } catch (err) {
        mod = await import('canvas')
    }
    registerFonts(mod)
    canvasMod = mod
    return mod
}

function hexA(hex, alpha) {
    const n = parseInt(hex.slice(1), 16)
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')'
}

function rrect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2))
    ctx.beginPath()
    ctx.moveTo(x + rr, y)
    ctx.arcTo(x + w, y, x + w, y + h, rr)
    ctx.arcTo(x + w, y + h, x, y + h, rr)
    ctx.arcTo(x, y + h, x, y, rr)
    ctx.arcTo(x, y, x + w, y, rr)
    ctx.closePath()
}

function isRtl(text) {
    return /[\u0590-\u08FF]/.test(text)
}

function ellipsize(ctx, text, maxW) {
    const chars = Array.from(text)
    while (chars.length > 1 && ctx.measureText(chars.join('') + '…').width > maxW) chars.pop()
    return chars.join('') + '…'
}

function fitText(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text
    return ellipsize(ctx, text, maxW)
}

function wrapText(ctx, text, maxW, maxLines) {
    const words = String(text).split(' ')
    let lines = []
    let cur = ''
    for (let i = 0; i < words.length; i++) {
        let word = words[i]
        if (!word) continue
        while (ctx.measureText(word).width > maxW) {
            const chars = Array.from(word)
            let acc = ''
            let k = 0
            for (k = 0; k < chars.length; k++) {
                if (ctx.measureText(acc + chars[k]).width > maxW) break
                acc += chars[k]
            }
            if (!acc) { acc = chars[0]; k = 1 }
            if (cur) { lines.push(cur); cur = '' }
            lines.push(acc)
            word = chars.slice(k).join('')
            if (!word) break
        }
        if (!word) continue
        const test = cur ? cur + ' ' + word : word
        if (ctx.measureText(test).width <= maxW) cur = test
        else { if (cur) lines.push(cur); cur = word }
    }
    if (cur) lines.push(cur)
    if (!lines.length) lines.push('')
    if (lines.length > maxLines) {
        lines = lines.slice(0, maxLines)
        lines[maxLines - 1] = ellipsize(ctx, lines[maxLines - 1], maxW)
    }
    return lines
}

/** Draw one line inside a box, right-aligned for RTL text. */
function drawLine(ctx, text, x, y, boxW) {
    const rtl = isRtl(text)
    try { ctx.direction = rtl ? 'rtl' : 'ltr' } catch (err) {}
    ctx.textAlign = rtl ? 'right' : 'left'
    ctx.fillText(text, rtl ? x + boxW : x, y)
    try { ctx.direction = 'ltr' } catch (err) {}
    ctx.textAlign = 'left'
}

function shortDate(ts) {
    return new Date(ts).toISOString().slice(5, 10)
}

function buildCard(probe, task, number, innerW) {
    const lines = wrapText(probe, task.title, innerW, MAX_LINES)
    let h = 14 + 24 + 10 + lines.length * LINE_H + 14
    if (task.assigneeName) h += 10 + 28
    return { task: task, number: number, lines: lines, h: h }
}

function drawAssignee(ctx, name, x, y, maxW) {
    ctx.font = 'bold 14px ' + FONT
    const label = fitText(ctx, name, maxW - 52)
    const tw = ctx.measureText(label).width
    rrect(ctx, x, y, tw + 44, 28, 14)
    ctx.fillStyle = hexA(C.lavender, 0.16)
    ctx.fill()
    ctx.beginPath()
    ctx.arc(x + 14, y + 14, 10, 0, Math.PI * 2)
    ctx.fillStyle = C.lavender
    ctx.fill()
    const first = Array.from(String(name).replace(/^\+/, ''))[0] || '@'
    ctx.fillStyle = C.bg
    ctx.textAlign = 'center'
    ctx.fillText(/[\p{L}\p{N}]/u.test(first) ? first.toUpperCase() : '@', x + 14, y + 19)
    ctx.textAlign = 'left'
    ctx.fillStyle = C.text
    ctx.fillText(label, x + 32, y + 19)
}

function drawCard(ctx, card, x, y, w, color) {
    const task = card.task
    const isDone = task.status === 'done'

    rrect(ctx, x, y, w, card.h, 12)
    ctx.fillStyle = C.card
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = C.border
    ctx.stroke()

    rrect(ctx, x, y + 12, 4, card.h - 24, 2)
    ctx.fillStyle = color
    ctx.fill()

    const ix = x + CARD_PAD
    const iw = w - CARD_PAD * 2
    let cy = y + 14

    ctx.font = 'bold 14px ' + FONT
    const label = '#' + card.number
    const pw = ctx.measureText(label).width + 18
    rrect(ctx, ix, cy, pw, 24, 12)
    ctx.fillStyle = hexA(color, 0.16)
    ctx.fill()
    ctx.fillStyle = color
    ctx.textAlign = 'left'
    ctx.fillText(label, ix + 9, cy + 17)

    ctx.font = '13px ' + FONT
    ctx.fillStyle = C.muted
    ctx.textAlign = 'right'
    ctx.fillText(isDone && task.completedAt ? 'done ' + shortDate(task.completedAt) : shortDate(task.createdAt), ix + iw, cy + 17)
    ctx.textAlign = 'left'
    cy += 24 + 10

    ctx.font = TITLE_SIZE + 'px ' + FONT
    ctx.fillStyle = isDone ? C.muted : C.text
    for (let i = 0; i < card.lines.length; i++) {
        const ly = cy + i * LINE_H + 20
        drawLine(ctx, card.lines[i], ix, ly, iw)
        if (isDone && card.lines[i]) {
            const lw = ctx.measureText(card.lines[i]).width
            const sx = isRtl(card.lines[i]) ? ix + iw - lw : ix
            ctx.beginPath()
            ctx.moveTo(sx, ly - 7)
            ctx.lineTo(sx + lw, ly - 7)
            ctx.lineWidth = 1.5
            ctx.strokeStyle = C.muted
            ctx.stroke()
        }
    }
    cy += card.lines.length * LINE_H

    if (task.assigneeName) {
        cy += 10
        drawAssignee(ctx, task.assigneeName, ix, cy, iw)
    }
}

function drawProgress(ctx, x, y, w, h, percent) {
    rrect(ctx, x, y, w, h, h / 2)
    ctx.fillStyle = C.card
    ctx.fill()
    ctx.strokeStyle = C.border
    ctx.lineWidth = 1
    ctx.stroke()
    if (percent <= 0) return
    const fw = Math.max(h, Math.round((w * percent) / 100))
    ctx.save()
    rrect(ctx, x, y, fw, h, h / 2)
    ctx.clip()
    const grad = ctx.createLinearGradient(x, 0, x + w, 0)
    grad.addColorStop(0, '#10b981')
    grad.addColorStop(1, C.lime)
    ctx.fillStyle = grad
    ctx.fillRect(x, y, fw, h)
    ctx.strokeStyle = 'rgba(255,255,255,0.16)'
    ctx.lineWidth = 6
    for (let sx = x - h; sx < x + fw; sx += 22) {
        ctx.beginPath()
        ctx.moveTo(sx, y + h)
        ctx.lineTo(sx + h, y)
        ctx.stroke()
    }
    ctx.restore()
}

/**
 * Render the board to a PNG buffer.
 * @param {object} board board copy from planStore
 * @param {{type: string}} scope
 * @returns {Promise<Buffer>}
 */
async function renderBoard(board, scope) {
    const mod = await loadCanvas()
    const createCanvas = mod.createCanvas || (mod.default && mod.default.createCanvas)
    if (typeof createCanvas !== 'function') throw new Error('createCanvas is not available')

    // Pass 1: measure cards to get the dynamic height
    const probe = createCanvas(10, 10).getContext('2d')
    probe.font = TITLE_SIZE + 'px ' + FONT
    const innerW = COL_W - 24 - CARD_PAD * 2
    const capBody = MAX_H - HEADER_H - COL_HEAD_H - 8 - 16 - FOOTER_H - MORE_H

    let tallest = 0
    const columns = COLUMNS.map(function (def) {
        const cards = []
        board.tasks.forEach(function (t, i) {
            if (t.status === def.key) cards.push(buildCard(probe, t, i + 1, innerW))
        })
        const col = { def: def, visible: [], hidden: 0, body: 0 }
        let used = 0
        cards.forEach(function (c) {
            if (col.hidden === 0 && used + c.h + CARD_GAP <= capBody) {
                col.visible.push(c)
                used += c.h + CARD_GAP
            } else {
                col.hidden++
            }
        })
        col.body = col.visible.length ? used : EMPTY_H
        if (col.hidden) col.body += MORE_H
        if (col.body > tallest) tallest = col.body
        return col
    })

    const H = Math.max(MIN_H, HEADER_H + COL_HEAD_H + 8 + tallest + 16 + FOOTER_H)
    const canvas = createCanvas(W, H)
    const ctx = canvas.getContext('2d')
    ctx.textBaseline = 'alphabetic'

    // Background and glows
    ctx.fillStyle = C.bg
    ctx.fillRect(0, 0, W, H)
    const glowA = ctx.createRadialGradient(W - 120, -40, 20, W - 120, -40, 520)
    glowA.addColorStop(0, 'rgba(192,132,252,0.16)')
    glowA.addColorStop(1, 'rgba(192,132,252,0)')
    ctx.fillStyle = glowA
    ctx.fillRect(0, 0, W, H)
    const glowB = ctx.createRadialGradient(80, H, 20, 80, H, 520)
    glowB.addColorStop(0, 'rgba(163,230,53,0.10)')
    glowB.addColorStop(1, 'rgba(163,230,53,0)')
    ctx.fillStyle = glowB
    ctx.fillRect(0, 0, W, H)

    // Header
    const stats = planStore.getStats(board)
    ctx.font = 'bold 14px ' + FONT
    ctx.fillStyle = C.muted
    ctx.textAlign = 'left'
    ctx.fillText('KANBAN BOARD  •  SAZIKI BOT', PAD, 52)

    const badgeText = scope.type === 'group' ? 'GROUP' : 'PERSONAL'
    const badgeColor = scope.type === 'group' ? C.lavender : C.lime
    ctx.font = 'bold 15px ' + FONT
    const bw = ctx.measureText(badgeText).width + 36
    const bx = W - PAD - bw
    rrect(ctx, bx, 30, bw, 34, 17)
    ctx.fillStyle = hexA(badgeColor, 0.14)
    ctx.fill()
    ctx.strokeStyle = hexA(badgeColor, 0.6)
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(bx + 18, 47, 4, 0, Math.PI * 2)
    ctx.fillStyle = badgeColor
    ctx.fill()
    ctx.fillText(badgeText, bx + 28, 53)

    ctx.font = 'bold 42px ' + FONT
    ctx.fillStyle = C.text
    const titleW = W - PAD * 2 - bw - 20
    drawLine(ctx, fitText(ctx, board.title, titleW), PAD, 104, titleW)

    drawProgress(ctx, PAD, 124, W - PAD * 2, 22, stats.percent)

    ctx.font = 'bold 20px ' + FONT
    ctx.fillStyle = C.text
    ctx.textAlign = 'left'
    ctx.fillText(stats.done + '/' + stats.total + ' tasks  •  ' + stats.percent + '%', PAD, 176)
    ctx.font = '15px ' + FONT
    ctx.fillStyle = C.muted
    ctx.textAlign = 'right'
    ctx.fillText('TODO ' + stats.todo + '   •   DOING ' + stats.doing + '   •   DONE ' + stats.done, W - PAD, 176)
    ctx.textAlign = 'left'

    // Columns
    columns.forEach(function (col, i) {
        const x = PAD + i * (COL_W + GAP)
        const top = HEADER_H
        const color = col.def.color

        rrect(ctx, x, top, COL_W, H - top - FOOTER_H, 18)
        ctx.fillStyle = C.panel
        ctx.fill()
        ctx.strokeStyle = '#232838'
        ctx.lineWidth = 1
        ctx.stroke()

        rrect(ctx, x + 12, top + 12, COL_W - 24, 40, 12)
        ctx.fillStyle = hexA(color, 0.14)
        ctx.fill()
        ctx.strokeStyle = hexA(color, 0.55)
        ctx.stroke()
        ctx.beginPath()
        ctx.arc(x + 34, top + 32, 6, 0, Math.PI * 2)
        ctx.fillStyle = color
        ctx.fill()
        ctx.font = 'bold 18px ' + FONT
        ctx.fillStyle = color
        ctx.textAlign = 'left'
        ctx.fillText(col.def.label, x + 50, top + 38)

        const count = String(col.visible.length + col.hidden)
        ctx.font = 'bold 14px ' + FONT
        const cw = Math.max(30, ctx.measureText(count).width + 18)
        rrect(ctx, x + COL_W - 24 - cw, top + 20, cw, 24, 12)
        ctx.fillStyle = color
        ctx.fill()
        ctx.fillStyle = C.bg
        ctx.textAlign = 'center'
        ctx.fillText(count, x + COL_W - 24 - cw / 2, top + 37)
        ctx.textAlign = 'left'

        let cy = top + COL_HEAD_H + 8
        if (!col.visible.length) {
            rrect(ctx, x + 12, cy, COL_W - 24, EMPTY_H - 12, 12)
            ctx.strokeStyle = hexA(color, 0.35)
            ctx.lineWidth = 1.5
            try { ctx.setLineDash([8, 6]) } catch (err) {}
            ctx.stroke()
            try { ctx.setLineDash([]) } catch (err) {}
            ctx.font = '16px ' + FONT
            ctx.fillStyle = C.muted
            ctx.textAlign = 'center'
            ctx.fillText(col.def.empty, x + COL_W / 2, cy + (EMPTY_H - 12) / 2 + 5)
            ctx.textAlign = 'left'
            return
        }
        col.visible.forEach(function (c) {
            drawCard(ctx, c, x + 12, cy, COL_W - 24, color)
            cy += c.h + CARD_GAP
        })
        if (col.hidden) {
            ctx.font = 'bold 15px ' + FONT
            ctx.fillStyle = C.muted
            ctx.textAlign = 'center'
            ctx.fillText('+' + col.hidden + ' more', x + COL_W / 2, cy + 20)
            ctx.textAlign = 'left'
        }
    })

    // Footer
    ctx.font = '14px ' + FONT
    ctx.fillStyle = C.muted
    ctx.textAlign = 'left'
    ctx.fillText('Saziki Bot  •  Kanban Planner', PAD, H - 22)
    ctx.textAlign = 'right'
    ctx.fillText(new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', W - PAD, H - 22)
    ctx.textAlign = 'left'

    return canvas.toBuffer('image/png')
}

/* ------------------------------------------------------------------ */
/* View helpers                                                        */
/* ------------------------------------------------------------------ */

function buildSummary(board, scope, prefix) {
    const s = planStore.getStats(board)
    return card(PANEL, [
        ['المشروع', board.title],
        ['النطاق', SCOPE_AR[scope.type]],
        ['التقدم', s.done + '/' + s.total + ' مهمة ' + bar(s.percent)],
        ['الحالة', 'انتظار ' + s.todo + ' | تنفيذ ' + s.doing + ' | مكتملة ' + s.done]
    ], 'أضف مهمة: ' + prefix + 'plan add <العنوان>')
}

/** Plain-text board used when the canvas module is unavailable. */
function textBoard(board) {
    let out = ''
    COLUMNS.forEach(function (col) {
        out += '\n✦ *' + STATUS_AR[col.key] + '*\n'
        let any = false
        board.tasks.forEach(function (t, i) {
            if (t.status !== col.key) return
            any = true
            out += '> ◈ #' + (i + 1) + ' ' + t.title + (t.assigneeName ? ' (' + t.assigneeName + ')' : '') + '\n'
        })
        if (!any) out += '> ◈ -\n'
    })
    return out.trim()
}

async function sendBoard(conn, m, scope, prefix) {
    const board = planStore.getActiveBoard(scope)
    if (!board) {
        return m.reply(card('〘 ⚠ 〙 *لا توجد لوحة*', [['الأمر', prefix + 'plan create <اسم المشروع>']], 'ابدأ بإنشاء مشروع'))
    }
    const caption = buildSummary(board, scope, prefix)
    try {
        const buffer = await renderBoard(board, scope)
        await conn.sendMessage(m.chat, { image: buffer, caption: caption }, { quoted: m.raw })
    } catch (err) {
        logger.error('[Plan] Render failed: ' + err.message)
        await m.reply(caption + '\n\n' + textBoard(board) + '\n\n▷ _تعذّر رسم الصورة، تأكد من تثبيت @napi-rs/canvas_')
    }
}

/* ------------------------------------------------------------------ */
/* Sub-commands                                                        */
/* ------------------------------------------------------------------ */

async function cmdCreate(env, rest) {
    const res = planStore.createBoard(env.scope, rest, env.userId)
    if (!res.ok) return env.m.reply(failCard(errorText(res.code), env.prefix + 'plan create <اسم المشروع>'))
    await env.m.react(res.existed ? '🔁' : '✅')
    return env.m.reply(card(res.existed ? '〘 ◈ 〙 *تم التبديل إلى المشروع*' : '〘 ✓ 〙 *تم إنشاء المشروع*', [
        ['المشروع', res.board.title],
        ['النطاق', SCOPE_AR[env.scope.type]],
        ['المهام', String(res.board.tasks.length)]
    ], 'أضف مهمة: ' + env.prefix + 'plan add <العنوان>'))
}

async function cmdAdd(env, rest) {
    const assignee = await resolveAssignee(env.conn, env.m, rest)
    const title = rest.replace(/@[0-9]{5,}/g, ' ')
    const res = planStore.addTask(env.scope, {
        title: title,
        assigneeJid: assignee ? assignee.jid : '',
        assigneeName: assignee ? assignee.name : ''
    })
    if (!res.ok) return env.m.reply(failCard(errorText(res.code), env.prefix + 'plan add <العنوان> [@شخص]'))
    await env.m.react('✅')
    const rows = [
        ['الرقم', '#' + res.task.id],
        ['المهمة', res.task.title],
        ['المشروع', res.board.title]
    ]
    if (res.task.assigneeName) rows.push(['المسؤول', res.task.assigneeName])
    return env.m.reply(card('〘 ✓ 〙 *تمت إضافة المهمة*', rows, 'عرض اللوحة: ' + env.prefix + 'plan view'))
}

async function cmdSetStatus(env, numbersText, status) {
    const numbers = parseNumbers(numbersText)
    if (!numbers.length) {
        return env.m.reply(failCard('اكتب رقم المهمة.', env.prefix + 'plan ' + (status === 'done' ? 'done' : status) + ' 1'))
    }
    const res = planStore.moveTasks(env.scope, numbers, status)
    if (!res.ok) return env.m.reply(failCard(errorText(res.code)))
    if (!res.moved.length && !res.unchanged.length) {
        return env.m.reply(failCard('لا توجد مهمة بالأرقام: ' + res.missing.join(', ')))
    }
    await env.m.react(res.moved.length ? '✅' : '⚠️')
    const rows = [['الحالة الجديدة', STATUS_AR[status]]]
    if (res.moved.length) {
        rows.push(['تم النقل', res.moved.map(function (t) { return '#' + t.id }).join(' ')])
    }
    if (res.unchanged.length) rows.push(['بدون تغيير', res.unchanged.map(function (n) { return '#' + n }).join(' ')])
    if (res.missing.length) rows.push(['غير موجودة', res.missing.map(function (n) { return '#' + n }).join(' ')])
    const s = planStore.getStats(res.board)
    rows.push(['التقدم', bar(s.percent)])
    return env.m.reply(card('〘 ✓ 〙 *تم تحديث المهام*', rows, 'عرض اللوحة: ' + env.prefix + 'plan view'))
}

async function cmdMove(env, rest) {
    const tokens = rest.split(/\s+/).filter(Boolean)
    let status = ''
    const numTokens = []
    tokens.forEach(function (t) {
        const s = STATUS_ALIASES[t.toLowerCase()]
        if (s && !status) status = s
        else numTokens.push(t)
    })
    if (!status) {
        return env.m.reply(failCard(errorText('bad_status'), env.prefix + 'plan move 3 doing'))
    }
    return cmdSetStatus(env, numTokens.join(' '), status)
}

async function cmdDelete(env, rest) {
    const numbers = parseNumbers(rest)
    if (!numbers.length) return env.m.reply(failCard('اكتب رقم المهمة.', env.prefix + 'plan del 2'))
    const res = planStore.removeTasks(env.scope, numbers)
    if (!res.ok) return env.m.reply(failCard(errorText(res.code)))
    if (!res.removed.length) return env.m.reply(failCard('لا توجد مهمة بالأرقام: ' + res.missing.join(', ')))
    await env.m.react('🗑️')
    const rows = res.removed.map(function (t) { return ['#' + t.number, t.title] })
    if (res.missing.length) rows.push(['غير موجودة', res.missing.map(function (n) { return '#' + n }).join(' ')])
    rows.push(['المتبقي', String(res.board.tasks.length) + ' (تم إعادة الترقيم)'])
    return env.m.reply(card('〘 ✓ 〙 *تم حذف المهام*', rows, 'عرض اللوحة: ' + env.prefix + 'plan view'))
}

async function cmdList(env) {
    const info = planStore.listBoards(env.scope)
    if (!info.boards.length) {
        return env.m.reply(card('〘 ⚠ 〙 *لا توجد مشاريع*', [['الأمر', env.prefix + 'plan create <اسم المشروع>']]))
    }
    const rows = info.boards.map(function (b, i) {
        return [String(i + 1), b.title + ' (' + b.done + '/' + b.total + ')' + (b.boardId === info.activeBoardId ? ' ◂ نشط' : '')]
    })
    return env.m.reply(card(PANEL, rows, 'للتبديل: ' + env.prefix + 'plan switch <رقم>'))
}

async function cmdSwitch(env, rest) {
    const res = planStore.switchBoard(env.scope, rest)
    if (!res.ok) return env.m.reply(failCard(errorText(res.code), env.prefix + 'plan switch <رقم|اسم>'))
    await env.m.react('🔁')
    return env.m.reply(card('〘 ◈ 〙 *تم التبديل إلى المشروع*', [
        ['المشروع', res.board.title],
        ['المهام', String(res.board.tasks.length)]
    ], 'عرض اللوحة: ' + env.prefix + 'plan view'))
}

async function cmdDrop(env, confirm) {
    const board = planStore.getActiveBoard(env.scope)
    if (!board) return env.m.reply(failCard(errorText('no_board')))
    if (confirm.toLowerCase() !== 'confirm') {
        return env.m.reply(card('〘 ⚠ 〙 *تأكيد الحذف*', [
            ['المشروع', board.title],
            ['المهام', String(board.tasks.length)],
            ['للتأكيد', env.prefix + 'plan drop confirm']
        ], 'سيتم حذف المشروع نهائيًا'))
    }
    const res = planStore.deleteActiveBoard(env.scope, env.userId, env.isOwner)
    if (!res.ok) return env.m.reply(failCard(errorText(res.code)))
    await env.m.react('🗑️')
    return env.m.reply(card('〘 ✓ 〙 *تم حذف المشروع*', [['المشروع', res.board.title]]))
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

let handler = async (m, ctx) => {
    const conn = ctx.conn
    const prefix = ctx.usedPrefix || '.'
    const cmd = String(ctx.command || '').toLowerCase()
    const raw = argsText(ctx.text, cmd)

    try {
        const scope = planStore.resolveScope(m)
        if (!scope) return m.reply(failCard('تعذّر التعرف على حسابك.'))

        const parts = raw.split(/\s+/)
        const word = (parts[0] || '').toLowerCase()
        const rest = raw.slice((parts[0] || '').length).trim()
        const sub = word ? SUBS[word] : ''

        const env = {
            conn: conn,
            m: m,
            scope: scope,
            prefix: prefix,
            userId: planStore.canonicalUserId(m),
            isOwner: Boolean(ctx.isOwner)
        }

        // No sub-command: show the board when one exists, otherwise the guide
        if (!raw) {
            if (planStore.getActiveBoard(scope)) return sendBoard(conn, m, scope, prefix)
            return m.reply(helpText(prefix))
        }
        if (!sub) {
            return m.reply(failCard('أمر فرعي غير معروف: ' + word, prefix + 'plan help'))
        }

        switch (sub) {
            case 'create': return cmdCreate(env, rest)
            case 'add': return cmdAdd(env, rest)
            case 'todo': return cmdSetStatus(env, rest, 'todo')
            case 'doing': return cmdSetStatus(env, rest, 'doing')
            case 'done': return cmdSetStatus(env, rest, 'done')
            case 'move': return cmdMove(env, rest)
            case 'del': return cmdDelete(env, rest)
            case 'view': return sendBoard(conn, m, scope, prefix)
            case 'list': return cmdList(env)
            case 'switch': return cmdSwitch(env, rest)
            case 'drop': return cmdDrop(env, rest)
            default: return m.reply(helpText(prefix))
        }
    } catch (err) {
        logger.error('[Plan] ' + err.message)
        return m.reply(failCard('حدث خطأ غير متوقع: ' + err.message))
    }
}

handler.help = ['plan create <name>', 'plan add <task> [@user]', 'plan doing <n>', 'plan done <n>', 'plan move <n> <status>', 'plan del <n>', 'plan view']
handler.tags = ['productivity']
handler.command = ['plan', 'board', 'tasks']
handler.cooldown = 2000

export default handler