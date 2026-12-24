import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import config from '../config.js'
import logger from './print.js'
import limitPremium from './limitPremium.js'

const STATUSES = ['todo', 'doing', 'done']
const LIMITS = {
    boardTitle: 40,
    taskTitle: 100,
    assigneeName: 30,
    tasksPerBoard: 60,
    boardsPerScope: 10,
    rawInput: 600
}
const SAVE_DEBOUNCE_MS = 600

// Control chars, zero-width chars and bidi overrides
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\uFEFF]/g
// WhatsApp formatting characters (backtick written as \u0060)
const FORMAT_RE = /[*_~\u0060\\]/g

const STORE_PATH = path.resolve(String((config.plan && config.plan.storePath) || './database/plans.json'))

const state = { version: 1, scopes: {} }
let dirty = false
let saveTimer = null
let writeChain = Promise.resolve()

function copy(value) {
    return value ? JSON.parse(JSON.stringify(value)) : null
}

/* ------------------------------------------------------------------ */
/* Identity                                                            */
/* ------------------------------------------------------------------ */

function digitsOnly(value) {
    return String(value || '').split('@')[0].split(':')[0].replace(/\D/g, '')
}

function isLid(value) {
    return String(value || '').endsWith('@lid')
}

function validPn(d) {
    return /^[0-9]{7,15}$/.test(d)
}

function validLid(d) {
    return /^[0-9]{5,25}$/.test(d)
}

/** Resolve a LID (digits) to PN digits through the bot's existing identity map. */
function lidToPn(lid) {
    try {
        const key = limitPremium.resolveCanonicalKey({ lid: lid })
        if (key && String(key).indexOf('lid:') !== 0) {
            const d = digitsOnly(key)
            if (validPn(d)) return d
        }
    } catch (err) {}
    return ''
}

/**
 * Canonical id of the message sender.
 * @param {object} m serialized message
 * @returns {string} PN digits, "lid:<digits>" or empty string
 */
function canonicalUserId(m) {
    const msg = m || {}
    const key = msg.key || {}

    const pnList = [msg.senderPn, key.senderPn, key.participantPn, msg.sender, key.participant, msg.participant]
    for (let i = 0; i < pnList.length; i++) {
        const c = pnList[i]
        if (!c || isLid(c)) continue
        const d = digitsOnly(c)
        if (validPn(d)) return d
    }

    const lidList = [msg.senderLid, key.senderLid, key.participantLid, msg.sender, key.participant, msg.participant]
    for (let j = 0; j < lidList.length; j++) {
        const c2 = lidList[j]
        if (!c2) continue
        if (j >= 3 && !isLid(c2)) continue
        const d2 = digitsOnly(c2)
        if (!validLid(d2)) continue
        const pn = lidToPn(d2)
        return pn ? pn : 'lid:' + d2
    }
    return ''
}

/* ------------------------------------------------------------------ */
/* Sanitizing                                                          */
/* ------------------------------------------------------------------ */

/**
 * Remove control and formatting characters, collapse spaces, cap the length.
 * @param {any} value
 * @param {number} max maximum number of characters
 */
