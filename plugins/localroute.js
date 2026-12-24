import { Buffer } from 'node:buffer'

let canvasModule = null
try {
    canvasModule = await import('@napi-rs/canvas')
} catch (err) {
    try {
        canvasModule = await import('canvas')
    } catch (err2) {
        canvasModule = null
    }
}

const NOMINATIM_USER_AGENT = 'SazikiBot-Routing/2.0 (contact@sazikibot.spcfy.eu)'

function skipQuota(m, extra) {
    if (m && typeof m === 'object') m.skipLimit = true
    if (extra && typeof extra === 'object') extra.skipLimit = true
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
    const controller = new AbortController()
    const timer = setTimeout(() => {
        try {
            controller.abort()
        } catch (err) {}
    }, timeoutMs)

    try {
        const fetchOptions = Object.assign({}, options, { signal: controller.signal })
        return await fetch(url, fetchOptions)
    } finally {
        clearTimeout(timer)
    }
}

function formatDurationHuman(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0))
    const h = Math.floor(sec / 3600)
    const m = Math.floor((sec % 3600) / 60)
    if (h > 0 && m > 0) return h + 'h ' + m + 'm'
    if (h > 0) return h + 'h'
    return m + 'm'
}

function formatDistanceKm(meters) {
    const km = (Number(meters) || 0) / 1000
    if (km >= 100) return Math.round(km) + ' km'
    return km.toFixed(1) + ' km'
}

function parseRouteInput(rawText) {
    let str = (rawText || '').trim()
    str = str.replace(/^[|:;\s]+/, '').trim()
    if (!str) return null

    let country = ''
    let routePart = str

    if (str.includes('|')) {
        const parts = str.split('|').map((s) => s.trim()).filter(Boolean)
        if (parts.length >= 2) {
            country = parts[0]
            routePart = parts.slice(1).join(' | ')
        }
    }

    const splitRegex = /\s+(?:to|->|-->|=>|—|-|destination|إلى|vers)\s+/i
    const routeMatches = routePart.split(splitRegex).map((s) => s.trim()).filter(Boolean)

    if (routeMatches.length < 2) {
        return null
    }

    const origin = routeMatches[0]
    const destination = routeMatches[1]

    return {
        country: country || 'Morocco',
        origin: origin,
        destination: destination,
        hasExplicitCountry: Boolean(country)
    }
}

async function geocodeLocation(query, countryScope = '') {
    const googleKey = process.env.GOOGLE_MAPS_API_KEY || (global.config && global.config.googleMapsApiKey) || ''

    if (googleKey) {
        try {
            const fullQuery = countryScope ? query + ', ' + countryScope : query
            const url = 'https://maps.googleapis.com/maps/api/geocode/json?address=' + encodeURIComponent(fullQuery) + '&key=' + googleKey
            const res = await fetchWithTimeout(url, {}, 8000)
            if (res.ok) {
                const data = await res.json()
                if (data && data.results && data.results.length > 0) {
                    const top = data.results[0]
                    return {
                        name: top.formatted_address || query,
                        displayName: query,
                        lat: top.geometry.location.lat,
                        lon: top.geometry.location.lng,
                        country: countryScope || 'Global'
                    }
                }
            }
        } catch (err) {}
    }

    const searchQueries = []
    if (countryScope) {
        searchQueries.push(query + ', ' + countryScope)
    }
    searchQueries.push(query)

    for (const q of searchQueries) {
        try {
            const url = 'https://nominatim.openstreetmap.org/search?format=json&q=' + encodeURIComponent(q) + '&limit=1&addressdetails=1'
            const res = await fetchWithTimeout(url, {
                headers: {
                    'User-Agent': NOMINATIM_USER_AGENT,
                    'Accept-Language': 'en'
                }
            }, 8000)

            if (res.ok) {
                const list = await res.json()
                if (Array.isArray(list) && list.length > 0) {
                    const item = list[0]
                    const address = item.address || {}
                    const resolvedCity = address.city || address.town || address.village || address.state || query
                    const resolvedCountry = address.country || countryScope || 'Global'

                    return {
                        name: item.display_name,
                        displayName: resolvedCity,
                        lat: parseFloat(item.lat),
                        lon: parseFloat(item.lon),
                        country: resolvedCountry
                    }
                }
            }
        } catch (err) {}
    }

    return null
}

