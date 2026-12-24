import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { execFile, spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import * as S from './simple-shared.js'
const { getTmpDir, FFMPEG_PATH, execFileAsync, proto, jidDecode, areJidsSameUser, generateForwardMessageContent, generateWAMessageFromContent, prepareWAMessageMedia, encryptedStream, getBinaryNodeChild, S_WHATSAPP_NET, generateMessageIDV2, generateWAMessageContent, fileTypeFromBuffer, jimp, JSZip, toReadable, pickHidden, omitHidden, formatIntlNumber, nullish, getStore, jidNormalizedUser, getContentType, downloadContentFromMessage, extractMessageContent } = S

export function aiRichProps(conn) {
  return {
        aiRich: {
            value() {
                const state = {
                    title: '',
                    subtitle: '',
                    body: '',
                    footer: '',
                    contextInfo: {},
                    extraPayload: {},
                    submessages: [],
                    sections: [],
                    richResponseSources: [],
                    embeddedScreens: [],
                    lastMessageKey: undefined,
                }
                function extractIE(text, { extract = true, hyperlink = true, citation = true, latex = true } = {}) {
                    if (!extract) {
                        return {
                            text,
                            ie: [],
                            inline_entities: [],
                        }
                    }
                    const createIE = (type, ie) => {
                        if (type == 'hyperlink') {
                            return {
                                key: ie.key,
                                metadata: {
                                    display_name: ie.text,
                                    is_trusted: ie.is_trusted,
                                    url: ie.url,
                                    __typename: 'GenAIInlineLinkItem',
                                },
                            }
                        }
                        if (type == 'citation') {
                            return {
                                key: ie.key,
                                metadata: {
                                    reference_id: ie.reference_id,
                                    reference_url: ie.url,
                                    reference_title: ie.url,
                                    reference_display_name: ie.url,
                                    sources: [],
                                    __typename: 'GenAISearchCitationItem',
                                },
                            }
                        }
                        if (type == 'latex') {
                            return {
                                key: ie.key,
                                metadata: {
                                    latex_expression: ie.text,
                                    latex_image: {
                                        url: ie.url,
                                        width: Number(ie.width) || 100,
                                        height: Number(ie.height) || 100,
                                    },
                                    font_height: Number(ie.font_height) || 83.333333333333,
                                    padding: Number(ie.padding) || 15,
                                    __typename: 'GenAILatexItem',
                                },
                            }
                        }
                    }
                    let ie = []
                    let inline_entities = []
                    let result = ''
                    let last = 0
                    let citation_index = 1
                    let hyperlink_index = 0
                    let latex_index = 0
                    let stack = []
                    for (let i = 0; i < text.length; i++) {
                        if (text[i] == '[' && text[i - 1] != '\\') {
                            stack.push(i)
                        } else if (text[i] == ']' && (text[i + 1] == '(' || text[i + 1] == '<')) {
                            let start = stack.pop()
                            if (start == null) continue
                            let open = text[i + 1]
                            let close = open == '(' ? ')' : '>'
                            let type = open == '(' ? 'link' : 'latex'
                            let end = i + 2
                            let depth = 1
                            while (end < text.length && depth) {
                                if (text[end] == open && text[end - 1] != '\\') depth++
                                else if (text[end] == close && text[end - 1] != '\\') depth--
                                end++
                            }
                            if (depth) continue
                            let raw = text.slice(start + 1, i).trim()
                            let url = text.slice(i + 2, end - 1).trim()
                            let key
                            let tag
                            let data
                            if (type == 'latex') {
                                if (!latex) continue
                                let [txt = '', width = null, height = null, font_height = null, padding = null] = raw.split('|')
                                key = `_LATEX_${latex_index++}`
                                tag = `{{${key}}}${txt || 'image'}{{/${key}}}`
                                data = {
                                    type: 'latex',
                                    ie: {
                                        key,
                                        text: txt,
                                        url,
                                        width,
                                        height,
                                        font_height,
                                        padding,
                                    },
                                }
                            } else if (raw) {
                                if (!hyperlink) continue
                                const trusted = !url.startsWith('!')
                                if (!trusted) {
                                    url = url.slice(1)
                                }
                                key = `_HYPERLINK_${hyperlink_index++}`
                                tag = `{{${key}}}${url}{{/${key}}}`
                                data = {
                                    type: 'hyperlink',
                                    ie: {
                                        key,
                                        text: raw,
                                        url,
                                        is_trusted: trusted,
                                    },
                                }
                            } else {
                                if (!citation) continue
                                key = `_CITATION_${citation_index - 1}`
                                tag = `{{${key}}}${url}{{/${key}}}`
                                data = {
                                    type: 'citation',
                                    ie: {
                                        reference_id: citation_index++,
                                        key,
                                        text: '',
                                        url,
                                    },
                                }
                            }
                            result += text.slice(last, start) + tag
                            last = end
                            ie.push(data)
                            const entity = createIE(data.type, data.ie)
                            if (entity) {
                                inline_entities.push(entity)
                            }
                            i = end - 1
                        }
                    }
                    result += text.slice(last)
                    return {
                        text: result,
                        ie,
                        inline_entities,
                    }
                }
                async function waitAllPromises(input) {
                    const isPromise = (v) => v && typeof v.then === 'function'
                    const isObject = (v) => v && typeof v === 'object'
                    const deep = async (v) => {
                        if (isPromise(v)) return deep(await v)
                        if (Array.isArray(v)) return Promise.all(v.map(deep))
                        if (isObject(v)) {
                            const entries = await Promise.all(Object.entries(v).map(async ([k, val]) => [k, await deep(val)]))
                            return Object.fromEntries(entries)
                        }
                        return v
                    }
                    return deep(await input)
                }
                async function fetchBuffer(url, options = {}, { silent = true } = {}) {
                    try {
                        let response = await fetch(url, options)
                        if (!response.ok) throw Error(`HTTP ${response.status}`)
                        return Buffer.from(await response.arrayBuffer())
                    } catch (error) {
                        if (silent) return Buffer.alloc(0)
                        throw error
                    }
                }
                async function toUrl(path, mediaType = 'document') {
                    if (!path) throw new Error('Url or buffer needed')
                    const media = await prepareWAMessageMedia(
                        {
                            [mediaType]: Buffer.isBuffer(path) ? path : { url: path },
                        },
                        {
                            upload: conn.waUploadToServer,
                            jid: '@newsletter',
                        }
                    )
                    return Object.values(media)[0]?.url
                }
                async function resolveMedia(media, mediaType = 'image', { resolveUrl = false, resolveWAUrl = false, result = 'url', resize = false, width = 300, height = 300 } = {}) {
                    const isUrl = (str) => /^https?:\/\/.+/i.test(str)
                    const isWAUrl = (str) => /^https?:\/\/[^/]*\.whatsapp\.net\//i.test(str)
                    if (Array.isArray(media)) {
                        return Promise.all(
                            media.map((item) =>
                                resolveMedia(item, mediaType, {
                                    resolveUrl,
                                    resolveWAUrl,
                                    result,
                                    resize,
                                    width,
                                    height,
                                })
                            )
                        )
                    }
                    if (typeof media === 'string' && isUrl(media)) {
                        if (isWAUrl(media) ? resolveWAUrl : resolveUrl) {
                            media = await fetchBuffer(media, {}, { silent: true })
                        } else if (!resolveUrl) {
                            if (result === 'url') return media
                            media = await fetchBuffer(media, {}, { silent: true })
                        }
                    }
                    if (typeof media === 'string' && !isUrl(media)) {
                        media = Buffer.from(media, 'base64')
                    }
                    if (!Buffer.isBuffer(media) || !media.length) {
                        return
                    }
                    if (resize && Buffer.isBuffer(media)) {
                        media = await jimp.resize(media, width, height, { fit: 'cover', position: 'center', background: { r: 0, g: 0, b: 0, alpha: 0 }, out: 'png' })
                    }
                    if (result === 'buffer') {
                        return media
                    }
                    if (result === 'base64') {
                        return media.toString('base64')
                    }
                    return toUrl(media, mediaType)
                }
                function getMp4Duration(buffer, { silent = true } = {}) {
                    try {
                        if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
                            if (silent) return 0
                            throw new Error('Invalid buffer')
                        }
                        let offset = 0
                        while (offset < buffer.length - 8) {
                            const size = buffer.readUInt32BE(offset)
                            if (size < 8 || offset + size > buffer.length) {
                                if (silent) return 0
                                throw new Error('Invalid atom size')
                            }
                            const type = buffer.toString('ascii', offset + 4, offset + 8)
                            if (type === 'moov') {
                                let moovOffset = offset + 8
                                const moovEnd = offset + size
                                while (moovOffset < moovEnd - 8) {
                                    const childSize = buffer.readUInt32BE(moovOffset)
                                    if (childSize < 8 || moovOffset + childSize > moovEnd) {
                                        if (silent) return 0
                                        throw new Error('Invalid child atom size')
                                    }
                                    const childType = buffer.toString('ascii', moovOffset + 4, moovOffset + 8)
                                    if (childType === 'mvhd') {
                                        const version = buffer.readUInt8(moovOffset + 8)
                                        if (version === 0) {
                                            const timescale = buffer.readUInt32BE(moovOffset + 20)
                                            const duration = buffer.readUInt32BE(moovOffset + 24)
                                            if (!timescale) {
                                                if (silent) return 0
                                                throw new Error('Invalid timescale')
                                            }
                                            return duration / timescale
                                        }
                                        if (version === 1) {
                                            const timescale = buffer.readUInt32BE(moovOffset + 32)
                                            const duration = Number(buffer.readBigUInt64BE(moovOffset + 36))
                                            if (!timescale) {
                                                if (silent) return 0
                                                throw new Error('Invalid timescale')
                                            }
                                            return duration / timescale
                                        }
                                    }
                                    moovOffset += childSize
                                }
                            }
                            offset += size
                        }
                        if (silent) return 0
                        throw new Error('No mvhd found!')
                    } catch (err) {
                        if (silent) return 0
                        throw err
                    }
                }
                function getMp4Preview(videoBuffer, { time, result = 'buffer', resize = true, width = 300, height = 300, silent = true } = {}) {
                    return new Promise((resolve, reject) => {
                        const fail = (err) => {
                            if (silent) {
                                return resolve(result === 'base64' ? '' : Buffer.alloc(0))
                            }
                            return reject(err)
                        }
                        ;(async () => {
                            try {
                                if (!Buffer.isBuffer(videoBuffer) || !videoBuffer.length) {
                                    return fail(new Error('videoBuffer is invalid or empty'))
                                }
                                if (!fs.existsSync(FFMPEG_PATH)) {
                                    return fail(new Error(`ffmpeg is not available (video preview feature is unavailable): Binary not found at ${FFMPEG_PATH}`))
                                }
                                time ??= Math.min(getMp4Duration(videoBuffer) * 0.2, 10)
                                const chunks = []
                                const stderrChunks = []
                                const proc = spawn(FFMPEG_PATH, ['-i', 'pipe:0', '-ss', String(time), '-vframes', '1', '-vcodec', 'png', '-f', 'image2pipe', 'pipe:1'])
                                proc.stdout.on('data', (chunk) => chunks.push(chunk))
                                proc.stderr.on('data', (chunk) => stderrChunks.push(chunk))
                                proc.on('error', (err) => fail(new Error(`ffmpeg error: ${err.message}`)))
                                proc.on('close', async (code) => {
                                    try {
                                        if (code !== 0) {
                                            return fail(new Error(`ffmpeg exited with code ${code}: ${Buffer.concat(stderrChunks).toString()}`))
                                        }
                                        let output = Buffer.concat(chunks)
                                        if (!output.length) {
                                            return fail(new Error('Output is empty — check the video format or timestamp'))
                                        }
                                        if (resize) {
                                            output = await jimp.resize(output, width, height, { fit: 'cover', position: 'center', background: { r: 0, g: 0, b: 0, alpha: 0 }, out: 'png' })
                                        }
                                        return resolve(result === 'base64' ? output.toString('base64') : output)
                                    } catch (err) {
                                        return fail(err)
                                    }
                                })
                                proc.stdin.on('error', () => {})
                                proc.stdin.write(videoBuffer)
                                proc.stdin.end()
                            } catch (err) {
                                return fail(err)
                            }
                        })()
                    })
                }
                function tokenizer(code, lang = 'javascript') {
                    const keywordsMap = {
                        javascript: new Set(
                            'break case catch continue debugger delete do else finally for function if in instanceof new return switch this throw typeof var void while with true false null undefined class const let super extends export import yield static constructor async await get set'.split(
                                ' '
                            )
                        ),
                        typescript: new Set(
                            'abstract any as asserts bigint boolean declare enum implements infer interface is keyof module namespace never readonly require number object override private protected public satisfies string symbol type unknown using from break case catch continue do else finally for function if new return switch this throw try var void while class const let extends import export async await'.split(
                                ' '
                            )
                        ),
                        python: new Set(
                            'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(
                                ' '
                            )
                        ),
                        java: new Set(
                            'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while'.split(
                                ' '
                            )
                        ),
                        golang: new Set('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'.split(' ')),
                        c: new Set(
                            'auto break case char const continue default do double else enum extern float for goto if int long register return short signed sizeof static struct switch typedef union unsigned void volatile while'.split(
                                ' '
                            )
                        ),
                        cpp: new Set(
                            'alignas alignof and auto bool break case catch class const constexpr continue delete do double else enum explicit export extern false float for friend if inline int long mutable namespace new noexcept nullptr operator private protected public return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void while'.split(
                                ' '
                            )
                        ),
                        php: new Set(
                            'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for foreach function global goto if implements include include_once instanceof interface match namespace new null or private protected public require require_once return static switch throw trait try use var while yield'.split(
                                ' '
                            )
                        ),
                        rust: new Set(
                            'as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while'.split(
                                ' '
                            )
                        ),
                        html: new Set('html head body div span p a img video audio script style link meta form input button table tr td th ul ol li section article header footer nav main'.split(' ')),
                        bash: new Set('if then else elif fi for while do done case esac function in select until break continue return export readonly local declare'.split(' ')),
                        markdown: new Set('# ## ### #### ##### ######'.split(' ')),
                    }
                    if (!lang || lang === 'txt' || lang === 'text' || lang === 'plaintext') {
                        return {
                            codeBlock: [
                                {
                                    codeContent: code,
                                    highlightType: 0,
                                },
                            ],
                            unified_codeBlock: [
                                {
                                    content: code,
                                    type: 'DEFAULT',
                                },
                            ],
                        }
                    }
                    const TYPE_MAP = {
                        0: 'DEFAULT',
                        1: 'KEYWORD',
                        2: 'METHOD',
                        3: 'STR',
                        4: 'NUMBER',
                        5: 'COMMENT',
                    }
                    const keywords = keywordsMap[lang.toLowerCase()] || new Set()
                    const tokens = []
                    let i = 0
                    const push = (content, type) => {
                        if (!content) return
                        const last = tokens[tokens.length - 1]
                        if (last && last.highlightType === type) {
                            last.codeContent += content
                        } else {
                            tokens.push({
                                codeContent: content,
                                highlightType: type,
                            })
                        }
                    }
                    const isIdentifier = (char) => {
                        switch (lang.toLowerCase()) {
                            case 'css':
                                return /[a-zA-Z0-9_$-]/.test(char)
                            case 'html':
                                return /[a-zA-Z0-9_$:-]/.test(char)
                            default:
                                return /[a-zA-Z0-9_$]/.test(char)
                        }
                    }
                    while (i < code.length) {
                        const c = code[i]
                        if (/\s/.test(c)) {
                            let s = i
                            while (i < code.length && /\s/.test(code[i])) {
                                i++
                            }
                            push(code.slice(s, i), 0)
                            continue
                        }
                        if ((c === '/' && code[i + 1] === '/') || (c === '#' && ['python', 'bash'].includes(lang))) {
                            let s = i
                            while (i < code.length && code[i] !== '\n') {
                                i++
                            }
                            push(code.slice(s, i), 5)
                            continue
                        }
                        if (c === '"' || c === "'" || c === '`') {
                            let s = i
                            const q = c
                            i++
                            while (i < code.length) {
                                if (code[i] === '\\' && i + 1 < code.length) {
                                    i += 2
                                } else if (code[i] === q) {
                                    i++
                                    break
                                } else {
                                    i++
                                }
                            }
                            push(code.slice(s, i), 3)
                            continue
                        }
                        if (/[0-9]/.test(c)) {
                            let s = i
                            while (i < code.length && /[0-9._]/.test(code[i])) {
                                i++
                            }
                            push(code.slice(s, i), 4)
                            continue
                        }
                        if (/[a-zA-Z_$]/.test(c)) {
                            let s = i
                            while (i < code.length && isIdentifier(code[i])) {
                                i++
                            }
                            const word = code.slice(s, i)
                            let type = 0
                            if (keywords.has(word)) {
                                type = 1
                            } else if (lang === 'css') {
                                let j = i
                                while (j < code.length && /\s/.test(code[j])) {
                                    j++
                                }
                                if (code[j] === ':') {
                                    type = 1
                                }
                            } else if (lang === 'html') {
                                let p = s - 1
                                while (p >= 0 && /\s/.test(code[p])) {
                                    p--
                                }
                                if (code[p] === '<' || (code[p] === '/' && code[p - 1] === '<')) {
                                    type = 1
                                }
                            }
                            if (type === 0) {
                                let j = i
                                while (j < code.length && /\s/.test(code[j])) {
                                    j++
                                }
                                if (code[j] === '(') {
                                    type = 2
                                }
                            }
                            push(word, type)
                            continue
                        }
                        push(c, 0)
                        i++
                    }
                    return {
                        codeBlock: tokens,
                        unified_codeBlock: tokens.map((t) => ({
                            content: t.codeContent,
                            type: TYPE_MAP[t.highlightType],
                        })),
                    }
                }
                function toTableMetadata(arr, { hyperlink = true, citation = true, latex = true } = {}) {
                    if (!Array.isArray(arr) || !arr.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'))) {
                        throw new TypeError('Table must be a nested array of strings')
                    }
                    const [header, ...rows] = arr
                    const maxLen = Math.max(header.length, ...rows.map((r) => r.length))
                    const normalize = (r) => [...r, ...Array(maxLen - r.length).fill('')]
                    const unified_rows = [
                        {
                            is_header: true,
                            cells: normalize(header),
                        },
                        ...rows.map((r) => ({
                            is_header: false,
                            cells: normalize(r),
                        })),
                    ].map((row) => {
                        const markdown_cells = row.cells.map((cell) => {
                            const extracted = extractIE(cell, { hyperlink, citation, latex })
                            return {
                                text: extracted.text,
                                ...(extracted.inline_entities.length ? { inline_entities: extracted.inline_entities } : {}),
                            }
                        })
                        return {
                            ...row,
                            ...(markdown_cells.some((c) => c.inline_entities?.length) ? { markdown_cells } : {}),
                        }
                    })
                    const rowsMeta = unified_rows.map((r) => ({
                        items: r.cells,
                        ...(r.is_header ? { isHeading: true } : {}),
                    }))
                    return {
                        title: '',
                        rows: rowsMeta,
                        unified_rows,
                    }
                }
                function newLayout(name, data, extra = {}) {
                    return {
                        ...extra,
                        view_model: {
                            [Array.isArray(data) ? 'primitives' : 'primitive']: data,
                            __typename: `GenAI${name}LayoutViewModel`,
                        },
                    }
                }
                const rich = {
                    setTitle(title) {
                        if (typeof title !== 'string') {
                            throw new TypeError('Title must be a string')
                        }
                        state.title = title
                        return rich
                    },
                    setSubtitle(subtitle) {
                        if (typeof subtitle !== 'string') {
                            throw new TypeError('Subtitle must be a string')
                        }
                        state.subtitle = subtitle
                        return rich
                    },
                    setBody(body) {
                        if (typeof body !== 'string') {
                            throw new TypeError('Body must be a string')
                        }
                        state.body = body
                        return rich
                    },
                    setFooter(footer) {
                        if (typeof footer !== 'string') {
                            throw new TypeError('Footer must be a string')
                        }
                        state.footer = footer
                        return rich
                    },
                    setContextInfo(obj) {
                        if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
                            throw new TypeError('ContextInfo must be a plain object')
                        }
                        state.contextInfo = obj
                        return rich
                    },
                    addPayload(obj) {
                        if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
                            throw new TypeError('Payload must be a plain object')
                        }
                        Object.assign(state.extraPayload, obj)
                        return rich
                    },
                    addSubmessage(submessage) {
                        const items = Array.isArray(submessage) ? submessage : [submessage]
                        for (const item of items) {
                            if (typeof item !== 'object' || item === null || Array.isArray(item)) {
                                throw new TypeError('Submessage must be a plain object or array of plain objects')
                            }
                            state.submessages.push(item)
                        }
                        return rich
                    },
                    addSection(section) {
                        const items = Array.isArray(section) ? section : [section]
                        for (const item of items) {
                            if (typeof item !== 'object' || item === null || Array.isArray(item)) {
                                throw new TypeError('Section must be a plain object or array of plain objects')
                            }
                            state.sections.push(item)
                        }
                        return rich
                    },
                    addText(text, { hyperlink = true, citation = true, latex = true } = {}) {
                        if (typeof text != 'string') {
                            throw new TypeError('Text must be a string')
                        }
                        const { text: extractedText, inline_entities } = extractIE(text, {
                            hyperlink,
                            citation,
                            latex,
                        })
                        state.submessages.push({
                            messageType: 2,
                            messageText: extractedText,
                        })
                        state.sections.push(
                            newLayout('Single', {
                                text: extractedText,
                                ...(inline_entities.length && {
                                    inline_entities,
                                }),
                                __typename: 'GenAIMarkdownTextUXPrimitive',
                            })
                        )
                        return rich
                    },
                    addCode(language, code) {
                        if (typeof language !== 'string' || typeof code !== 'string') {
                            throw new TypeError('Language and code must be a string')
                        }
                        const meta = tokenizer(code, language)
                        state.submessages.push({
                            messageType: 5,
                            codeMetadata: {
                                codeLanguage: language,
                                codeBlocks: meta.codeBlock,
                            },
                        })
                        state.sections.push(
                            newLayout('Single', {
                                language,
                                code_blocks: meta.unified_codeBlock,
                                __typename: 'GenAICodeUXPrimitive',
                            })
                        )
                        return rich
                    },
                    addTable(table, { hyperlink = true, citation = true, latex = true } = {}) {
                        if (!Array.isArray(table)) {
                            throw new TypeError('Table must be an array')
                        }
                        const meta = toTableMetadata(table, { hyperlink, citation, latex })
                        state.submessages.push({
                            messageType: 4,
                            tableMetadata: {
                                title: meta.title,
                                rows: meta.rows,
                            },
                        })
                        state.sections.push(
                            newLayout('Single', {
                                rows: meta.unified_rows,
                                __typename: 'GenATableUXPrimitive',
                            })
                        )
                        return rich
                    },
                    addHtml(...args) {
                        let options = {}
                        if (args.length && typeof args[args.length - 1] === 'object' && !Array.isArray(args[args.length - 1])) {
                            options = args.pop()
                        }
                        const defaultServer = typeof global.opts?.server === 'string' ? global.opts.server : ''
                        const url = options.url ?? defaultServer
                        const trustedSources = options.trustedSources ?? (defaultServer ? [defaultServer.replace(/^https?:\/\//, '')] : [])
                        const items = args
                        if (items.length === 1 && typeof items[0] === 'string') {
                            const payload = items[0]
                            state.submessages.push({
                                messageType: 2,
                                messageText: '[ CANNOT_LOAD_HTML ]',
                            })
                            state.sections.push(
                                newLayout('Single', {
                                    payload,
                                    url,
                                    trusted_sources: trustedSources,
                                    __typename: 'GenAIaeacdsnwHtmlPrimitive',
                                })
                            )
                            return rich
                        }
                        if (!items.every((item) => Array.isArray(item) && typeof item[0] === 'string')) {
                            throw new TypeError('addHtml() expects either a single HTML string, or one or more [html, title] pairs, with an optional trailing options object')
                        }
                        if (!state.embeddedScreens.length) {
                            state.embeddedScreens.push({
                                title: 'Preview',
                                content: [
                                    {
                                        __typename: 'FOAIDNixelButtonSheets',
                                        tabs: [],
                                    },
                                ],
                            })
                        }
                        const tabs = state.embeddedScreens[0].content[0].tabs
                        state.submessages.push({
                            messageType: 2,
                            messageText: '[ CANNOT_LOAD_HTML ]',
                        })
                        for (const [payload, title] of items) {
                            tabs.push({
                                id: `tab_${tabs.length}`,
                                tab_header: title ?? `Tab ${tabs.length + 1}`,
                                sections: [
                                    newLayout(
                                        'Single',
                                        {
                                            payload,
                                            url,
                                            trusted_sources: trustedSources,
                                            __typename: 'GenAIaeacdsnwHtmlPrimitive',
                                        },
                                        { __typename: 'GenAIUnifiedResponseSection' }
                                    ),
                                ],
                                step_entries: [],
                            })
                        }
                        return rich
                    },
                    addProcess(title) {
                        if (typeof title !== 'string') {
                            throw new TypeError('Process title must be a string')
                        }
                        state.submessages.push({
                            messageType: 2,
                            messageText: title,
                        })
                        state.sections.push(
                            newLayout('Single', {
                                icon: null,
                                is_in_progress: true,
                                meta_search_apps: null,
                                target_secondary_screen_id: null,
                                target_secondary_screen_tab_id: null,
                                title,
                                __typename: 'GenAIBotProgressStatusPrimitive',
                            })
                        )
                        return rich
                    },
                    addSource(sources = []) {
                        if (!(Array.isArray(sources) && (sources.every((item) => typeof item === 'string') || sources.every((item) => Array.isArray(item) && item.every((v) => typeof v === 'string'))))) {
                            throw new TypeError('Sources must be a string array or an array of string arrays')
                        }
                        if (sources.every((item) => typeof item === 'string')) {
                            sources = [sources]
                        }
                        const source = sources.map(([icon, url, text]) => ({
                            source_type: 'THIRD_PARTY',
                            source_display_name: text ?? '',
                            source_subtitle: 'AI',
                            source_url: url ?? '',
                            favicon: {
                                url: resolveMedia(icon ?? '', 'image'),
                                mime_type: 'image/jpeg',
                                width: 16,
                                height: 16,
                            },
                        }))
                        state.sections.push(
                            newLayout('Single', {
                                sources: source,
                                __typename: 'GenAISearchResultPrimitive',
                            })
                        )
                        return rich
                    },
                    addReels(reelsItems = []) {
                        if (!(
                            (reelsItems && typeof reelsItems === 'object' && !Array.isArray(reelsItems)) ||
                            (Array.isArray(reelsItems) && reelsItems.every((item) => item && typeof item === 'object' && !Array.isArray(item)))
                        )) {
                            throw new TypeError('Reels items must be an object or an array of objects')
                        }
                        if (!Array.isArray(reelsItems)) {
                            reelsItems = [reelsItems]
                        }
                        const reels = reelsItems.map((item) => ({
                            ...item,
                            _avatar: resolveMedia(item.profileIconUrl ?? item.profile_url ?? item.profile ?? '', 'image'),
                            _thumbnail: resolveMedia(item.thumbnailUrl ?? item.thumbnail ?? '', 'image'),
                        }))
                        state.submessages.push({
                            messageType: 9,
                            contentItemsMetadata: {
                                contentType: 1,
                                itemsMetadata: reels.map((item) => ({
                                    reelItem: {
                                        title: item.username ?? '',
                                        profileIconUrl: item._avatar,
                                        thumbnailUrl: item._thumbnail,
                                        videoUrl: item.videoUrl ?? item.url ?? '',
                                    },
                                })),
                            },
                        })
                        reels.forEach((item, idx) => {
                            state.richResponseSources.push({
                                provider: '',
                                thumbnailCdnUrl: item._thumbnail,
                                sourceProviderUrl: item.videoUrl ?? item.url ?? '',
                                sourceQuery: '',
                                faviconCdnUrl: item._avatar,
                                citationNumber: idx + 1,
                                sourceTitle: item.username ?? '',
                            })
                        })
                        state.sections.push(
                            newLayout(
                                'HScroll',
                                reels.map((item) => ({
                                    reels_url: item.videoUrl ?? item.url ?? '',
                                    thumbnail_url: item._thumbnail,
                                    creator: item.username ?? item.title ?? '',
                                    avatar_url: item._avatar,
                                    reels_title: item.reels_title ?? item.title ?? '',
                                    likes_count: item.likes_count ?? item.like ?? 0,
                                    shares_count: item.shares_count ?? item.share ?? 0,
                                    view_count: item.view_count ?? item.view ?? 0,
                                    reel_source: item.reel_source ?? item.source ?? 'IG',
                                    is_verified: !!(item.is_verified || item.verified),
                                    __typename: 'GenAIReelPrimitive',
                                }))
                            )
                        )
                        return rich
                    },
                    addImage(imageUrl, { resolveUrl = false } = {}) {
                        if (!(typeof imageUrl === 'string' || Buffer.isBuffer(imageUrl) || (Array.isArray(imageUrl) && imageUrl.every((v) => typeof v === 'string' || Buffer.isBuffer(v))))) {
                            throw new TypeError('imageUrl must be string | buffer | array of string/buffer')
                        }
                        const list = Array.isArray(imageUrl)
                            ? imageUrl.map((v) => {
                                  const url = resolveMedia(v, 'image', { resolveUrl })
                                  return {
                                      imagePreviewUrl: url,
                                      imageHighResUrl: url,
                                      sourceUrl: url,
                                  }
                              })
                            : (() => {
                                  const url = resolveMedia(imageUrl, 'image', { resolveUrl })
                                  return [
                                      {
                                          imagePreviewUrl: url,
                                          imageHighResUrl: url,
                                          sourceUrl: url,
                                      },
                                  ]
                              })()
                        state.submessages.push({
                            messageType: 1,
                            gridImageMetadata: {
                                gridImageUrl: {
                                    imagePreviewUrl: list[0]?.imagePreviewUrl,
                                },
                                imageUrls: list,
                            },
                        })
                        list.forEach(({ imagePreviewUrl }) => {
                            state.sections.push(
                                newLayout('Single', {
                                    media: {
                                        url: imagePreviewUrl,
                                        mime_type: 'image/png',
                                    },
                                    imagine_type: 'IMAGE',
                                    status: { status: 'READY' },
                                    __typename: 'GenAIImaginePrimitive',
                                })
                            )
                        })
                        return rich
                    },
                    addVideo(videoUrl, { autoFill = true } = {}) {
                        const isObjectVideo = (v) => v && typeof v === 'object' && v.url
                        const isValidPrimitive =
                            typeof videoUrl === 'string' ||
                            Buffer.isBuffer(videoUrl) ||
                            isObjectVideo(videoUrl) ||
                            (Array.isArray(videoUrl) && videoUrl.every((v) => typeof v === 'string' || Buffer.isBuffer(v) || isObjectVideo(v)))
                        if (!isValidPrimitive) {
                            throw new TypeError('videoUrl must be string | buffer | object | array')
                        }
                        const items = Array.isArray(videoUrl) ? videoUrl : [videoUrl]
                        state.submessages.push({
                            messageType: 2,
                            messageText: '[ CANNOT_LOAD_VIDEO ]',
                        })
                        items.forEach((item) => {
                            const isObject = isObjectVideo(item)
                            const url = isObject ? resolveMedia(item.url ?? '', 'video') : resolveMedia(item, 'video')
                            const bufferPromise = autoFill ? Promise.resolve(url).then((u) => fetchBuffer(u)) : null
                            const file_length = isObject && item.file_length != null ? item.file_length : autoFill ? bufferPromise.then((b) => b?.length ?? 0) : 0
                            const duration =
                                isObject && item.duration != null
                                    ? item.duration
                                    : autoFill
                                      ? bufferPromise.then((b) =>
                                            getMp4Duration(b, {
                                                silent: true,
                                            })
                                        )
                                      : 0
                            const thumbnail =
                                isObject && item.thumbnail
                                    ? resolveMedia(item.thumbnail, 'image', {
                                          result: 'base64',
                                          resize: true,
                                          width: 300,
                                          height: 300,
                                      })
                                    : autoFill
                                      ? bufferPromise
                                          ? bufferPromise.then((b) =>
                                                getMp4Preview(b, {
                                                    time: 0,
                                                    result: 'base64',
                                                })
                                            )
                                          : null
                                      : null
                            state.sections.push(
                                newLayout('Single', {
                                    media: {
                                        url,
                                        mime_type: isObject ? (item.mime_type ?? 'video/mp4') : 'video/mp4',
                                        file_length,
                                        duration,
                                    },
                                    imagine_type: 'ANIMATE',
                                    status: { status: 'READY' },
                                    thumbnail: {
                                        raw_media: thumbnail,
                                    },
                                    __typename: 'GenAIImaginePrimitive',
                                })
                            )
                        })
                        return rich
                    },
                    addProduct(data = {}) {
                        if (!((data && typeof data === 'object' && !Array.isArray(data)) || (Array.isArray(data) && data.every((item) => item && typeof item === 'object' && !Array.isArray(item))))) {
                            throw new TypeError('Product items must be an object or an array of objects')
                        }
                        state.submessages.push({
                            messageType: 2,
                            messageText: '[ CANNOT_LOAD_PRODUCT ]',
                        })
                        const items = Array.isArray(data) ? data : [data]
                        const product = items.map((item) => ({
                            title: item.title,
                            brand: item.brand,
                            price: item.price,
                            sale_price: item.sale_price,
                            product_url: item.product_url ?? item.url,
                            image: {
                                url: resolveMedia(item.image_url ?? item.image, 'image'),
                            },
                            additional_images: [
                                {
                                    url: resolveMedia(item.icon_url ?? item.icon, 'image'),
                                },
                            ],
                            __typename: 'GenAIProductItemCardPrimitive',
                        }))
                        state.sections.push(newLayout(Array.isArray(data) ? 'HScroll' : 'Single', Array.isArray(data) ? product : product[0]))
                        return rich
                    },
                    addPost(data = {}) {
                        if (!((data && typeof data === 'object' && !Array.isArray(data)) || (Array.isArray(data) && data.every((item) => item && typeof item === 'object' && !Array.isArray(item))))) {
                            throw new TypeError('Post items must be an object or an array of objects')
                        }
                        const posts = Array.isArray(data) ? data : [data]
                        state.submessages.push({
                            messageType: 2,
                            messageText: '[ CANNOT_LOAD_POST ]',
                        })
                        const primitives = posts.map((p) => ({
                            title: p.title ?? '',
                            subtitle: p.subtitle ?? '',
                            username: p.username ?? '',
                            profile_picture_url: resolveMedia(p.profile_picture_url ?? p.profile_url ?? p.profile ?? '', 'image'),
                            is_verified: !!(p.is_verified || p.verified),
                            thumbnail_url: resolveMedia(p.thumbnail_url ?? p.thumbnail ?? '', 'image'),
                            post_caption: p.post_caption ?? p.caption ?? '',
                            likes_count: p.likes_count ?? p.like ?? 0,
                            comments_count: p.comments_count ?? p.comment ?? 0,
                            shares_count: p.shares_count ?? p.share ?? 0,
                            post_url: p.post_url ?? p.url ?? '',
                            post_deeplink: p.post_deeplink ?? p.deeplink ?? '',
                            source_app: p.source_app || p.source || 'INSTAGRAM',
                            footer_label: p.footer_label ?? p.footer ?? '',
                            footer_icon: resolveMedia(p.footer_icon ?? p.icon ?? '', 'image'),
                            is_carousel: posts.length > 1,
                            orientation: p.orientation ?? 'LANDSCAPE',
                            post_type: p.post_type ?? 'VIDEO',
                            __typename: 'GenAIPostPrimitive',
                        }))
                        state.sections.push(newLayout('HScroll', primitives))
                        return rich
                    },
                    addTip(text) {
                        state.submessages.push({
                            messageType: 2,
                            messageText: text,
                        })
                        state.sections.push(
                            newLayout('Single', {
                                text,
                                __typename: 'GenAIMetadataTextPrimitive',
                            })
                        )
                        return rich
                    },
                    addSuggest(suggestion, { scroll = true, layout } = {}) {
                        if (!(typeof suggestion === 'string' || (Array.isArray(suggestion) && suggestion.every((v) => typeof v === 'string')))) {
                            throw new TypeError('Suggestion must be a string or array of strings')
                        }
                        const suggest = Array.isArray(suggestion)
                            ? suggestion.map((text) => ({
                                  prompt_text: text,
                                  prompt_type: 'SUGGESTED_PROMPT',
                                  __typename: 'GenAIFollowUpSuggestionPillPrimitive',
                              }))
                            : [
                                  {
                                      prompt_text: suggestion,
                                      prompt_type: 'SUGGESTED_PROMPT',
                                      __typename: 'GenAIFollowUpSuggestionPillPrimitive',
                                  },
                              ]
                        const type = layout ?? (suggest.length === 1 ? 'Single' : scroll ? 'HScroll' : 'ActionRow')
                        state.sections.push(newLayout(type, type === 'Single' ? suggest[0] : suggest, { __typename: 'GenAIUnifiedResponseSection' }))
                        return rich
                    },
                    async build({ forwarded = true, notification = false, includesUnifiedResponse = true, includesSubmessages = true, quoted, quotedParticipant, ...options } = {}) {
                        const forward = forwarded
                            ? {
                                  forwardingScore: 1,
                                  isForwarded: true,
                                  forwardedAiBotMessageInfo: { botJid: '0@bot' },
                                  forwardOrigin: 4,
                              }
                            : {}
                        const notif = notification
                            ? {
                                  sessionTransparencyMetadata: {
                                      disclaimerText: '~ Ahmad tumbuh kembang',
                                      hcaId: `hca_${Date.now()}`,
                                      sessionTransparencyType: 1,
                                  },
                              }
                            : {}
                        const qObj = quoted
                            ? {
                                  stanzaId: quoted?.key?.id || quoted?.id,
                                  participant: quotedParticipant || quoted?.key?.participant || quoted?.key?.remoteJid,
                                  quotedType: 0,
                                  quotedMessage: typeof quoted === 'object' && quoted !== null ? (quoted.message ?? quoted) : undefined,
                              }
                            : {}
                        const sections = state.footer
                            ? [
                                  ...(await waitAllPromises(state.sections)),
                                  newLayout('Single', {
                                      text: state.footer,
                                      __typename: 'GenAIMetadataTextPrimitive',
                                  }),
                              ]
                            : [...(await waitAllPromises(state.sections))]
                        const responseData = { response_id: crypto.randomUUID(), sections }
                        if (state.embeddedScreens.length) {
                            responseData.embedded_screens = state.embeddedScreens
                        }
                        const hasRenderableContent = sections.length > 0 || state.embeddedScreens.length > 0
                        const richResponseMessage = {
                            messageType: 1,
                            submessages: includesSubmessages ? await waitAllPromises(state.submessages) : [],
                            contextInfo: {
                                ...forward,
                                ...qObj,
                                ...state.contextInfo,
                            },
                        }
                        if (includesUnifiedResponse && hasRenderableContent) {
                            richResponseMessage.unifiedResponse = {
                                data: Buffer.from(JSON.stringify(responseData)).toString('base64'),
                            }
                        }
                        return {
                            messageContextInfo: {
                                deviceListMetadata: {},
                                deviceListMetadataVersion: 2,
                                botMetadata: {
                                    messageDisclaimerText: state.title,
                                    richResponseSourcesMetadata: { sources: state.richResponseSources },
                                    ...notif,
                                },
                            },
                            ...state.extraPayload,
                            botForwardedMessage: {
                                message: {
                                    richResponseMessage,
                                },
                            },
                        }
                    },
                    async buildEdit(targetJid, targetId, { msg, messageId, ...options } = {}) {
                        if (!msg) {
                            msg = (await rich.build(targetJid, { forwardWrapper: true, ...options })).botForwardedMessage?.message
                        }
                        const editedMessage = msg
                        if (!editedMessage) throw new Error('buildEdit: msg does not contain a rich response')
                        const protocolMessage = {
                            key: {
                                remoteJid: targetJid,
                                fromMe: true,
                                id: targetId,
                            },
                            type: 14,
                            editedMessage,
                        }
                        return generateWAMessageFromContent(targetJid, { botForwardedMessage: { message: { protocolMessage } } }, { messageId: messageId || generateMessageIDV2(), ...options })
                    },
                    async sendEdit(jid, id, { msg, messageId, additionalNodes = [], ...options } = {}) {
                        jid = jid ?? state.lastMessageKey?.remoteJid
                        id = id ?? state.lastMessageKey?.id
                        if (!jid) throw new Error('JID is required')
                        if (!id) throw new Error('Message id is required')
                        const msgEdit = await rich.buildEdit(jid, id, {
                            msg,
                            messageId: messageId || generateMessageIDV2(),
                            ...options,
                        })
                        await conn.relayMessage(jid, msgEdit.message, {
                            messageId: msgEdit.key.id,
                            additionalNodes,
                        })
                        return msgEdit
                    },
                    async send(jid, { forwarded, notification, includesUnifiedResponse = true, includesSubmessages, messageId, additionalNodes = [], ...options } = {}) {
                        const msg = await rich.build({ forwarded, notification, includesUnifiedResponse, includesSubmessages, ...options })
                        const relayed = await conn.relayMessage(jid, msg, { messageId, additionalNodes, ...options })
                        state.lastMessageKey = { remoteJid: jid, id: messageId || relayed }
                        if (includesUnifiedResponse) {
                            try {
                                await rich.sendEdit(jid, state.lastMessageKey.id, { msg })
                            } catch (e) {
                                e.relayedKey = state.lastMessageKey
                                throw e
                            }
                        }
                        return relayed
                    },
                }
                return rich
            },
        },
  }
}