function cleanText(value, max) {
    let s = value === undefined || value === null ? '' : String(value)
    s = s.slice(0, LIMITS.rawInput)
    try { s = s.normalize('NFC') } catch (err) {}
    s = s.replace(CONTROL_RE, ' ').replace(FORMAT_RE, '')
    s = s.replace(/\s+/g, ' ').trim()
    return Array.from(s).slice(0, max || 100).join('')
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */

function normalizeTask(raw) {
    if (!raw || typeof raw !== 'object') return null
    const title = cleanText(raw.title, LIMITS.taskTitle)
    if (!title) return null
    const task = {
        id: 0,
        title: title,
        status: STATUSES.indexOf(raw.status) >= 0 ? raw.status : 'todo',
        createdAt: Number(raw.createdAt) || Date.now()
    }
    if (raw.assigneeJid) task.assigneeJid = String(raw.assigneeJid).slice(0, 60)
    if (raw.assigneeName) task.assigneeName = cleanText(raw.assigneeName, LIMITS.assigneeName)
    if (task.status === 'done') task.completedAt = Number(raw.completedAt) || Date.now()
    return task
}

function reindex(board) {
    board.tasks.forEach(function (t, i) { t.id = i + 1 })
}

function normalizeBoard(raw, scopeId, scopeType) {
    if (!raw || typeof raw !== 'object') return null
    const title = cleanText(raw.title, LIMITS.boardTitle)
    if (!title) return null
    const tasks = []
    const src = Array.isArray(raw.tasks) ? raw.tasks : []
    for (let i = 0; i < src.length && tasks.length < LIMITS.tasksPerBoard; i++) {
        const t = normalizeTask(src[i])
        if (t) tasks.push(t)
    }
    const board = {
        boardId: typeof raw.boardId === 'string' && raw.boardId ? raw.boardId.slice(0, 20) : crypto.randomBytes(4).toString('hex'),
        scopeId: scopeId,
        scopeType: scopeType,
        title: title,
        createdBy: raw.createdBy ? String(raw.createdBy).slice(0, 40) : '',
        createdAt: Number(raw.createdAt) || Date.now(),
        updatedAt: Number(raw.updatedAt) || Date.now(),
        tasks: tasks
    }
    reindex(board)
    return board
}

function load() {
    try {
        if (!fs.existsSync(STORE_PATH)) return
        const data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'))
        const scopes = data && data.scopes && typeof data.scopes === 'object' ? data.scopes : {}
        Object.keys(scopes).forEach(function (key) {
            const m = /^(user|group):(.+)$/.exec(key)
            if (!m) return
            const type = m[1] === 'group' ? 'group' : 'personal'
            const rawScope = scopes[key]
            const boards = []
            const list = rawScope && Array.isArray(rawScope.boards) ? rawScope.boards : []
            list.forEach(function (b) {
                const nb = normalizeBoard(b, m[2], type)
                if (nb) boards.push(nb)
            })
            if (!boards.length) return
            const active = rawScope.activeBoardId
            state.scopes[key] = {
                activeBoardId: boards.some(function (b) { return b.boardId === active }) ? active : boards[0].boardId,
                boards: boards
            }
        })
        logger.info('[Plan] Loaded ' + Object.keys(state.scopes).length + ' scopes')
    } catch (err) {
        logger.error('[Plan] Store unreadable, starting empty: ' + err.message)
        try { fs.copyFileSync(STORE_PATH, STORE_PATH + '.corrupt-' + Date.now()) } catch (err2) {}
    }
}

function serialize() {
    return JSON.stringify({ version: 1, updatedAt: Date.now(), scopes: state.scopes }, null, 2)
}

function scheduleSave() {
    dirty = true
    if (saveTimer) return
    saveTimer = setTimeout(function () {
        saveTimer = null
        flush().catch(function (err) { logger.error('[Plan] Save failed: ' + err.message) })
    }, SAVE_DEBOUNCE_MS)
    if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

/** Force an atomic async write now. */
function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    writeChain = writeChain.then(async function () {
        if (!dirty) return
        dirty = false
        const tmp = STORE_PATH + '.tmp'
        try {
            await fs.promises.mkdir(path.dirname(STORE_PATH), { recursive: true })
            await fs.promises.writeFile(tmp, serialize(), 'utf8')
            await fs.promises.rename(tmp, STORE_PATH)
        } catch (err) {
            dirty = true
            logger.error('[Plan] Write error: ' + err.message)
        }
    })
    return writeChain
}

/** Synchronous flush for process exit. */
function flushSync() {
    if (!dirty) return
    try {
        fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true })
        const tmp = STORE_PATH + '.tmp'
        fs.writeFileSync(tmp, serialize(), 'utf8')
        fs.renameSync(tmp, STORE_PATH)
        dirty = false
    } catch (err) {}
}

load()
process.on('exit', flushSync)

/* ------------------------------------------------------------------ */
/* Scope & board helpers                                               */
/* ------------------------------------------------------------------ */

function ensureScope(key, create) {
    let sc = state.scopes[key]
    if (!sc && create) {
        sc = { activeBoardId: '', boards: [] }
        state.scopes[key] = sc
    }
    return sc || null
}

function liveActive(scope) {
    const sc = ensureScope(scope.key, false)
    if (!sc || !sc.boards.length) return null
    let board = sc.boards.find(function (b) { return b.boardId === sc.activeBoardId })
    if (!board) {
        board = sc.boards[0]
        sc.activeBoardId = board.boardId
    }
    return board
}

