/**
 * 抓取欧冠黄牌 / 红牌榜（球员级）→ src/data/cards.json
 *
 * 数据源：FotMob 公开统计端点（非官方 API，免 key）
 *   https://data.fotmob.com/stats/42/season/<seasonId>/yellow_card.json   球员黄牌榜
 *   https://data.fotmob.com/stats/42/season/<seasonId>/red_card.json      球员红牌榜
 *   https://data.fotmob.com/stats/42/season/<seasonId>/total_yel_card_team.json  球队黄牌
 *   https://data.fotmob.com/stats/42/season/<seasonId>/total_red_card_team.json  球队红牌
 *
 * 端点命名注意：球员级是 `yellow_card` / `red_card`，
 * **不是** `total_yel_card_player`（那个会返回 403）。
 * 端点 URL 可从联赛页 JSON 的 stats.players[].fetchAllUrl 复核。
 *
 * 说明：
 *   - 42 = Champions League 模板 id；seasonId 为 FotMob 的 TournamentId
 *     （26/27 赛季 = 47760，可用 https://www.fotmob.com/api/data/leagues?id=42 复核）
 *   - 响应为 gzip，Node 的 fetch 会自动解压；需带 UA + Referer，否则 403/404
 *   - 只保留 StatValue > 0 的记录
 *   - 结果落盘为静态 JSON，前端不直连第三方（CORS + 稳定性）
 *
 * 用法：node scripts/fetch-cards.mjs [seasonId] [--force]
 *
 *   seasonId  可选，缺省用 DEFAULT_SEASON；`--force` 不会被误当成赛季号
 *   --force   跳过「比赛日 ±2 天」窗口判断，本地手动刷新用（等价 CARDS_FORCE=1）
 *
 * 数据源分工（2026-12 起）：
 *   - data.fotmob.com/stats/*    榜单数据，Node 直接 fetch，无需签名
 *   - www.fotmob.com/api/data/*  赛程与比赛详情，被 `x-mas` 签名头门控
 *     该签名绑定 URL，既无法在 Node 侧构造，也不能跨 URL 复用（实测 401）。
 *     故改由 scripts/lib/fotmob-browser.mjs 以「导航页面 + 拦截页面自发请求」获取
 *     （页面自身的请求必然带正确签名；自行在页面内 fetch 实测不稳定）。
 *     此链路失败时降级：榜单主体仍写入，红牌停赛轮次置 null（前端显示「停赛 1 场」）。
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createFotmobBrowser } from './lib/fotmob-browser.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, '..', 'src', 'data', 'cards.json')

/**
 * 比赛红牌事件缓存。
 * 红牌发生的轮次是历史事实、不会变化，因此按 gameId 缓存后可长期复用：
 * 常态下每轮只新增 1~2 场需要请求，既降低耗时也规避 /api/data/* 的限流。
 */
const CACHE_DIR = join(HERE, 'cache')
const CACHE_FILE = join(CACHE_DIR, 'match-card-events.json')

/** FotMob 欧冠模板 id（固定） */
const LEAGUE_ID = 42
/** 26/27 赛季 TournamentId，可用命令行参数覆盖 */
const DEFAULT_SEASON = 47760

/** 榜单展示上限（题目要求前十） */
const TOP_N = 10

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://www.fotmob.com/leagues/42/overview/champions-league',
  Accept: 'application/json',
}

/** 单个统计端点 → 精简后的记录数组 */
async function fetchStat(seasonId, statName) {
  const url = `https://data.fotmob.com/stats/${LEAGUE_ID}/season/${seasonId}/${statName}.json`
  const res = await fetch(url, { headers: HEADERS })
  if (!res.ok) throw new Error(`${statName}: HTTP ${res.status} ${url}`)
  const json = await res.json()

  const list = json?.TopLists?.[0]?.StatList
  if (!Array.isArray(list)) throw new Error(`${statName}: 响应缺少 TopLists[0].StatList`)

  return list
    .filter((r) => (r.StatValue ?? 0) > 0)
    .map((r) => ({
      player: r.ParticipantName,
      playerId: r.ParticiantId,
      team: r.TeamName ?? null,
      teamId: r.TeamId ?? null,
      color: r.TeamColor ?? null,
      country: r.ParticipantCountryCode ?? null,
      count: r.StatValue,
      // 副统计：黄牌榜里的 SubStatValue 是红牌数，反之亦然
      other: r.SubStatValue ?? 0,
      appearances: r.MatchesPlayed ?? 0,
      minutes: r.MinutesPlayed ?? 0,
    }))
}

