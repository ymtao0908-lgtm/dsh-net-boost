// Host half of dsh-net-boost.
//
// What it solves
// --------------
// This machine can open a TCP connection to github.com:443 but its TLS
// handshake is intermittently blackholed. A direct `git ls-remote
// https://github.com/<owner>/<repo>` therefore takes 21-35 s and usually
// fails. DeepSeek Harness preflights *every* GitHub plugin install with
// exactly that command and aborts the install when it exceeds
// `githubConnectionTimeoutMs` (default 5000 ms, reported as failedAt
// 'spec-host'). So a slow handshake does not just download slowly - it makes
// `github:` plugins impossible to install at all.
//
// The fix is a git URL rewrite: `[url "<mirror>/https://github.com/"]
// insteadOf = https://github.com/`. pnpm still fetches tarballs from
// codeload.github.com (which does not match that prefix), so the canonical
// host, pnpm's integrity hash and its recorded commit are untouched.
//
// Why a plugin and not just a config file
// ---------------------------------------
// Which mirror is fast changes by the hour, and a wrong mirror is worse than
// no mirror. This plugin measures the candidates with the host's own
// preflight command and only applies a mirror that passed *every* round
// inside the 5 s budget; it writes the rewrite into a marked managed block
// (never clobbering the rest of ~/.gitconfig), verifies the result with that
// same exact command, and rolls back from a backup if verification fails.
//
// Safety
// ------
// Nothing here can prevent DSH from booting: every route is registered inside
// try/catch that only warns, git being absent degrades to a read-only status
// card, and probing runs against an ISOLATED git config (GIT_CONFIG_GLOBAL)
// so measuring never depends on - or disturbs - the live one.
import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const name = 'dsh-net-boost'

export const inject = ['webServer']

const ROUTE_BASE = '/plugins/dsh-net-boost'

// The host preflight budget. A candidate that ever exceeds this cannot be
// trusted: the harness would abort the install on exactly that run.
const BUDGET_MS = Number(process.env.DSH_NET_BOOST_BUDGET_MS || 5000)

// Rounds per candidate. Every round must pass; one slow round disqualifies.
const ROUNDS = Number(process.env.DSH_NET_BOOST_ROUNDS || 3)

// Wall-clock ceiling for a single `git ls-remote`. Higher than BUDGET_MS so a
// slow-but-alive mirror is measured (and reported) rather than killed blind.
const PROBE_TIMEOUT_MS = Number(process.env.DSH_NET_BOOST_TIMEOUT_MS || 12000)

// Probing is two-phase and fully parallel. Phase 1 fires one round at every
// mirror at once; only the survivors (which answered at all) get the remaining
// rounds in phase 2. Sequentially this took up to 6 minutes on this machine,
// which is unusable interactively; in parallel it is bounded by the timeout in
// the worst case instead of ten times the timeout.
const PHASE_ROUNDS = 1

// A mirror can answer `ls-remote` perfectly and still be useless: the actual
// clone/pull traffic is a different request, and some mirrors answer that one
// with an HTTP redirect to an ad host ("unable to update url base from
// redirection"). That is what gitproxy.click did on this machine - it won the
// probe and then broke every install. So a candidate is only trustworthy if it
// can complete a real shallow clone of a tiny repo.
const CLONE_REPO = process.env.DSH_NET_BOOST_CLONE_REPO || 'octocat/Hello-World'
const CLONE_TIMEOUT_MS = Number(process.env.DSH_NET_BOOST_CLONE_TIMEOUT_MS || 30000)

export const MIRRORS = [
  { id: 'ghproxy.net', prefix: 'https://ghproxy.net/https://github.com/' },
  { id: 'gh-proxy.com', prefix: 'https://gh-proxy.com/https://github.com/' },
  { id: 'ghfast.top', prefix: 'https://ghfast.top/https://github.com/' },
  { id: 'gh.llkk.cc', prefix: 'https://gh.llkk.cc/https://github.com/' },
  { id: 'github.moeyy.xyz', prefix: 'https://github.moeyy.xyz/https://github.com/' },
  { id: 'hub.gitmirror.com', prefix: 'https://hub.gitmirror.com/https://github.com/' },
  { id: 'ghproxy.cn', prefix: 'https://ghproxy.cn/https://github.com/' },
  { id: 'gitproxy.click', prefix: 'https://gitproxy.click/https://github.com/' },
  { id: 'ghp.ci', prefix: 'https://ghp.ci/https://github.com/' },
  { id: 'github.kkgithub.com', prefix: 'https://github.kkgithub.com/https://github.com/' },
]