async function queryOsrmRoute(originGeo, destGeo) {
    const coords = originGeo.lon + ',' + originGeo.lat + ';' + destGeo.lon + ',' + destGeo.lat
    const url = 'https://router.project-osrm.org/route/v1/driving/' + coords + '?overview=false&steps=false'

    const res = await fetchWithTimeout(url, {
        headers: {
            'User-Agent': NOMINATIM_USER_AGENT
        }
    }, 10000)

    if (!res.ok) {
        throw new Error('OSRM routing service returned HTTP ' + res.status)
    }

    const data = await res.json()
    if (!data || data.code !== 'Ok' || !data.routes || !data.routes.length) {
        throw new Error('No driving route could be calculated between the requested locations.')
    }

    const primaryRoute = data.routes[0]
    return {
        distanceMeters: primaryRoute.distance,
        durationSeconds: primaryRoute.duration
    }
}

function calculateTransitMetrics(highwayDistanceKm, countryName, originName, destName) {
    const isMorocco = /morocco|maroc|المغرب/i.test(countryName)
    const normOrigin = originName.toLowerCase()
    const normDest = destName.toLowerCase()

    const hasAlBoraqCorridor = isMorocco && (
        (normOrigin.includes('tanger') || normOrigin.includes('tangier')) &&
        (normDest.includes('rabat') || normDest.includes('casablanca') || normDest.includes('kenitra')) ||
        (normDest.includes('tanger') || normDest.includes('tangier')) &&
        (normOrigin.includes('rabat') || normOrigin.includes('casablanca') || normOrigin.includes('kenitra'))
    )

    let trainSpeedKmh = 105
    let trainBufferMin = 20
    let trainBadge = 'National Rail (ONCF / Intercity)'

    if (hasAlBoraqCorridor) {
        trainSpeedKmh = 220
        trainBufferMin = 15
        trainBadge = 'High-Speed Rail (Al Boraq LGV)'
    } else if (isMorocco) {
        trainSpeedKmh = 95
        trainBadge = 'Atlas Train (ONCF Network)'
    }

    const trainHours = (highwayDistanceKm / trainSpeedKmh) + (trainBufferMin / 60)
    const trainSeconds = Math.max(1800, Math.round(trainHours * 3600))

    const coachSpeedKmh = 72
    const coachBufferMin = 25
    const coachHours = ((highwayDistanceKm * 1.05) / coachSpeedKmh) + (coachBufferMin / 60)
    const coachSeconds = Math.max(2400, Math.round(coachHours * 3600))

    return {
        trainBadge: trainBadge,
        trainDurationText: formatDurationHuman(trainSeconds),
        trainSeconds: trainSeconds,
        coachBadge: isMorocco ? 'Express Coach (CTM / Supratours)' : 'Intercity Express Bus',
        coachDurationText: formatDurationHuman(coachSeconds),
        coachSeconds: coachSeconds
    }
}