/** 解析赛程：已完赛场次 + 已完成的最大轮次（round 形如 "1".."8"）+ 已知赛季 id 列表 */
function parseSchedule(leaguesJson) {
  const all = leaguesJson?.fixtures?.allMatches ?? []
  const played = all.filter((m) => m.status?.finished)
  const playedMaxRound = played.length
    ? Math.max(...played.map((m) => Number(m.round) || 0))
    : 0
  const seasonIds = (leaguesJson?.stats?.seasonStatLinks ?? [])
    .map((s) => s.TournamentId)
    .filter(Boolean)
  return { played, playedMaxRound, seasonIds }
}

/**
 * 定位红牌「发生在第几轮」——停赛状态不能只靠赛季累计数推断。
 *
 * 规则：红牌（直接红牌或两黄变红）自动停赛**下一场**，执行完毕即可出场。
 * 因此「MD1 吃红牌」的球员在 MD2 停赛后，MD3 是可以打的；而「MD2 吃红牌」的
 * 球员才需要在 MD3 停赛。两者在累计红牌数上完全一样（都是 1），
 * 必须回到比赛事件层（matchDetails）才能区分。
 *
 * 只抓红牌球员所在球队的已完赛比赛，按 gameId 去重后一次性批量请求，
 * 在页面内并发执行且只回传红牌事件（单场 290KB → 数百字节），成本可控。
 */
/** 读取比赛红牌事件缓存（仅本赛季有效） */
function loadCardEventCache(seasonId) {
  try {
    const j = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    if (Number(j?.seasonId) === Number(seasonId) && j?.matches) return j.matches
  } catch {
    /* 缓存缺失或损坏：从空开始 */
  }
  return {}
}

/** 写回缓存；只合并成功取到的比赛，失败项不落盘以便下次重试 */
function saveCardEventCache(seasonId, matches) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(CACHE_FILE, JSON.stringify({ seasonId, matches }, null, 2) + '\n', 'utf8')
  } catch (e) {
    console.warn(`   ⚠️ 红牌事件缓存写入失败：${e.message}`)
  }
}

async function resolveRedCardRounds(api, redPlayers, played, seasonId) {
  const info = new Map()
  if (!redPlayers.length || !played.length) return info

  /** gameId → { round, players:Set } —— 同一场若两队都有红牌球员只抓一次 */
  const games = new Map()
  for (const p of redPlayers) {
    const teamId = String(p.teamId ?? '')
    if (!teamId) continue
    for (const m of played) {
      if (String(m.home?.id) !== teamId && String(m.away?.id) !== teamId) continue
      const key = String(m.id)
      if (!games.has(key)) games.set(key, { round: Number(m.round) || 0, players: new Set() })
      games.get(key).players.add(p.playerId)
    }
  }

  const tasks = [...games.entries()].map(([gameId, v]) => ({ gameId, ...v }))

  // 命中缓存的历史比赛不再请求，只抓新增的
  const cache = loadCardEventCache(seasonId)
  const byId = new Map(played.map((m) => [String(m.id), m]))
  const cachedCount = tasks.filter((t) => cache[t.gameId]).length
  const missing = tasks
    .filter((t) => !cache[t.gameId])
    .map((t) => ({ matchId: t.gameId, pageUrl: byId.get(String(t.gameId))?.pageUrl }))
    .filter((t) => t.pageUrl)

  if (missing.length) {
    console.log(
      `   红牌事件：命中缓存 ${cachedCount} 场，需导航抓取 ${missing.length} 场`,
    )
    const fetched = await api.fetchMatchCardEvents(missing, { gapMs: 600 })

    let okCount = 0
    const failed = []
    for (const [id, res] of Object.entries(fetched)) {
      if (res?.ok) {
        cache[id] = res.events
        okCount++
      } else {
        failed.push(`${id}(${res?.status ?? '?'})`)
      }
    }
    if (failed.length) {
      const head = failed.slice(0, 5).join(', ')
      console.warn(
        `   ⚠️ ${failed.length} 场详情获取失败：${head}${failed.length > 5 ? ' …' : ''}`,
      )
    }
    if (okCount) saveCardEventCache(seasonId, cache)
  } else {
    console.log(`   红牌事件：全部命中缓存（${tasks.length} 场）`)
  }

  for (const { gameId, round, players } of tasks) {
    const events = cache[gameId]
    if (!events) {
      console.warn(`   ⚠️ 比赛 ${gameId} 无红牌事件数据，该场轮次无法定位`)
      continue
    }
    for (const e of events) {
      // 直接红牌 Red / 两黄变红 YellowRed 都判停赛一场
      if (!players.has(e.playerId)) continue
      // 同一球员若多次吃红，保留最早一次
      const prev = info.get(e.playerId)
      if (prev && prev.matchday <= round) continue
      info.set(e.playerId, {
        matchday: round,
        minute: e.minute,
        reason: e.reason,
        secondYellow: e.card === 'YellowRed',
      })
    }
  }

  return info
}