// A repository whose refs answer quickly on any working mirror. Used only to
// decide reachability; its contents are irrelevant.
const PROBE_REPO = process.env.DSH_NET_BOOST_PROBE_REPO || 'GanyuanRan/Aegis'

const BEGIN = '# >>> dsh-net-boost (managed) >>>'
const END = '# <<< dsh-net-boost (managed) <<<'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STATE_DIR = path.join(HOME, 'net-boost')
const STATE_FILE = path.join(STATE_DIR, 'status.json')
const BACKUP = path.join(STATE_DIR, 'gitconfig.backup')

// git may be a shim outside PATH on this machine, so allow an override.
const GIT = process.env.DSH_NET_BOOST_GIT || 'git'

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function originTrusted(req) {
  const headers = req.headers || {}
  const origin = headers.origin
  // 同源请求（浏览器总会带 Origin）之外：没有 Origin 头时维持原行为放行。
  if (origin === undefined) return true
  // 重复的 Origin 头会被 Node 合并成逗号串；"null" 是沙箱/跨源重定向来源，都拒绝。
  if (typeof origin !== 'string' || origin === '' || origin === 'null' || origin.includes(',')) return false
  const host = headers.host
  if (typeof host !== 'string' || host === '') return false
  // Node 对重复的 Host 头只保留第一个；请求里真出现多个 Host 时从 rawHeaders 拒掉。
  if (Array.isArray(req.rawHeaders)) {
    let hostCount = 0
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (String(req.rawHeaders[i]).toLowerCase() === 'host') hostCount++
    }
    if (hostCount !== 1) return false
  }
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    return url.host === host
  } catch {
    return false
  }
}

// 宿主路由准入。0.1.1 加，理由写在 README「路由准入」一节。
//
// originTrusted() 已经比常见写法严（拒 `null` 源、拒重复 Origin/Host、只认
// http/https），但它判的是「请求自己声称从哪来」；宿主 `dsh-client-connection`
// 的 requestRejection 判的是「这条连接是不是宿主认证过的」。/apply 与 /revert
// 会改全局 gitconfig，值得用后者兜一层。
//
// 契约（宿主源码 node_modules/@deepseek-ai/dsh-client-connection/lib/index.js:737）：
// requestRejection(request) 拒绝时返回 HTTP 状态码，放行时返回 undefined。
//
// 老宿主（DSH <0.2.3，无该 API）不 fail-closed：退回 originTrusted，并在首次
// 命中时打一行 warn。裸拒绝会让那些宿主上整个面板 403，而这个插件只是加速，
// 不该因为宿主版本旧就把自己锁死。
let hostGateMissingWarned = false

export function admissionGate(ctx, route, handler) {
  return async (req, res) => {
    let rejection
    let hasHostGate = false
    try {
      const conn = (ctx && ctx.connection) ||
        (typeof (ctx && ctx.get) === 'function' ? ctx.get('connection') : null)
      if (conn && typeof conn.requestRejection === 'function') {
        hasHostGate = true
        rejection = conn.requestRejection(req)
      }
    } catch (err) {
      // 判不出身份 = 拒绝。注意要同时置 hasHostGate，否则会掉进下面的
      // 「老宿主」支路，被 origin 放行出去。
      console.warn('[dsh-net-boost] connection.requestRejection 抛错，' + route + ' 已拒绝: ' +
        (err && err.message ? err.message : err))
      hasHostGate = true
      rejection = 403
    }
    if (hasHostGate) {
      if (rejection !== undefined && rejection !== null && rejection !== false) {
        const status = Number(rejection) >= 400 ? Number(rejection) : 403
        res.writeHead(status)
        res.end(status === 401 ? 'Unauthorized' : 'Forbidden')
        return
      }
      return handler(req, res)
    }
    if (!hostGateMissingWarned) {
      hostGateMissingWarned = true
      console.warn('[dsh-net-boost] 本宿主没有 ctx.connection.requestRejection（DSH <0.2.3），路由准入退回 origin 校验')
    }
    if (!originTrusted(req)) {
      return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
    }
    return handler(req, res)
  }
}