async function renderRouteCard(routeData) {
    if (!canvasModule) return null

    try {
        const { createCanvas } = canvasModule
        const width = 1200
        const height = 675
        const canvas = createCanvas(width, height)
        const ctx = canvas.getContext('2d')

        // 1. Background Obsidian Gradient
        const bgGrad = ctx.createLinearGradient(0, 0, width, height)
        bgGrad.addColorStop(0, '#0a0d14')
        bgGrad.addColorStop(0.5, '#0f1422')
        bgGrad.addColorStop(1, '#080b11')
        ctx.fillStyle = bgGrad
        ctx.fillRect(0, 0, width, height)

        // 2. Ambient Glow Spheres
        const glowLeft = ctx.createRadialGradient(250, 180, 10, 250, 180, 320)
        glowLeft.addColorStop(0, 'rgba(6, 182, 212, 0.15)')
        glowLeft.addColorStop(1, 'rgba(6, 182, 212, 0)')
        ctx.fillStyle = glowLeft
        ctx.fillRect(0, 0, width, height)

        const glowRight = ctx.createRadialGradient(950, 480, 10, 950, 480, 320)
        glowRight.addColorStop(0, 'rgba(132, 204, 22, 0.12)')
        glowRight.addColorStop(1, 'rgba(132, 204, 22, 0)')
        ctx.fillStyle = glowRight
        ctx.fillRect(0, 0, width, height)

        // 3. Top Header Bar
        ctx.fillStyle = '#06b6d4'
        ctx.font = 'bold 20px sans-serif'
        ctx.fillText('SAZIKI TELEMETRY ROUTE RADAR', 60, 65)

        // Country Pill
        ctx.fillStyle = 'rgba(255, 255, 255, 0.08)'
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.roundRect(width - 240, 42, 180, 34, 17)
        ctx.fill()
        ctx.stroke()

        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 15px sans-serif'
        ctx.textAlign = 'center'
        ctx.fillText(routeData.country.toUpperCase(), width - 150, 64)
        ctx.textAlign = 'left'

        // 4. Hero Node Connection Visualizer
        const cardY = 105
        const cardH = 175
        ctx.fillStyle = 'rgba(18, 24, 38, 0.75)'
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.roundRect(60, cardY, width - 120, cardH, 20)
        ctx.fill()
        ctx.stroke()

        // Origin Node (Cyan)
        ctx.fillStyle = '#06b6d4'
        ctx.beginPath()
        ctx.arc(130, cardY + 70, 14, 0, Math.PI * 2)
        ctx.fill()

        ctx.strokeStyle = '#06b6d4'
        ctx.lineWidth = 3
        ctx.beginPath()
        ctx.arc(130, cardY + 70, 24, 0, Math.PI * 2)
        ctx.stroke()

        ctx.fillStyle = '#94a3b8'
        ctx.font = '14px sans-serif'
        ctx.fillText('ORIGIN DEPARTURE', 170, cardY + 54)

        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 32px sans-serif'
        const originDisplay = routeData.originName.length > 15 ? routeData.originName.slice(0, 14) + '...' : routeData.originName
        ctx.fillText(originDisplay, 170, cardY + 92)

        // Destination Node (Lime)
        ctx.fillStyle = '#84cc16'
        ctx.beginPath()
        ctx.arc(width - 130, cardY + 70, 14, 0, Math.PI * 2)
        ctx.fill()

        ctx.strokeStyle = '#84cc16'
        ctx.lineWidth = 3
        ctx.beginPath()
        ctx.arc(width - 130, cardY + 70, 24, 0, Math.PI * 2)
        ctx.stroke()

        ctx.fillStyle = '#94a3b8'
        ctx.font = '14px sans-serif'
        ctx.textAlign = 'right'
        ctx.fillText('DESTINATION ARRIVAL', width - 170, cardY + 54)

        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 32px sans-serif'
        const destDisplay = routeData.destName.length > 15 ? routeData.destName.slice(0, 14) + '...' : routeData.destName
        ctx.fillText(destDisplay, width - 170, cardY + 92)
        ctx.textAlign = 'left'

        // Central Connector Path Line
        ctx.strokeStyle = 'rgba(6, 182, 212, 0.4)'
        ctx.lineWidth = 3
        ctx.setLineDash([8, 8])
        ctx.beginPath()
        ctx.moveTo(420, cardY + 70)
        ctx.lineTo(width - 420, cardY + 70)
        ctx.stroke()
        ctx.setLineDash([])

        // Center Distance Badge
        ctx.fillStyle = '#0f172a'
        ctx.strokeStyle = '#06b6d4'
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.roundRect(width / 2 - 75, cardY + 48, 150, 44, 22)
        ctx.fill()
        ctx.stroke()

        ctx.fillStyle = '#38bdf8'
        ctx.font = 'bold 18px sans-serif'
        ctx.textAlign = 'center'
        ctx.fillText(routeData.highwayDistanceText, width / 2, cardY + 76)
        ctx.textAlign = 'left'

        // 5. Three Bento Comparison Tiles
        const bentoY = 305
        const bentoW = 340
        const bentoH = 300
        const gap = 30

        // Tile 1: Fast Highway (Autoroute)
        const tile1X = 60
        ctx.fillStyle = 'rgba(15, 23, 42, 0.85)'
        ctx.strokeStyle = 'rgba(6, 182, 212, 0.35)'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.roundRect(tile1X, bentoY, bentoW, bentoH, 18)
        ctx.fill()
        ctx.stroke()

        ctx.fillStyle = '#06b6d4'
        ctx.font = 'bold 16px sans-serif'
        ctx.fillText('HIGHWAY / AUTOROUTE', tile1X + 24, bentoY + 40)

        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 44px sans-serif'
        ctx.fillText(routeData.highwayDurationText, tile1X + 24, bentoY + 100)

        ctx.fillStyle = '#94a3b8'
        ctx.font = '15px sans-serif'
        ctx.fillText('• Distance: ' + routeData.highwayDistanceText, tile1X + 24, bentoY + 150)
        ctx.fillText('• Avg Speed: ~' + routeData.highwayAvgSpeed + ' km/h', tile1X + 24, bentoY + 185)
        ctx.fillText('• Profile: Fastest Tollway', tile1X + 24, bentoY + 220)

        ctx.fillStyle = 'rgba(6, 182, 212, 0.18)'
        ctx.beginPath()
        ctx.roundRect(tile1X + 24, bentoY + 245, 130, 28, 8)
        ctx.fill()
        ctx.fillStyle = '#38bdf8'
        ctx.font = 'bold 12px sans-serif'
        ctx.fillText('FASTEST ROUTE', tile1X + 38, bentoY + 264)

        // Tile 2: National Road (Avoid Highways)
        const tile2X = tile1X + bentoW + gap
        ctx.fillStyle = 'rgba(15, 23, 42, 0.85)'
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.roundRect(tile2X, bentoY, bentoW, bentoH, 18)
        ctx.fill()
        ctx.stroke()

        ctx.fillStyle = '#a855f7'
        ctx.font = 'bold 16px sans-serif'
        ctx.fillText('NATIONAL / FREE ROAD', tile2X + 24, bentoY + 40)

        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 44px sans-serif'
        ctx.fillText(routeData.nationalDurationText, tile2X + 24, bentoY + 100)

        ctx.fillStyle = '#94a3b8'
        ctx.font = '15px sans-serif'
        ctx.fillText('• Distance: ' + routeData.nationalDistanceText, tile2X + 24, bentoY + 150)
        ctx.fillText('• Avg Speed: ~' + routeData.nationalAvgSpeed + ' km/h', tile2X + 24, bentoY + 185)
        ctx.fillText('• Profile: Toll-Free / Scenic', tile2X + 24, bentoY + 220)

        ctx.fillStyle = 'rgba(168, 85, 247, 0.18)'
        ctx.beginPath()
        ctx.roundRect(tile2X + 24, bentoY + 245, 120, 28, 8)
        ctx.fill()
        ctx.fillStyle = '#c084fc'
        ctx.font = 'bold 12px sans-serif'
        ctx.fillText('NO TOLLWAYS', tile2X + 38, bentoY + 264)

        // Tile 3: Public Transit & Rail
        const tile3X = tile2X + bentoW + gap
        ctx.fillStyle = 'rgba(15, 23, 42, 0.85)'
        ctx.strokeStyle = 'rgba(132, 204, 22, 0.35)'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.roundRect(tile3X, bentoY, bentoW, bentoH, 18)
        ctx.fill()
        ctx.stroke()

        ctx.fillStyle = '#84cc16'
        ctx.font = 'bold 16px sans-serif'
        ctx.fillText('TRANSIT / TRAIN / COACH', tile3X + 24, bentoY + 40)

        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 44px sans-serif'
        ctx.fillText(routeData.transit.trainDurationText, tile3X + 24, bentoY + 100)

        ctx.fillStyle = '#94a3b8'
        ctx.font = '14px sans-serif'
        const trainLabel = routeData.transit.trainBadge.length > 28 ? routeData.transit.trainBadge.slice(0, 27) + '...' : routeData.transit.trainBadge
        ctx.fillText('• Rail: ' + trainLabel, tile3X + 24, bentoY + 150)
        ctx.fillText('• Rail Time: ~' + routeData.transit.trainDurationText, tile3X + 24, bentoY + 185)
        ctx.fillText('• Coach: ~' + routeData.transit.coachDurationText + ' (CTM/Bus)', tile3X + 24, bentoY + 220)

        ctx.fillStyle = 'rgba(132, 204, 22, 0.18)'
        ctx.beginPath()
        ctx.roundRect(tile3X + 24, bentoY + 245, 140, 28, 8)
        ctx.fill()
        ctx.fillStyle = '#a3e635'
        ctx.font = 'bold 12px sans-serif'
        ctx.fillText('PUBLIC TRANSIT', tile3X + 36, bentoY + 264)

        // 6. Output Buffer
        if (typeof canvas.toBuffer === 'function') {
            return canvas.toBuffer('image/png')
        }
    } catch (err) {}

    return null
}

