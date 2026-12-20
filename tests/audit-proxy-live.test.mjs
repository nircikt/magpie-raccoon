import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { connect } from "node:net"
import { _internal as I, RaccoonAuthPlugin } from "../index.mjs"

test("M3 Node 实际 CONNECT 代理与 direct，不改宿主环境", async () => {
  let hits = 0
  const target = createServer((req, res) => res.end("target-ok"))
  const proxy = createServer()
  proxy.on("connect", (req, client, head) => {
    hits++
    const [host, port] = req.url.split(":")
    const upstream = connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length) upstream.write(head)
      client.pipe(upstream); upstream.pipe(client)
    })
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
  })
  await new Promise(r => target.listen(0, "127.0.0.1", r))
  await new Promise(r => proxy.listen(0, "127.0.0.1", r))
  const before = JSON.stringify(process.env)
  const url = `http://127.0.0.1:${target.address().port}/`
  try {
    await RaccoonAuthPlugin({}, { proxy: `http://127.0.0.1:${proxy.address().port}` })
    assert.equal(await (await I.hostFetch(url, { signal: AbortSignal.timeout(3000) })).text(), "target-ok")
    assert.equal(hits, 1)
    await RaccoonAuthPlugin({}, { proxy: "direct" })
    assert.equal(await (await I.hostFetch(url, { signal: AbortSignal.timeout(3000) })).text(), "target-ok")
    assert.equal(hits, 1, "direct 不能经过代理")
    assert.equal(JSON.stringify(process.env), before)
  } finally {
    I.outbound.proxy = undefined; I.outbound.impl = null
    target.closeAllConnections(); proxy.closeAllConnections()
    target.close(); proxy.close()
  }
})

test("M3 claim 子进程厂商请求走显式代理，CDP 本机 fetch 不受影响", async () => {
  let proxyHits = 0
  const target = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ code: 0, data: { daily_point_claim: { status: "claimed" } } }))
  })
  const proxy = createServer((req, res) => {
    proxyHits++
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ code: 0, data: { daily_point_claim: { status: "claimed" } } }))
  })
  proxy.on("connect", (req, client, head) => {
    proxyHits++
    const [host, port] = req.url.split(":")
    const upstream = connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length) upstream.write(head)
      client.pipe(upstream); upstream.pipe(client)
    })
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
  })
  await new Promise(r => target.listen(0, "127.0.0.1", r))
  await new Promise(r => proxy.listen(0, "127.0.0.1", r))
  const saved = { origin: process.env.RACCOON_CLAIM_ORIGIN, p: process.env.RACCOON_CLAIM_PROXY }
  process.env.RACCOON_CLAIM_ORIGIN = `http://127.0.0.1:${target.address().port}`
  process.env.RACCOON_CLAIM_PROXY = `http://127.0.0.1:${proxy.address().port}`
  try {
    const cc = await import("../scripts/claim-captcha.mjs?proxytest=1")
    const pc = await cc.precheck("test-token")
    assert.equal(pc.code, 0)
    assert.equal(proxyHits, 1, "厂商请求必须经过显式代理")
  } finally {
    if (saved.origin === undefined) delete process.env.RACCOON_CLAIM_ORIGIN; else process.env.RACCOON_CLAIM_ORIGIN = saved.origin
    if (saved.p === undefined) delete process.env.RACCOON_CLAIM_PROXY; else process.env.RACCOON_CLAIM_PROXY = saved.p
    target.closeAllConnections(); proxy.closeAllConnections()
    target.close(); proxy.close()
  }
})

test("F5 复核：Node undici 死代理的 ECONNREFUSED 在 cause 链里也能识别并直连回退", async () => {
  let targetHits = 0
  const target = createServer((req, res) => { targetHits++; res.end("direct-after-proxy") })
  const probe = createServer()
  await new Promise((r) => probe.listen(0, "127.0.0.1", r))
  const deadPort = probe.address().port
  await new Promise((r) => probe.close(r))
  await new Promise((r) => target.listen(0, "127.0.0.1", r))
  const url = `http://127.0.0.1:${target.address().port}/after-proxy`
  try {
    await RaccoonAuthPlugin({}, { proxy: `http://127.0.0.1:${deadPort}` })
    const res = await I.hostFetch(url, { signal: AbortSignal.timeout(5000) })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), "direct-after-proxy")
    assert.equal(targetHits, 1, "死代理失败后应直连目标一次")
  } finally {
    I.outbound.proxy = undefined
    I.outbound.impl = null
    target.closeAllConnections()
    target.close()
  }
})

test("F5 复核：Node 默认代理选项跟随 HTTP_PROXY，并遵守 NO_PROXY", async () => {
  let proxyHits = 0
  let directHits = 0
  const target = createServer((req, res) => { directHits++; res.end("target-ok") })
  const proxy = createServer()
  proxy.on("connect", (req, client, head) => {
    proxyHits++
    const [host, port] = req.url.split(":")
    const upstream = connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length) upstream.write(head)
      client.pipe(upstream); upstream.pipe(client)
    })
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
  })
  await new Promise((r) => target.listen(0, "127.0.0.1", r))
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r))
  const url = `http://127.0.0.1:${target.address().port}/env-proxy`
  const saved = {
    http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY,
    no: process.env.NO_PROXY, noLow: process.env.no_proxy,
  }
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.address().port}`
  process.env.HTTPS_PROXY = process.env.HTTP_PROXY
  process.env.NO_PROXY = ""
  process.env.no_proxy = ""
  try {
    await RaccoonAuthPlugin({}, {})
    assert.equal(await (await I.hostFetch(url, { signal: AbortSignal.timeout(5000) })).text(), "target-ok")
    assert.equal(proxyHits, 1, "Node 默认代理选项应走 HTTP_PROXY")
    assert.equal(directHits, 1, "经代理到达目标一次")
    process.env.NO_PROXY = "127.0.0.1"
    assert.equal(await (await I.hostFetch(url, { signal: AbortSignal.timeout(5000) })).text(), "target-ok")
    assert.equal(proxyHits, 1, "NO_PROXY 命中时必须直连")
    assert.equal(directHits, 2)
  } finally {
    for (const [k, v] of Object.entries({
      HTTP_PROXY: saved.http, HTTPS_PROXY: saved.https, NO_PROXY: saved.no, no_proxy: saved.noLow,
    })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
    I.outbound.proxy = undefined
    I.outbound.impl = null
    target.closeAllConnections(); proxy.closeAllConnections()
    target.close(); proxy.close()
  }
})