function touch(board) {
    board.updatedAt = Date.now()
    scheduleSave()
}

/** Move boards of an old LID-only account to the PN account once the PN is known. */
function migrateLid(m, uid) {
    if (!uid || uid.indexOf('lid:') === 0) return
    const lid = digitsOnly(m && (m.senderLid || (m.key && (m.key.senderLid || m.key.participantLid))))
    if (!validLid(lid)) return
    const oldKey = 'user:lid:' + lid
    const orphan = state.scopes[oldKey]
    if (!orphan) return
    const target = ensureScope('user:' + uid, true)
    orphan.boards.forEach(function (b) {
        b.scopeId = uid
        target.boards.push(b)
    })
    if (!target.activeBoardId) target.activeBoardId = orphan.activeBoardId
    delete state.scopes[oldKey]
    scheduleSave()
}

/**
 * Resolve the board scope of a message.
 * Group chat -> shared board keyed by group JID. Private chat -> personal board keyed by user id.
 * @returns {{key: string, type: 'personal'|'group', id: string}|null}
 */
function resolveScope(m) {
    if (!m) return null
    const chat = String(m.chat || '')
    if (m.isGroup || chat.endsWith('@g.us')) {
        if (!chat) return null
        return { key: 'group:' + chat, type: 'group', id: chat }
    }
    const uid = canonicalUserId(m)
    if (!uid) return null
    migrateLid(m, uid)
    return { key: 'user:' + uid, type: 'personal', id: uid }
}

/** @returns {object|null} copy of the active board */
function getActiveBoard(scope) {
    return copy(liveActive(scope))
}

function listBoards(scope) {
    const sc = ensureScope(scope.key, false)
    if (!sc) return { activeBoardId: '', boards: [] }
    return {
        activeBoardId: sc.activeBoardId,
        boards: sc.boards.map(function (b) {
            const done = b.tasks.filter(function (t) { return t.status === 'done' }).length
            return { boardId: b.boardId, title: b.title, total: b.tasks.length, done: done }
        })
    }
}

/**
 * Create a board, or switch to it when the same title already exists.
 */
function createBoard(scope, title, createdBy) {
    const clean = cleanText(title, LIMITS.boardTitle)
    if (!clean) return { ok: false, code: 'empty_title' }
    const sc = ensureScope(scope.key, true)
    const lower = clean.toLowerCase()
    const existing = sc.boards.find(function (b) { return b.title.toLowerCase() === lower })
    if (existing) {
        sc.activeBoardId = existing.boardId
        scheduleSave()
        return { ok: true, existed: true, board: copy(existing) }
    }
    if (sc.boards.length >= LIMITS.boardsPerScope) return { ok: false, code: 'limit_boards' }
    const now = Date.now()
    const board = {
        boardId: crypto.randomBytes(4).toString('hex'),
        scopeId: scope.id,
        scopeType: scope.type,
        title: clean,
        createdBy: String(createdBy || ''),
        createdAt: now,
        updatedAt: now,
        tasks: []
    }
    sc.boards.push(board)
    sc.activeBoardId = board.boardId
    scheduleSave()
    return { ok: true, existed: false, board: copy(board) }
}

/** Switch by number (from listBoards) or by title. */
function switchBoard(scope, ref) {
    const sc = ensureScope(scope.key, false)
    if (!sc || !sc.boards.length) return { ok: false, code: 'no_board' }
    const text = cleanText(ref, LIMITS.boardTitle).toLowerCase()
    if (!text) return { ok: false, code: 'not_found' }
    let board = null
    if (/^[0-9]{1,3}$/.test(text)) board = sc.boards[parseInt(text, 10) - 1] || null
    if (!board) board = sc.boards.find(function (b) { return b.title.toLowerCase() === text }) || null
    if (!board) board = sc.boards.find(function (b) { return b.title.toLowerCase().indexOf(text) >= 0 }) || null
    if (!board) return { ok: false, code: 'not_found' }
    sc.activeBoardId = board.boardId
    scheduleSave()
    return { ok: true, board: copy(board) }
}

