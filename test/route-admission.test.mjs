// 路由准入（admissionGate）—— 0.1.1 加。
//
// 这个插件的两条写路由（/apply 改全局 gitconfig、/revert 回滚）有真实副作用：
// 一次跨站请求就能把 git 流量指向别人控制的镜像。所以除了原有的 originTrusted
// （它已经拒 `null` 源、拒重复 Origin/Host），这里再套一层宿主的连接准入。
//
// 判据来自宿主源码 node_modules/@deepseek-ai/dsh-client-connection/lib/index.js:737
// —— requestRejection(request) 拒绝时返回 HTTP 状态码，放行时返回 undefined。
//
// 不需要起真服务器：假 ctx + 假 res，断言的是「谁被调用、回了什么」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { admissionGate } = await import('../lib/index.js')
const SELF = fileURLToPath(import.meta.url)
const SRC = readFileSync(join(dirname(SELF), '..', 'lib', 'index.js'), 'utf8')

function fakeRes() {
  const log = []
  return {
    log,
    writeHead(status, headers) {
      log.push({ at: 'writeHead', status, headers })
      return this
    },
    end(body) {
      log.push({ at: 'end', body })
      return this
    },
  }
}

const ctxWith = (requestRejection) => ({ connection: { requestRejection } })

test('宿主放行 → handler 被调用，且 res 没被门提前写过', async () => {
  let called = 0
  const res = fakeRes()
  const gated = admissionGate(ctxWith(() => undefined), '/apply', async () => {
    called += 1
  })
  await gated({ headers: { origin: 'http://127.0.0.1:51229', host: '127.0.0.1:51229' } }, res)
  assert.equal(called, 1, '宿主放行了，handler 却没跑')
  assert.deepEqual(res.log, [], '门多嘴写了字节')
})

test('宿主拒绝 401 → 原样回 401 Unauthorized，handler 不被调用', async () => {
  let called = 0
  const res = fakeRes()
  const gated = admissionGate(ctxWith(() => 401), '/apply', async () => {
    called += 1
  })
  await gated({ headers: {} }, res)
  assert.equal(called, 0)
  assert.equal(res.log[0].status, 401, JSON.stringify(res.log))
  assert.equal(res.log[1].body, 'Unauthorized')
})

test('宿主拒绝 403 → Forbidden', async () => {
  const res = fakeRes()
  await admissionGate(ctxWith(() => 403), '/revert', async () => {})({ headers: {} }, res)
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
  assert.equal(res.log[1].body, 'Forbidden')
})

test('宿主给看不懂的拒绝值 → 一律按 ≥400 拒，不放行', async () => {
  for (const weird of ['nope', 7, {}, true]) {
    const res = fakeRes()
    let called = 0
    await admissionGate(ctxWith(() => weird), '/apply', async () => {
      called += 1
    })({ headers: {} }, res)
    assert.equal(called, 0, `怪值 ${String(weird)} 被当放行了`)
    assert.ok(res.log[0].status >= 400, `怪值 ${String(weird)} 没回错误码`)
  }
})

test('requestRejection 抛错 → 按拒绝处理（不是掉进降级支路）', async () => {
  const res = fakeRes()
  let called = 0
  await admissionGate(
    ctxWith(() => {
      throw new Error('宿主内部炸了')
    }),
    '/apply',
    async () => {
      called += 1
    },
  )({ headers: { origin: 'http://127.0.0.1:51229', host: '127.0.0.1:51229' } }, res)
  assert.equal(called, 0, '宿主判不出身份却把请求放到 handler 了')
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
})

test('读 ctx.connection 就抛错 → 同样拒绝', async () => {
  const res = fakeRes()
  const ctx = {
    get connection() {
      throw new Error('服务不可用')
    },
  }
  await admissionGate(ctx, '/apply', async () => {})({ headers: {} }, res)
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
})

test('老宿主（无 ctx.connection）→ 坏 origin 仍然 403', async () => {
  const res = fakeRes()
  let called = 0
  await admissionGate({}, '/apply', async () => {
    called += 1
  })({ headers: { origin: 'http://evil.example', host: '127.0.0.1:51229' } }, res)
  assert.equal(called, 0)
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
})

test('老宿主 → `null` 源与重复 Origin 一律拒（沿用 originTrusted 的严口径）', async () => {
  for (const headers of [
    { origin: 'null', host: '127.0.0.1:51229' },
    { origin: 'http://127.0.0.1:51229,http://evil.example', host: '127.0.0.1:51229' },
    { origin: '', host: '127.0.0.1:51229' },
    { origin: 'http://127.0.0.1:51229', host: '127.0.0.1:51229', rawHeaders: ['Host', 'a', 'Host', 'b'] },
  ]) {
    const res = fakeRes()
    let called = 0
    await admissionGate({}, '/apply', async () => {
      called += 1
    })({ headers, rawHeaders: headers.rawHeaders }, res)
    assert.equal(called, 0, `这个 Origin 没被拒：${JSON.stringify(headers.origin)}`)
    assert.equal(res.log[0].status, 403)
  }
})

test('老宿主 → 同源请求照常放行，不把面板锁死', async () => {
  const res = fakeRes()
  let called = 0
  await admissionGate({}, '/status', async () => {
    called += 1
  })({ headers: { origin: 'http://127.0.0.1:51229', host: '127.0.0.1:51229' } }, res)
  assert.equal(called, 1)
  assert.deepEqual(res.log, [])
})

test('每条路由都从 safeRegister 走，没有旁路注册', () => {
  const direct = SRC.match(/webServer\.register\(/g) || []
  assert.equal(direct.length, 1, `webServer.register 出现 ${direct.length} 处，应当只在 safeRegister 内`)
  assert.equal((SRC.match(/const gated = admissionGate\(ctx, route, handler\)/g) || []).length, 1)
})

test('注入表没把 connection 变成硬依赖', () => {
  const injectLine = SRC.match(/export const inject = \[[^\]]*\]/)
  assert.ok(injectLine, '找不到 inject 声明')
  assert.ok(!injectLine[0].includes("'connection'"), 'connection 进了 inject —— 老宿主会直接装不上')
  assert.ok(/ctx\.get\('connection'\)/.test(SRC), 'ctx.connection 应当有 ctx.get 软取兜底')
})
