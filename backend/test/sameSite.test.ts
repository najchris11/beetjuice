import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { allowed, sameSiteOnly } from '../dist/lib/sameSite.js'

test('only beetjuice\'s own page and non-browsers may make changes', () => {
  const host = 'tower:3001'
  assert.equal(allowed({ host }), true, 'curl')
  assert.equal(allowed({ host, 'sec-fetch-site': 'same-origin', origin: 'https://proxy.example' }), true, 'HTTPS proxy that rewrites Host')
  assert.equal(allowed({ host, 'sec-fetch-site': 'none' }), true)
  for (const site of ['cross-site', 'same-site']) assert.equal(allowed({ host, 'sec-fetch-site': site, origin: `http://${host}` }), false)
  assert.equal(allowed({ host, origin: `http://${host}` }), true)
  assert.equal(allowed({ host, origin: 'http://tower:8080' }), false)
  assert.equal(allowed({ host, origin: 'https://evil.example' }), false)
  assert.equal(allowed({ host, origin: 'null' }), false)
})

test('a cross-site change gets 403 and never reaches the route; reads do', async () => {
  let reached = 0
  const srv = express().use(sameSiteOnly).use((_q, r) => { reached++; r.json({}) }).listen(0, '127.0.0.1')
  await new Promise(r => srv.once('listening', r))
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`
  try {
    for (const method of ['POST', 'DELETE']) assert.equal((await fetch(url, { method, headers: { Origin: 'https://evil.example' } })).status, 403)
    assert.equal(reached, 0)
    const read = await fetch(url, { headers: { Origin: 'https://evil.example' } })
    assert.equal(read.status, 200)
    assert.equal(read.headers.get('access-control-allow-origin'), null, 'and the other site can\'t read the answer')
  } finally {
    srv.close()
  }
})