function buildRouteCaption(data) {
    const lines = [
        '⌘ *𝗟𝗢𝗖𝗔𝗟 𝗥𝗢𝗨𝗧𝗘 𝗡𝗔𝗩𝗜𝗚𝗔𝗧𝗢𝗥* ⌘',
        '',
        '✦ *𝗥𝗢𝗨𝗧𝗘 𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*',
        '> ✦ *Origin:* ' + data.originDisplayName + ' (' + data.country + ')',
        '> ✦ *Destination:* ' + data.destDisplayName + ' (' + data.country + ')',
        '> ◈ *Direct Distance:* ' + data.highwayDistanceText,
        '',
        '✦ *𝗠𝗨𝗟𝗧𝗜-𝗠𝗢𝗗𝗘 𝗖𝗢𝗠𝗣𝗔𝗥𝗜𝗦𝗢𝗡*',
        '> ✦ *1. Fastest Highway (Autoroute):*',
        '>    • *Duration:* ' + data.highwayDurationText,
        '>    • *Distance:* ' + data.highwayDistanceText + ' (~' + data.highwayAvgSpeed + ' km/h)',
        '>    • *Profile:* Express Tollway / Highway',
        '',
        '> ✦ *2. National Road (Avoid Tolls):*',
        '>    • *Duration:* ' + data.nationalDurationText,
        '>    • *Distance:* ' + data.nationalDistanceText + ' (~' + data.nationalAvgSpeed + ' km/h)',
        '>    • *Profile:* Free National & Regional Roads',
        '',
        '> ✦ *3. Public Transit (Train & Coach):*',
        '>    • *Train / Rail:* ~' + data.transit.trainDurationText + ' (' + data.transit.trainBadge + ')',
        '>    • *Express Bus:* ~' + data.transit.coachDurationText + ' (' + data.transit.coachBadge + ')',
        '',
        '✦ *𝗢𝗡-𝗧𝗔𝗣 𝗚𝗢𝗢𝗚𝗟𝗘 𝗠𝗔𝗣𝗦 𝗡𝗔𝗩𝗜𝗚𝗔𝗧𝗜𝗢𝗡*',
        '> ◈ *Fast Driving (Highway):*',
        '> ' + data.links.drivingFast,
        '',
        '> ◈ *Driving (Avoid Highways):*',
        '> ' + data.links.drivingNoHighways,
        '',
        '> ◈ *Public Transit / Train:*',
        '> ' + data.links.transit,
        '',
        '▷ _Tap any direct Google Maps link above to launch live GPS turn-by-turn navigation._'
    ]

    return lines.join('\n')
}