/** 校验赛季 id：不在 FotMob 已知列表时告警（不阻断） */
function assertSeasonIds(ids, seasonId) {
  if (!ids.length) return
  if (!ids.includes(seasonId)) {
    console.warn(`⚠️  赛季 ${seasonId} 不在 FotMob 已知列表：${ids.join(', ')}`)
    console.warn(`   最新可用赛季：${ids[0]}`)
  }
}

/** "YYYY-MM-DD" 加减天数（纯字符串运算，避开时区问题） */
function addDays(dateKey, days) {
  const [y, m, d] = dateKey.split('-').map(Number)
  const t = Date.UTC(y, m - 1, d) + days * 86400000
  const dt = new Date(t)
  const p = (n) => String(n).padStart(2, '0')
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`
}

/** 取北京时间的今天（UTC+8），返回 YYYY-MM-DD */
function beijingToday() {
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}`
}

/**
 * 是否处于「更新窗口」：每个比赛日的前 2 天到后 2 天。
 * 读取本项目 fixtures.json 的真实赛程（欧洲本地日期，需 +1 天换算成北京日期）。
 * 通过 --force / 环境变量 CARDS_FORCE=1 可跳过该判断（本地手动刷新用）。
 */
function inUpdateWindow() {
  if (process.env.CARDS_FORCE === '1' || process.argv.includes('--force')) return true

  const fixtures = join(HERE, '..', 'src', 'data', 'fixtures.json')
  if (!existsSync(fixtures)) return true // 拿不到赛程就别拦着，交给上层判断

  let rounds
  try {
    rounds = JSON.parse(readFileSync(fixtures, 'utf8')).data.value
  } catch {
    return true
  }

  const today = beijingToday()
  const days = rounds.flatMap((r) =>
    r.match.map((m) => {
      // "MM/DD/YYYY" → 北京日期（欧洲晚场 21:00 ≈ 北京次日 03:00）
      const [mm, dd, yy] = m.dateTime.split(' ')[0].split('/').map(Number)
      const t = Date.UTC(yy, mm - 1, dd) + 86400000
      const dt = new Date(t)
      const p = (n) => String(n).padStart(2, '0')
      return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`
    }),
  )

  const PAD = 2 // 比赛日前后各 2 天
  const nearest = days
    .map((d) => Math.round((Date.parse(d) - Date.parse(today)) / 86400000))
    .reduce((best, diff) => (Math.abs(diff) < Math.abs(best) ? diff : best), 999)

  const inWindow = Math.abs(nearest) <= PAD
  if (!inWindow) {
    console.log(
      `⏭不在更新窗口（距最近比赛日 ${nearest} 天，允许 ±${PAD} 天）— 跳过抓取`,
    )
    console.log(`   今天（北京时间）：${today}`)
  }
  return inWindow
}

const seasonArg = process.argv.slice(2).find((a) => !a.startsWith('-'))
const seasonId = seasonArg === undefined ? DEFAULT_SEASON : Number(seasonArg)

if (!Number.isInteger(seasonId) || seasonId <= 0) {
  console.error(
    `❌ 赛季号无效：${seasonArg}（应为 FotMob TournamentId，如 ${DEFAULT_SEASON}）`,
  )
  process.exit(1)
}

try {
  // 非更新窗口直接跳过（退出码 0，让 CI 的"有变化才提交"逻辑保持安静）
  if (!inUpdateWindow()) {
    process.exit(0)
  }

  const [yellowPlayers, redPlayers, yellowTeams, redTeams] = await Promise.all([
    fetchStat(seasonId, 'yellow_card'),
    fetchStat(seasonId, 'red_card'),
    fetchStat(seasonId, 'total_yel_card_team'),
    fetchStat(seasonId, 'total_red_card_team'),
  ])

  // 已进行的轮次：取榜上球员出场数的最大值（FotMob 每场后更新）
  const maxApps = Math.max(
    0,
    ...[...yellowPlayers, ...redPlayers].map((p) => p.appearances),
  )

  // 红牌停赛推算：需要「红牌发生在第几轮」，故回到比赛事件层定位。
  // 该链路依赖 /api/data/*（x-mas 签名，走浏览器桥）；失败时降级，不阻断榜单产出。
  const topReds = redPlayers.slice(0, TOP_N)
  let played = []
  let playedMaxRound = 0
  let redInfo = new Map()
  let api = null
  try {
    api = await createFotmobBrowser()
    const sched = parseSchedule(api.leagues)
    played = sched.played
    playedMaxRound = sched.playedMaxRound
    assertSeasonIds(sched.seasonIds, seasonId)
    redInfo = await resolveRedCardRounds(api, topReds, played, seasonId)
  } catch (e) {
    console.warn(`⚠️  赛程 / 红牌轮次获取失败，降级为「轮次未知」：${e.message}`)
    console.warn('   → 榜单主体照常写入，banMatchday 置 null（前端显示「停赛 1 场」）')
  } finally {
    if (api) await api.close()
  }

  const roundsCovered = Math.max(maxApps, playedMaxRound)

  /**
   * 红牌停赛一场，执行完毕即可出场：
   *   banMatchday = redAtMatchday + 1
   *   banServed   = banMatchday <= roundsCovered
   * 抓不到轮次时置 null，前端回退为「停赛 1 场」而不武断断言「停赛中」。
   */
  const redPlayersWithBan = topReds.map((p) => {
    const hit = redInfo.get(p.playerId) ?? null
    const banMatchday = hit ? hit.matchday + 1 : null
    return {
      ...p,
      redAtMatchday: hit?.matchday ?? null,
      redMinute: hit?.minute ?? null,
      redReason: hit?.reason ?? null,
      redSecondYellow: hit?.secondYellow ?? null,
      banMatchday,
      banServed: banMatchday == null ? null : banMatchday <= roundsCovered,
    }
  })

  const payload = {
    season: '2026/2027',
    seasonId,
    /** 数据快照时间（北京时间，精确到分钟）——UI 直接展示这个值 */
    updatedAt: (() => {
      const bj = new Date(Date.now() + 8 * 3600 * 1000)
      const p = (n) => String(n).padStart(2, '0')
      return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`
    })(),
    /** 更新规则说明（UI 展示） */
    updatePolicy: '每个比赛日前 2 天至后 2 天，每天 09:00 自动更新（北京时间）',
    source: 'FotMob (data.fotmob.com)',
    topN: TOP_N,
    /** 数据覆盖到的轮次 */
    roundsCovered,
    /** 球员级：只保留牌数最多的 TOP_N 位 */
    yellowPlayers: yellowPlayers.slice(0, TOP_N),
    /** 红牌附带停赛推算字段（redAtMatchday / banMatchday / banServed 等） */
    redPlayers: redPlayersWithBan,
    /** 球队级总量（参考用，不做停赛推算） */
    yellowTeams: yellowTeams.slice(0, TOP_N),
    redTeams: redTeams.slice(0, TOP_N),
  }
  writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8')

  console.log(`✅ 球员黄牌 TOP${payload.yellowPlayers.length} / 红牌 TOP${payload.redPlayers.length}`)
  console.log(`   球队黄牌 ${yellowTeams.length} 队 / 球队红牌 ${redTeams.length} 队`)
  console.log(`   覆盖轮次：${roundsCovered}轮  更新时间：${payload.updatedAt}（北京时间）`)
  console.log(`   → ${OUT}`)
  const maxY = payload.yellowPlayers[0]
  if (maxY) {
    console.log(`   黄牌 TOP1: ${maxY.player} (${maxY.team}) ${maxY.count} 黄`)
  }
  if (payload.redPlayers.length) {
    console.log('   红牌停赛推算：')
    for (const r of payload.redPlayers) {
      const at = r.redAtMatchday == null ? '轮次未知' : `MD${r.redAtMatchday} ${r.redMinute ?? '?'}'`
      const ban =
        r.banMatchday == null
          ? '停赛 1 场（执行轮次未知）'
          : r.banServed
            ? `MD${r.banMatchday} 已停赛完毕 → 可出战`
            : `MD${r.banMatchday} 停赛`
      console.log(`     ${r.player.padEnd(24)} ${String(r.team).padEnd(20)} ${at.padEnd(14)} ${ban}`)
    }
  }
} catch (err) {
  console.error('❌ 抓取失败：', err.message)
  process.exitCode = 1
}