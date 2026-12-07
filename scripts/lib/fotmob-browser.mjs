/**
 * FotMob 页面桥（绕过 x-mas 签名门控）
 *
 * 背景（2026-12 起）：
 *   www.fotmob.com/api/data/* 被服务端要求携带 `x-mas` 签名头。
 *   该头由页面 JS 生成，载荷为 base64({ body: { url, code, foo, buildTime }, signature })，
 *   其中 `url` 参与签名 —— 实测同一签名跨 URL 复用返回 401。
 *
 * 曾尝试但**不可靠**的做法（已放弃）：
 *   在 page.evaluate 里自行 fetch。页面自身的请求虽为 200，但裸 fetch 无法稳定获得签名，
 *   实测多数情况直接 401（疑似 Cloudflare 对无头环境的行为评分），偶尔成功，不可依赖。
 *
 * 现行方案：**完全复用页面的自发请求**
 *   1. 导航到落地页，拦截页面自己发出的 /api/data/leagues 响应 → 拿到赛程；
 *   2. 逐场导航到比赛页（赛程中的 pageUrl），拦截页面自己发出的 /api/data/matchDetails 响应。
 *   页面自身请求必然带正确签名，不依赖任何逆向或模拟。
 *
 * 代价：每场需一次页面导航（约 2~5 秒）。因此调用方应对已处理过的比赛做持久缓存，
 *   使常态下每轮只需导航 1~2 场。
 *
 * 依赖：puppeteer-core（不下载浏览器，复用系统 Chrome / Chromium）
 */

import { existsSync } from 'node:fs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const BASE = 'https://www.fotmob.com'

/** 落地页：加载该页即可获得赛程（leagues）响应 */
const LANDING = `${BASE}/leagues/42/overview/champions-league`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 探测本机 Chrome / Chromium 可执行文件。
 * 优先环境变量，其次各平台常见路径（含 GitHub Actions ubuntu-latest 预装的 google-chrome）。
 */
export function detectChrome() {
  const cands = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA
      ? `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`
      : null,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)

  return cands.find((p) => existsSync(p)) ?? null
}

/** 轮询等待某个条件成立（用于等拦截到的响应回调完成解析） */
async function waitFor(getValue, { tries = 40, stepMs = 250 } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = getValue()
    if (v) return v
    await sleep(stepMs)
  }
  return getValue() ?? null
}

/** 从 matchDetails 响应里裁剪出红牌事件（单场原响应约 290KB，裁剪后仅数百字节） */
function extractCardEvents(detail) {
  const events = detail?.content?.matchFacts?.events?.events ?? []
  return events
    .filter((e) => e.card === 'Red' || e.card === 'YellowRed')
    .map((e) => ({
      playerId: e.playerId,
      card: e.card,
      minute: e.time ?? null,
      reason: e.cardReason?.defaultText ?? null,
    }))
}

/**
 * 创建页面桥。
 * @returns {Promise<{
 *   leagues: any,
 *   fetchMatchCardEvents: (matches: Array<{matchId:string|number, pageUrl:string}>, opts?:{gapMs?:number}) => Promise<Record<string,{ok:boolean,status?:number|null,events?:any[]}>>,
 *   close: () => Promise<void>,
 *   executablePath: string,
 * }>}
 */
export async function createFotmobBrowser({ timeoutMs = 90000, verbose = true } = {}) {
  let puppeteer
  try {
    puppeteer = (await import('puppeteer-core')).default
  } catch (e) {
    throw new Error(`puppeteer-core 未安装：${e.message}`)
  }

  const executablePath = detectChrome()
  if (!executablePath) {
    throw new Error('未找到 Chrome/Chromium，可通过环境变量 CHROME_PATH 指定')
  }

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
    ],
  })

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try {
      await browser.close()
    } catch {
      /* 关闭失败不影响主流程 */
    }
  }

  try {
    const page = await browser.newPage()
    await page.setUserAgent(UA)
    await page.setViewport({ width: 1366, height: 900 })
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' })
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
    })

    // ── 1) 落地页 → 拦截页面自发的 leagues 响应 ──
    let leagues = null
    const onLeagues = async (r) => {
      if (!leagues && r.url().includes('/api/data/leagues') && r.status() === 200) {
        try {
          leagues = await r.json()
        } catch {
          /* 解析失败则继续等待下一个响应 */
        }
      }
    }
    page.on('response', onLeagues)

    await page.goto(LANDING, { waitUntil: 'networkidle2', timeout: timeoutMs }).catch((e) => {
      if (verbose) console.warn(`   ⚠️ 落地页加载异常：${e.message}`)
    })

    await waitFor(() => leagues, { tries: 40, stepMs: 250 })
    page.off('response', onLeagues)

    if (!leagues) throw new Error('未能捕获赛程响应（/api/data/leagues）')

    /**
     * 逐场导航，拦截页面自发的 matchDetails 响应。
     * @param {Array<{matchId:string|number, pageUrl:string}>} matches
     */
    const fetchMatchCardEvents = async (matches, { gapMs = 800 } = {}) => {
      const out = {}
      for (const { matchId, pageUrl } of matches) {
        if (!pageUrl) {
          out[matchId] = { ok: false, status: null }
          continue
        }

        let detail = null
        const target = `matchDetails?matchId=${matchId}`
        const onDetail = async (r) => {
          if (!detail && r.url().includes(target) && r.status() === 200) {
            try {
              detail = await r.json()
            } catch {
              /* ignore */
            }
          }
        }
        page.on('response', onDetail)

        try {
          await page.goto(BASE + pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
          await waitFor(() => detail, { tries: 30, stepMs: 300 })
        } catch (e) {
          if (verbose) console.warn(`   ⚠️ 比赛页 ${matchId} 导航失败：${e.message}`)
        } finally {
          page.off('response', onDetail)
        }

        out[matchId] = detail
          ? { ok: true, events: extractCardEvents(detail) }
          : { ok: false, status: null }

        if (gapMs > 0) await sleep(gapMs)
      }
      return out
    }

    return { leagues, fetchMatchCardEvents, close, executablePath }
  } catch (e) {
    await close()
    throw e
  }
}