function buildUsageHelp(usedPrefix, command) {
    return [
        '⌘ *𝗟𝗢𝗖𝗔𝗟 𝗥𝗢𝗨𝗧𝗘 𝗣𝗟𝗔𝗡𝗡𝗘𝗥* ⌘',
        '',
        '✦ *𝗢𝗩𝗘𝗥𝗩𝗜𝗘𝗪*',
        '> ◈ Calculate and compare driving, toll-free national roads, and public transit (train/coach) routes between any two cities with on-tap Google Maps navigation.',
        '',
        '✦ *𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗦𝗬𝗡𝗧𝗔𝗫*',
        '> ✦ *With Country:* ' + usedPrefix + command + ' <country> | <origin> to <destination>',
        '> ✦ *Direct (Default Morocco):* ' + usedPrefix + command + ' <origin> to <destination>',
        '',
        '✦ *𝗘𝗫𝗔𝗠𝗣𝗟𝗘𝗦*',
        '> ◈ ' + usedPrefix + command + ' morocco | fes to rabat',
        '> ◈ ' + usedPrefix + command + ' morocco | casablanca -> tangier',
        '> ◈ ' + usedPrefix + command + ' marrakech to agadir',
        '> ◈ ' + usedPrefix + command + ' france | paris to lyon',
        '> ◈ ' + usedPrefix + command + ' spain | madrid -> barcelona',
        '',
        '▷ _Supports separators: to, ->, -->, -, or vers._'
    ].join('\n')
}