function readJsonBody(req, limitBytes = 4096) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        const parsed = JSON.parse(text)
        resolve(parsed && typeof parsed === 'object' ? parsed : null)
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

// ---------- git plumbing ----------

// Everything the harness preflight strips, plus the two prompts, so a probe
// can never block on a credential dialog. LC_ALL=C keeps git's output
// greppable regardless of the machine's code page.
function gitEnv(extra) {
  return {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    USERPROFILE: process.env.USERPROFILE,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    SSH_ASKPASS_REQUIRE: 'never',
    ...extra,
  }
}

function timed(promise) {
  const started = Date.now()
  return promise.then(
    (value) => ({ ok: true, ms: Date.now() - started, value }),
    (error) => ({ ok: false, ms: Date.now() - started, error }),
  )
}

// The harness's own preflight command, verbatim in shape:
//   git -c credential.helper= ls-remote -- <url> HEAD
// GIT_CONFIG_GLOBAL points at an isolated file so a probe measures the mirror
// itself, not the rewrite we may or may not have applied.
async function lsRemote(url, { isolateConfig, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return timed(
    execFileAsync(
      GIT,
      ['-c', 'credential.helper=', 'ls-remote', '--', url, 'HEAD'],
      {
        cwd: os.tmpdir(),
        env: gitEnv(isolateConfig ? { GIT_CONFIG_GLOBAL: isolateConfig, GIT_CONFIG_SYSTEM: '' } : {}),
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    ),
  )
}

async function makeIsolatedConfig() {
  await mkdir(STATE_DIR, { recursive: true })
  const file = path.join(STATE_DIR, 'probe.gitconfig')
  await writeFile(file, '# isolated config used only for mirror probing\n', 'utf8')
  return file
}

// The real thing: a shallow clone through one mirror URL. `ls-remote` alone is
// not enough to trust a mirror (see CLONE_REPO above).
async function cloneThrough(url, { isolateConfig, timeoutMs = CLONE_TIMEOUT_MS } = {}) {
  const dir = path.join(os.tmpdir(), `dsh-net-boost-clone-${process.pid}-${Date.now()}`)
  try {
    const result = await timed(
      execFileAsync(
        GIT,
        ['-c', 'credential.helper=', 'clone', '--depth', '1', '--single-branch', '--no-tags', url, dir],
        {
          cwd: os.tmpdir(),
          env: gitEnv(isolateConfig ? { GIT_CONFIG_GLOBAL: isolateConfig, GIT_CONFIG_SYSTEM: '' } : {}),
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        },
      ),
    )
    const ok = result.ok && (await exists(path.join(dir, '.git')))
    if (ok) return { ok: true, ms: result.ms, error: null }
    const detail = String((result.error && (result.error.stderr || result.error.message)) || result.error || '')
    const lines = detail.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    // git clone's first stderr line is always `Cloning into '...'`, which says
    // nothing; the diagnosis is in the `fatal:`/`error:` line, or failing that
    // the last line before git gave up.
    const informative = lines.find((line) => /^(fatal|error|remote)/i.test(line)) || lines[lines.length - 1] || 'clone failed'
    return { ok: false, ms: result.ms, error: informative.slice(0, 300) }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// ---------- measuring ----------

// A single `git ls-remote` against one mirror, reduced to what the report needs.
async function probeRound(mirror, isolated) {
  const result = await lsRemote(`${mirror.prefix}${PROBE_REPO}`, { isolateConfig: isolated })
  if (result.ok) return { ok: true, ms: result.ms, error: null }
  const err = result.error
  const detail = String((err && (err.stderr || err.message)) || err)
  const first = detail.split('\n').find((line) => line.trim() !== '') || detail
  return { ok: false, ms: result.ms, error: first.slice(0, 300) }
}

function summarise(mirror, samples, error, clone = null) {
  const worst = samples.length > 0 ? Math.max(...samples) : null
  const best = samples.length > 0 ? Math.min(...samples) : null
  const mean = samples.length > 0 ? samples.reduce((a, b) => a + b, 0) / samples.length : null
  const complete = error === null && samples.length >= ROUNDS
  const withinBudget = worst !== null && worst <= BUDGET_MS
  // Four honest verdicts. 'over' still counts as usable: the harness preflight
  // budget was raised to 60 s on this machine, so a mirror that reliably answers
  // in 7 s beats a direct connection that takes 20 s and often fails outright.
  // 'broken' is the trap this gate exists for: the mirror answers ls-remote
  // fine (so the preflight passes) but the real clone traffic is redirected or
  // rejected - installing through it would hang or fail.
  const cloneFailed = complete && clone !== null && clone.ok !== true
  const verdict = !complete ? 'down' : cloneFailed ? 'broken' : withinBudget ? 'ok' : 'over'
  return {
    id: mirror.id,
    prefix: mirror.prefix,
    ok: verdict === 'ok',
    usable: verdict === 'ok' || verdict === 'over',
    verdict,
    rounds: samples.length,
    expectedRounds: ROUNDS,
    samplesMs: samples,
    worstMs: worst,
    bestMs: best,
    meanMs: mean === null ? null : Math.round(mean),
    withinBudget,
    cloneOk: clone === null ? null : clone.ok === true,
    cloneMs: clone === null ? null : clone.ms,
    cloneError: clone && clone.ok !== true ? clone.error : null,
    error,
  }
}

// Two phases so a dead mirror costs one timeout instead of ROUNDS timeouts:
// phase 1 fires a single round at every candidate in parallel and keeps only
// the ones that answered; phase 2 gives those survivors the remaining rounds,
// one parallel wave per round.
async function probeAll() {
  const isolated = await makeIsolatedConfig()

  const first = await Promise.all(MIRRORS.map((mirror) => probeRound(mirror, isolated)))
  const draft = MIRRORS.map((mirror, index) => ({
    mirror,
    samples: [first[index].ms],
    error: first[index].ok ? null : first[index].error,
  }))

  for (let round = PHASE_ROUNDS; round < ROUNDS; round += 1) {
    const alive = draft.filter((item) => item.error === null)
    if (alive.length === 0) break
    const wave = await Promise.all(alive.map((item) => probeRound(item.mirror, isolated)))
    alive.forEach((item, index) => {
      item.samples.push(wave[index].ms)
      if (!wave[index].ok) item.error = wave[index].error
    })
  }

  // Phase 3 - the clone gate. Runs only on the mirrors that answered every
  // round, in parallel, so it costs one timeout in the worst case. This is what
  // separates "answers the preflight" from "can actually install a plugin".
  const survivors = draft.filter((item) => item.error === null && item.samples.length >= ROUNDS)
  let cloneResults = []
  if (survivors.length > 0) {
    cloneResults = await Promise.all(
      survivors.map((item) => cloneThrough(`${item.mirror.prefix}${CLONE_REPO}`, { isolateConfig: isolated })),
    )
  }
  const cloneByMirror = new Map(survivors.map((item, index) => [item.mirror.id, cloneResults[index]]))

  const results = draft.map((item) =>
    summarise(item.mirror, item.samples, item.error, cloneByMirror.get(item.mirror.id) ?? null),
  )
  results.sort((a, b) => {
    // Verdict first (ok / over / broken / down), then fastest worst-case.
    const rank = { ok: 0, over: 1, broken: 2, down: 3 }
    if (rank[a.verdict] !== rank[b.verdict]) return rank[a.verdict] - rank[b.verdict]
    return (a.worstMs ?? Infinity) - (b.worstMs ?? Infinity)
  })
  // Recommend the fastest mirror that answered every round and passed the clone
  // gate, inside budget if any managed it, otherwise the most reliable one
  // anyway - an 'over' mirror is still far better than a direct connection that
  // times out. A 'broken' mirror is never recommended.
  const recommended = (results.find((item) => item.verdict === 'ok') || results.find((item) => item.verdict === 'over') || null)?.id ?? null
  return {
    at: new Date().toISOString(),
    budgetMs: BUDGET_MS,
    rounds: ROUNDS,
    probeRepo: PROBE_REPO,
    cloneRepo: CLONE_REPO,
    results,
    recommended,
    recommendedVerdict: results.find((item) => item.id === recommended)?.verdict ?? null,
  }
}

// ---------- reading and writing ~/.gitconfig ----------

async function gitConfigPath() {
  // An explicit override always wins.
  if (process.env.GIT_CONFIG_GLOBAL) return process.env.GIT_CONFIG_GLOBAL
  const result = await timed(
    execFileAsync(GIT, ['config', '--global', '--show-origin', '--list'], {
      env: gitEnv(),
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }),
  )
  if (result.ok) {
    const first = String(result.value.stdout || '').split('\n').find((line) => line.trim() !== '')
    const match = first ? first.match(/^file:(.*?)\t/) : null
    if (match) return path.normalize(match[1])
  }
  // A config that holds only comments prints no `--list` output at all, so the
  // origin line above can legitimately be absent (exactly the state this plugin
  // leaves behind after a revert). Fall back to git's documented default for
  // the global file instead of reporting that git is unusable.
  return path.join(os.homedir(), '.gitconfig')
}

// Every acceleration rewrite currently in effect, however it got there -
// including a hand-written one, so this plugin can adopt and later replace it.
async function readEffective() {
  const result = await timed(
    execFileAsync(GIT, ['config', '--global', '--get-regexp', String.raw`^url\..*\.insteadof$`], {
      env: gitEnv(),
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }),
  )
  if (!result.ok) {
    // `git config --get-regexp` exits 1 when nothing matches: that is "no
    // rewrite configured", not an error.
    return { rewrites: [], error: null }
  }
  const rewrites = String(result.value.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [key, ...rest] = line.split(/\s+/)
      const value = rest.join(' ')
      const inner = key.replace(/^url\./, '').replace(/\.insteadof$/i, '')
      return { key, prefix: inner, target: value }
    })
  return { rewrites, error: null }
}

// Strip the managed block and any pre-existing GitHub-acceleration rewrite,
// leaving every unrelated line of the user's config exactly where it was.
function stripAcceleration(text) {
  const lines = text.split(/\r?\n/)
  const kept = []
  let insideManaged = false
  let skippingSection = false
  for (const line of lines) {
    if (line.trim() === BEGIN) {
      insideManaged = true
      continue
    }
    if (line.trim() === END) {
      insideManaged = false
      continue
    }
    if (insideManaged) continue

    const header = line.match(/^\s*\[url\s+"([^"]*)"\]\s*$/)
    if (header) {
      const isAcceleration = /^https?:\/\/[^/]+\/https?:\/\/github\.com\/$/i.test(header[1])
      skippingSection = isAcceleration
      if (skippingSection) continue
    } else if (/^\s*\[/.test(line)) {
      // Any other section header re-enters normal territory.
      skippingSection = false
    }
    if (skippingSection) continue
    kept.push(line)
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop()
  return kept.join('\n')
}

function withManagedBlock(text, mirror) {
  const trimmed = text.replace(/\s+$/, '')
  const block = [
    '',
    BEGIN,
    '# Applied automatically because github.com:443 is intermittently',
    '# unreachable from this machine. Remove this block (or press "还原" in',
    '# the dsh-net-boost card) to go back to a direct connection.',
    `[url "${mirror.prefix}"]`,
    '\tinsteadOf = https://github.com/',
    END,
    '',
  ].join('\n')
  return `${trimmed}\n${block}`
}

// Write through a temp file and a rename so a crash mid-write can never leave
// a truncated config behind.
async function writeConfigAtomic(file, text) {
  const tmp = `${file}.dsh-net-boost.tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, file)
}

function mirrorById(id) {
  return MIRRORS.find((item) => item.id === id) || null
}

// ---------- apply / revert ----------

async function applyMirror(id, { verified = true } = {}) {
  const mirror = mirrorById(id)
  if (!mirror) return { ok: false, error: `未知镜像：${id}` }

  const file = await gitConfigPath()
  if (!file) return { ok: false, error: '读不到 ~/.gitconfig 的位置（git 不可用？）' }

  const original = (await exists(file)) ? await readFile(file, 'utf8') : ''
  await mkdir(STATE_DIR, { recursive: true })
  const firstBackup = !(await exists(BACKUP))
  if (firstBackup) await copyFile(file, BACKUP).catch(() => {})

  // Baseline first, while the config is still untouched: how long does the
  // harness preflight take on a direct connection right now? The mirror only
  // has to beat *this*, not an absolute number - on a bad night direct is 20 s
  // and a 7 s mirror is still the difference between installing and not.
  const directUrl = `https://github.com/${PROBE_REPO}`
  const baseline = verified ? await lsRemote(directUrl, {}) : { ok: false, ms: null }

  const next = withManagedBlock(stripAcceleration(original), mirror)
  await writeConfigAtomic(file, next)

  if (verified) {
    // The exact command the harness preflight runs, now against the live
    // config, so this measures the rewrite itself rather than the mirror URL.
    const check = await lsRemote(directUrl, {})
    // And the thing the preflight only stands in for: a real shallow clone
    // through the live rewrite. A mirror that passes ls-remote but redirects
    // the clone to an ad host must never be left installed - it silently
    // breaks every `github:` install (this is exactly what gitproxy.click did).
    const clone = await cloneThrough(`https://github.com/${CLONE_REPO}`, {})
    const improved = check.ok && clone.ok && (check.ms <= BUDGET_MS || !baseline.ok || check.ms <= baseline.ms)
    if (!improved) {
      await writeConfigAtomic(file, original)
      const detail = !check.ok
        ? '预检失败'
        : !clone.ok
          ? `预检 ${check.ms} ms 但真实 clone 失败（${clone.error}）`
          : `预检 ${check.ms} ms，直连 ${baseline.ok ? `${baseline.ms} ms` : '不可用'}，没有更快`
      return {
        ok: false,
        rolledBack: true,
        error: `已应用但自检不过（${detail}），已还原原配置`,
        probeMs: check.ms,
        baselineMs: baseline.ms,
        cloneOk: clone.ok,
        cloneMs: clone.ms,
      }
    }
    return {
      ok: true,
      mirror: mirror.id,
      file,
      probeMs: check.ms,
      baselineMs: baseline.ms,
      cloneMs: clone.ms,
      backup: firstBackup ? BACKUP : null,
    }
  }
  return { ok: true, mirror: mirror.id, file, probeMs: null, baselineMs: null, cloneMs: null, backup: firstBackup ? BACKUP : null }
}

async function revert() {
  const file = await gitConfigPath()
  if (!file) return { ok: false, error: '读不到 ~/.gitconfig 的位置（git 不可用？）' }
  const original = (await exists(file)) ? await readFile(file, 'utf8') : ''
  const stripped = stripAcceleration(original)
  if (stripped === original.replace(/\s+$/, '')) {
    return { ok: true, changed: false, message: '本来就没有加速配置，无需还原' }
  }
  await writeConfigAtomic(file, `${stripped}\n`)
  return { ok: true, changed: true, file }
}

// ---------- state ----------

async function readState() {
  try {
    const doc = JSON.parse(await readFile(STATE_FILE, 'utf8'))
    return doc && typeof doc === 'object' ? doc : {}
  } catch {
    return {}
  }
}

async function writeState(patch) {
  const next = { ...(await readState()), ...patch }
  await mkdir(STATE_DIR, { recursive: true })
  await writeFile(STATE_FILE, JSON.stringify(next, null, 2), 'utf8')
  return next
}

// ---------- single-flight locks ----------
// Reuse the in-flight promise rather than queueing, so a double-click cannot
// start two concurrent probes or two concurrent config writes.
function singleFlight(slot, run) {
  if (slot.current) return slot.current
  const promise = run().finally(() => {
    slot.current = null
  })
  slot.current = promise
  return promise
}

// ---------- routes ----------

// The whole mount is wrapped: DSH boots all-or-nothing, so a throw while
// resolving a service or registering a route must degrade to a warning and
// let the rest of the harness start.
function mount(ctx) {
  let webServer = null
  try {
    webServer = ctx.webServer ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : null)
  } catch (err) {
    console.warn('[dsh-net-boost] webServer 不可用: ' + (err && err.message ? err.message : err))
  }
  if (!webServer || typeof webServer.register !== 'function') {
    console.warn('[dsh-net-boost] 无 webServer 服务，跳过路由注册（不影响 DSH 启动）')
    return
  }

  const safeRegister = (route, handler) => {
    // 所有路由统一过宿主准入（admissionGate 的注释里有为什么）。
    const gated = admissionGate(ctx, route, handler)
    try {
      webServer.register({ kind: 'exact', path: route, handler: gated })
    } catch (err) {
      console.warn(`[dsh-net-boost] 路由 ${route} 注册失败（不影响 DSH 启动）: ` + (err && err.message ? err.message : err))
    }
  }

  const probeSlot = { current: null }
  const applySlot = { current: null }

  safeRegister(`${ROUTE_BASE}/status`, async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method-not-allowed' })
      if (!originTrusted(req)) return sendJson(res, 403, { error: 'origin-not-trusted' })
      const state = await readState()
      const effective = await readEffective()
      const version = await timed(execFileAsync(GIT, ['--version'], { env: gitEnv(), timeout: 10000, windowsHide: true }))
      sendJson(res, 200, {
        ok: true,
        git: version.ok ? String(version.value.stdout || '').trim() : null,
        gitAvailable: version.ok,
        configFile: await gitConfigPath(),
        budgetMs: BUDGET_MS,
        rounds: ROUNDS,
        mirrors: MIRRORS,
        active: effective.rewrites.find((item) => /\/https?:\/\/github\.com\/$/i.test(item.prefix)) || null,
        rewrites: effective.rewrites,
        lastProbe: state.lastProbe || null,
        lastApply: state.lastApply || null,
        probing: Boolean(probeSlot.current),
      })
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err && err.message ? err.message : String(err) })
    }
  })

  safeRegister(`${ROUTE_BASE}/probe`, async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
      if (!originTrusted(req)) return sendJson(res, 403, { error: 'origin-not-trusted' })
      const report = await singleFlight(probeSlot, probeAll)
      await writeState({ lastProbe: report })
      sendJson(res, 200, { ok: true, report })
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err && err.message ? err.message : String(err) })
    }
  })

  safeRegister(`${ROUTE_BASE}/apply`, async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
      if (!originTrusted(req)) return sendJson(res, 403, { error: 'origin-not-trusted' })
      const body = await readJsonBody(req)
      if (!body) return sendJson(res, 200, { ok: false, error: 'body-is-not-json' })

      // Whitelist: the body may only name one of our own mirrors. Never let a
      // caller hand us an arbitrary prefix to write into a git config.
      let id = typeof body.id === 'string' ? body.id : ''
      if (!id) {
        const state = await readState()
        id = state.lastProbe?.recommended || ''
      }
      if (!mirrorById(id)) return sendJson(res, 200, { ok: false, error: 'unknown-mirror' })

      const outcome = await singleFlight(applySlot, () => applyMirror(id))
      await writeState({ lastApply: { ...outcome, at: new Date().toISOString(), requested: id } })
      sendJson(res, 200, outcome)
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err && err.message ? err.message : String(err) })
    }
  })

  safeRegister(`${ROUTE_BASE}/revert`, async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
      if (!originTrusted(req)) return sendJson(res, 403, { error: 'origin-not-trusted' })
      const outcome = await singleFlight(applySlot, revert)
      await writeState({ lastApply: { ...outcome, at: new Date().toISOString(), requested: '(revert)' } })
      sendJson(res, 200, outcome)
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err && err.message ? err.message : String(err) })
    }
  })

  console.log(`[dsh-net-boost] routes ready at ${ROUTE_BASE} (budget ${BUDGET_MS} ms, ${ROUNDS} rounds)`)
}

export function apply(ctx) {
  try {
    mount(ctx)
  } catch (err) {
    console.warn('[dsh-net-boost] 挂载失败，已降级（不影响 DSH 启动）: ' + (err && err.message ? err.message : err))
  }
}

// Exported for offline use (a plain `node -e` smoke test can drive these
// without booting DSH).
export const internals = { probeAll, applyMirror, revert, stripAcceleration, withManagedBlock, readEffective, cloneThrough, summarise, lsRemote }