/** Delete the active board. Only its creator (or force=true) may do it. */
function deleteActiveBoard(scope, requesterId, force) {
    const sc = ensureScope(scope.key, false)
    const board = liveActive(scope)
    if (!sc || !board) return { ok: false, code: 'no_board' }
    if (!force && board.createdBy && board.createdBy !== requesterId) return { ok: false, code: 'forbidden' }
    sc.boards = sc.boards.filter(function (b) { return b.boardId !== board.boardId })
    sc.activeBoardId = sc.boards.length ? sc.boards[0].boardId : ''
    if (!sc.boards.length) delete state.scopes[scope.key]
    scheduleSave()
    return { ok: true, board: copy(board) }
}

/* ------------------------------------------------------------------ */
/* Tasks                                                               */
/* ------------------------------------------------------------------ */

/**
 * Add a task to the TODO column of the active board.
 * @param {{title: string, assigneeJid?: string, assigneeName?: string}} input
 */
function addTask(scope, input) {
    const board = liveActive(scope)
    if (!board) return { ok: false, code: 'no_board' }
    const title = cleanText(input && input.title, LIMITS.taskTitle)
    if (!title) return { ok: false, code: 'empty_task' }
    if (board.tasks.length >= LIMITS.tasksPerBoard) return { ok: false, code: 'limit_tasks' }
    const task = { id: board.tasks.length + 1, title: title, status: 'todo', createdAt: Date.now() }
    if (input.assigneeJid) {
        task.assigneeJid = String(input.assigneeJid).slice(0, 60)
        task.assigneeName = cleanText(input.assigneeName, LIMITS.assigneeName) || 'Member'
    }
    board.tasks.push(task)
    touch(board)
    return { ok: true, task: copy(task), board: copy(board) }
}

/**
 * Move tasks (by number) to a column. Sets/clears completedAt.
 */
function moveTasks(scope, numbers, status) {
    const board = liveActive(scope)
    if (!board) return { ok: false, code: 'no_board' }
    if (STATUSES.indexOf(status) < 0) return { ok: false, code: 'bad_status' }
    const moved = []
    const unchanged = []
    const missing = []
    const now = Date.now()
    numbers.forEach(function (n) {
        const task = board.tasks[n - 1]
        if (!task) { missing.push(n); return }
        if (task.status === status) { unchanged.push(n); return }
        task.status = status
        if (status === 'done') task.completedAt = now
        else delete task.completedAt
        moved.push(copy(task))
    })
    if (moved.length) touch(board)
    return { ok: true, moved: moved, unchanged: unchanged, missing: missing, board: copy(board) }
}

/**
 * Remove tasks by number and re-index the remaining ones.
 */
function removeTasks(scope, numbers) {
    const board = liveActive(scope)
    if (!board) return { ok: false, code: 'no_board' }
    const removed = []
    const missing = []
    const sorted = numbers.slice().sort(function (a, b) { return b - a })
    sorted.forEach(function (n) {
        if (!board.tasks[n - 1]) { missing.push(n); return }
        const task = board.tasks.splice(n - 1, 1)[0]
        removed.push(Object.assign({ number: n }, task))
    })
    if (removed.length) {
        reindex(board)
        touch(board)
    }
    return { ok: true, removed: removed.reverse(), missing: missing, board: copy(board) }
}

/** @returns {{total: number, todo: number, doing: number, done: number, percent: number}} */
function getStats(board) {
    const stats = { total: 0, todo: 0, doing: 0, done: 0, percent: 0 }
    const tasks = board && Array.isArray(board.tasks) ? board.tasks : []
    tasks.forEach(function (t) {
        stats.total++
        if (stats[t.status] !== undefined) stats[t.status]++
    })
    stats.percent = stats.total ? Math.round((stats.done / stats.total) * 100) : 0
    return stats
}

const planStore = {
    LIMITS: LIMITS,
    digitsOnly: digitsOnly,
    lidToPn: lidToPn,
    canonicalUserId: canonicalUserId,
    cleanText: cleanText,
    resolveScope: resolveScope,
    getActiveBoard: getActiveBoard,
    listBoards: listBoards,
    createBoard: createBoard,
    switchBoard: switchBoard,
    deleteActiveBoard: deleteActiveBoard,
    addTask: addTask,
    moveTasks: moveTasks,
    removeTasks: removeTasks,
    getStats: getStats,
    flush: flush,
    flushSync: flushSync
}

export default planStore