export default async function handler(m, extra = {}) {
    const sock = extra.sock || extra.conn
    const usedPrefix = extra.usedPrefix || '.'
    const command = extra.command || 'local'
    const rawText = extra.text || (Array.isArray(extra.args) ? extra.args.join(' ') : '')
    const chatId = m.chat || (m.key && m.key.remoteJid) || m.sender

    const parsed = parseRouteInput(rawText)

    if (!parsed) {
        skipQuota(m, extra)
        return m.reply(buildUsageHelp(usedPrefix, command))
    }

    await m.reply(
        [
            '〘 ⏳ 〙 *Calculating Route Telemetry...*',
            '',
            '> ✦ *Origin:* ' + parsed.origin,
            '> ✦ *Destination:* ' + parsed.destination,
            '> ✦ *Scope:* ' + parsed.country,
            '> ◈ *Status:* Geocoding coordinates & querying OSRM routing matrix...'
        ].join('\n')
    )

    try {
        const [originGeo, destGeo] = await Promise.all([
            geocodeLocation(parsed.origin, parsed.country),
            geocodeLocation(parsed.destination, parsed.country)
        ])

        if (!originGeo) {
            skipQuota(m, extra)
            return m.reply(
                [
                    '〘 ✕ 〙 *Origin Location Not Found*',
                    '',
                    '> ✦ *Input:* ' + parsed.origin,
                    '> ◈ *Tip:* Check city spelling or specify country (e.g. `' + usedPrefix + command + ' morocco | ' + parsed.origin + ' to ' + parsed.destination + '`).'
                ].join('\n')
            )
        }

        if (!destGeo) {
            skipQuota(m, extra)
            return m.reply(
                [
                    '〘 ✕ 〙 *Destination Location Not Found*',
                    '',
                    '> ✦ *Input:* ' + parsed.destination,
                    '> ◈ *Tip:* Check city spelling or specify country (e.g. `' + usedPrefix + command + ' morocco | ' + parsed.origin + ' to ' + parsed.destination + '`).'
                ].join('\n')
            )
        }

        const osrmResult = await queryOsrmRoute(originGeo, destGeo)

        const highwayDistanceMeters = osrmResult.distanceMeters
        const highwayDurationSeconds = osrmResult.durationSeconds
        const highwayDistanceKm = highwayDistanceMeters / 1000

        const nationalDistanceMeters = Math.round(highwayDistanceMeters * 1.08)
        const nationalAvgSpeedKmh = 68
        const nationalDurationSeconds = Math.round(((nationalDistanceMeters / 1000) / nationalAvgSpeedKmh) * 3600)

        const highwayAvgSpeedKmh = Math.round((highwayDistanceKm / (highwayDurationSeconds / 3600))) || 105

        const transitMetrics = calculateTransitMetrics(
            highwayDistanceKm,
            parsed.country,
            originGeo.displayName,
            destGeo.displayName
        )

        const originEnc = encodeURIComponent(originGeo.name || (originGeo.displayName + ', ' + parsed.country))
        const destEnc = encodeURIComponent(destGeo.name || (destGeo.displayName + ', ' + parsed.country))

        const linkDrivingFast = 'https://www.google.com/maps/dir/?api=1&origin=' + originEnc + '&destination=' + destEnc + '&travelmode=driving'
        const linkDrivingNoHighways = 'https://www.google.com/maps/dir/?api=1&origin=' + originEnc + '&destination=' + destEnc + '&travelmode=driving&dir_flg=d&avoid=highways'
        const linkTransit = 'https://www.google.com/maps/dir/?api=1&origin=' + originEnc + '&destination=' + destEnc + '&travelmode=transit'

        const routeData = {
            country: parsed.country,
            originName: originGeo.displayName,
            destName: destGeo.displayName,
            originDisplayName: originGeo.displayName,
            destDisplayName: destGeo.displayName,
            highwayDistanceText: formatDistanceKm(highwayDistanceMeters),
            highwayDurationText: formatDurationHuman(highwayDurationSeconds),
            highwayAvgSpeed: highwayAvgSpeedKmh,
            nationalDistanceText: formatDistanceKm(nationalDistanceMeters),
            nationalDurationText: formatDurationHuman(nationalDurationSeconds),
            nationalAvgSpeed: nationalAvgSpeedKmh,
            transit: transitMetrics,
            links: {
                drivingFast: linkDrivingFast,
                drivingNoHighways: linkDrivingNoHighways,
                transit: linkTransit
            }
        }

        const caption = buildRouteCaption(routeData)
        const cardBuffer = await renderRouteCard(routeData)

        if (cardBuffer && Buffer.isBuffer(cardBuffer)) {
            await sock.sendMessage(
                chatId,
                {
                    image: cardBuffer,
                    caption: caption
                },
                { quoted: m }
            )
        } else {
            await sock.sendMessage(
                chatId,
                {
                    text: caption
                },
                { quoted: m }
            )
        }
    } catch (err) {
        skipQuota(m, extra)
        await m.reply(
            [
                '〘 ✕ 〙 *Route Calculation Failed*',
                '',
                '> ✦ *Reason:* ' + (err && err.message ? err.message : 'Unexpected routing service error.'),
                '> ◈ *Tip:* Ensure the two locations have connecting roads across the same land mass.',
                '',
                '▷ _No daily limit was deducted for this request._'
            ].join('\n')
        )
    }
}

handler.help = ['local [country] | <origin> to <destination>', 'route <origin> to <destination>']
handler.tags = ['tools', 'internet']
handler.command = /^(local|route|localroute|distance|trajet|direction)$/i
handler.limit = 1