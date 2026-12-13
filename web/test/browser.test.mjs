// Exercise the production bundle behind a repository subpath, like Pages.
// CHROME_BIN may point to an existing local Chrome installation.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { checkPlayer } from './player-browser.mjs'
import { chromium } from 'playwright-core'
import createEngine from '../public/engine/roulette.mjs'

async function serveBuild() {
  const dist = fileURLToPath(new URL('../dist/', import.meta.url))
  const prefix = '/mini-etg-roulette/'
  const server = createServer(async (req,res) => {
    const path = new URL(req.url,'http://localhost').pathname
    const file = resolve(dist, path.slice(prefix.length) || 'index.html')
    if (!path.startsWith(prefix) || !file.startsWith(resolve(dist)+sep)) {
      res.writeHead(404).end(); return
    }
    const type = { html:'text/html', js:'application/javascript', mjs:'application/javascript',
      css:'text/css', wasm:'application/wasm' }[file.split('.').at(-1)]
    try { const bytes = await readFile(file); res.writeHead(200,{'Content-Type':type || 'application/octet-stream'}).end(bytes) }
    catch { res.writeHead(404).end() }
  })
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  return { server, url:'http://127.0.0.1:'+server.address().port+prefix }
}

test('Pages assets, shared seat meters, fault refunds and writer handoff in Chrome', async () => {
  const { server, url } = await serveBuild()
  let browser
  try {
    browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined, headless:true})
    const context = await browser.newContext({viewport:{width:1366,height:768}})
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const asset = await context.request.get(url+'engine/roulette.wasm')
    assert.equal(asset.headers()['content-type'],'application/wasm')
    assert.deepEqual([...((await asset.body()).subarray(0,4))],[0,97,115,109])
    await page.clock.install({time:new Date('2026-01-01T12:00:00Z')})
    await page.clock.pauseAt(new Date('2026-01-01T12:01:00Z'))
    await page.goto(url+'#/play')
    await page.getByText('Table live',{exact:true}).waitFor()
    const move = async (ms) => { await page.clock.fastForward(ms+160) }
    await move(600)
    await page.getByText('Bets open',{exact:true}).waitFor()
    await checkPlayer(page)
    const spot = page.locator('.etg-spot.number').first()
    await spot.click()
    assert.equal(await page.locator('[data-node="credits"]').innerText(),'999')
    await page.getByRole('link',{name:'Operator',exact:true}).click()
    const seat = page.locator('[data-op="seats"] tr').first()
    assert.equal(await seat.locator('td').nth(1).innerText(),'999')
    for (const [width,height] of [[1920,1080],[1366,768],[1280,720]]) {
      await page.setViewportSize({width,height})
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      for (const label of ['Seat meters','Fault injection','Return to player','Result frequency','Event journal'])
        assert.ok(await page.getByRole('heading',{name:label}).isVisible())
    }
    const mirror = await context.newPage()
    await mirror.goto(url+'#/operator')
    await mirror.getByText('Read-only mirror',{exact:true}).waitFor()
    assert.equal(await mirror.getByRole('button',{name:'Bad sensor reading'}).isDisabled(),true)
    for (const [button,timeout] of [['Bad sensor reading',1100],['Ball not detected',4100]]) {
      await page.getByRole('button',{name:button}).click()
      for (const duration of [20100,1300,1700,timeout]) await move(duration)
      await page.getByText('Fault',{exact:true}).waitFor()
      assert.equal(await seat.locator('td').nth(1).innerText(),'1,000')
      assert.match(await page.locator('[data-op="log"]').innerText(),/BetRefunded/)
      assert.equal(await page.locator('[data-op="count"]').innerText(),'0 settled rounds')
      await move(6600); await move(600)
    }
    await page.getByRole('link',{name:'Player terminal',exact:true}).click()
    await page.getByRole('button', {name:'10 credit chip', exact:true}).click()
    await page.getByRole('button', {name:'Red', exact:true}).click()
    assert.equal(await page.locator('[data-node="credits"]').innerText(), '990')
    assert.equal(await page.locator('[data-node="stake"]').innerText(), '10')
    // Watch a normal recorded result, leave the animation by switching routes,
    // and confirm the core still settles it exactly once.
    for (const [duration,phase] of [[20100,'No more bets'],[1300,'Bets closed'],[1700,'Spinning'],[1100,'Result']]) {
      await move(duration)
      assert.equal(await page.locator('[data-node="phase"]').innerText(),phase)
    }
    assert.ok(await page.locator('.etg-lucky-pick').count() > 0)
    const resultColour = await page.locator('[data-node="clock"]').getAttribute('class')
    assert.match(resultColour, /\bn-(red|black|green)\b/)
    const expectedBalance = resultColour.includes('n-red') ? '1,010' : '990'
    await page.getByRole('link',{name:'Operator',exact:true}).click()
    await move(5100)
    assert.equal(await page.locator('[data-op="state"]').innerText(),'Payout')
    assert.equal(await page.locator('[data-op="count"]').innerText(),'1 settled round')
    const paidBalance = await seat.locator('td').nth(1).innerText()
    assert.equal(paidBalance, expectedBalance)
    assert.equal(await page.locator('[data-op="escrow"]').innerText(), '0')
    await move(3600); await move(600)
    await page.getByRole('link',{name:'Player terminal',exact:true}).click()
    await page.getByRole('button',{name:'Repeat last'}).click()
    assert.equal(await page.locator('[data-node="stake"]').innerText(),'10')
    // Closing the writer simulates a crash during open betting. The waiting mirror
    // must acquire the lock before recovery and publish a single refund.
    await page.close()
    // Playwright's installed clock is shared by this context. Allow the mirror's
    // one-second availability poll to run after the old writer releases its lock.
    await mirror.clock.fastForward(1100)
    await mirror.getByText('Table live',{exact:true}).waitFor()
    await mirror.locator('#notice').filter({hasText:'outstanding stakes refunded'}).waitFor()
    assert.equal(await mirror.locator('[data-op="seats"] tr').first().locator('td').nth(1).innerText(),paidBalance)
    assert.equal(await mirror.locator('[data-op="escrow"]').innerText(),'0')
    await mirror.reload()
    await mirror.getByText('Table live',{exact:true}).waitFor()
    assert.equal(await mirror.locator('[data-op="seats"] tr').first().locator('td').nth(1).innerText(),paidBalance)
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    await new Promise(resolve=>server.close(resolve))
  }
})


test('Use this tab transfers only the requested writer and refunds an open wager once', async () => {
  const { server, url } = await serveBuild()
  let browser
  try {
    browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined, headless:true})
    const context = await browser.newContext({viewport:{width:1366,height:768}})
    const original = await context.newPage()
    const errors = []
    context.on('page', page => page.on('pageerror', e => errors.push(e.message)))
    original.on('pageerror', e => errors.push(e.message))
    await original.goto(url+'#/play')
    await original.getByText('Table live',{exact:true}).waitFor()
    await original.getByText('Bets open',{exact:true}).waitFor()
    await original.getByRole('button',{name:'10 credit chip',exact:true}).click()
    await original.getByRole('button',{name:'Red',exact:true}).click()
    assert.equal(await original.locator('[data-node="credits"]').innerText(),'990')

    // The older observer must not win merely because it arrived first.
    const observer = await context.newPage()
    await observer.goto(url+'#/operator')
    await observer.getByText('Read-only mirror',{exact:true}).waitFor()
    const requested = await context.newPage()
    await requested.goto(url+'#/operator')
    await requested.getByText('Read-only mirror',{exact:true}).waitFor()
    await requested.getByRole('button',{name:'Use this tab',exact:true}).click()
    await requested.getByText('Table live',{exact:true}).waitFor()
    await original.getByText('Read-only mirror',{exact:true}).waitFor()
    await observer.getByText('Read-only mirror',{exact:true}).waitFor()
    assert.equal(await requested.locator('[data-op="seats"] tr').first().locator('td').nth(1).innerText(),'1,000')
    assert.equal(await requested.locator('[data-op="escrow"]').innerText(),'0')
    assert.equal(await requested.getByRole('button',{name:'Bad sensor reading'}).isEnabled(),true)
    assert.equal(await observer.getByRole('button',{name:'Bad sensor reading'}).isDisabled(),true)
    assert.equal(await original.getByRole('button',{name:'Red',exact:true}).isDisabled(),true)

    await requested.getByRole('link',{name:'Player terminal',exact:true}).click()
    await requested.getByText('Bets open',{exact:true}).waitFor()
    await requested.getByRole('button',{name:'10 credit chip',exact:true}).click()
    await requested.getByRole('button',{name:'Red',exact:true}).click()
    assert.equal(await requested.locator('[data-node="credits"]').innerText(),'990')
    await requested.getByRole('button',{name:'Undo',exact:true}).click()
    assert.equal(await requested.locator('[data-node="credits"]').innerText(),'1,000')
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    await new Promise(resolve=>server.close(resolve))
  }
})

const journalKey = 'mini-etg-roulette.journal.v1'
const backupKey = 'mini-etg-roulette.journal.backup.v1'
async function exhaustedJournal() {
  const saved = new Map()
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem:key=>saved.get(key) ?? null,
    setItem:(key,value)=>saved.set(key,value)
  }})
  const engine = await createEngine({wasmBinary:await readFile(new URL('../public/engine/roulette.wasm',import.meta.url))})
  const session = new engine.BrowserSession(42)
  try {
    assert.equal(session.start(0),'')
    let error = ''
    let now = 0
    for (let steps = 0; steps < 5000 && !error; ++steps) {
      now += Math.max(session.remainingMs(now),1000)
      error = session.tick(now)
    }
    assert.match(error,/journal is full/i)
    return saved.get(journalKey)
  } finally { session.delete() }
}

test('a full saved journal can be archived and restarted without losing it on cancellation', async () => {
  const full = await exhaustedJournal()
  const { server, url } = await serveBuild()
  let browser
  try {
    browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined, headless:true})
    const context = await browser.newContext({viewport:{width:1366,height:768}})
    const page = await context.newPage()
    const errors = []
    page.on('pageerror',e=>errors.push(e.message))
    await page.addInitScript(({key,value})=>{
      if (!sessionStorage.getItem('loaded-full-journal')) {
        localStorage.setItem(key,value)
        sessionStorage.setItem('loaded-full-journal','yes')
      }
    },{key:journalKey,value:full})
    await page.clock.install({time:new Date('2026-01-01T12:00:00Z')})
    await page.clock.pauseAt(new Date('2026-01-01T12:01:00Z'))
    await page.goto(url+'#/play')
    await page.getByText('Table live',{exact:true}).waitFor()
    // Recovery consumes the reserved refund events; the next open still has no
    // space. Reload alone cannot solve the bounded-journal failure.
    for (let i=0;i<10;++i) await page.clock.fastForward(1100)
    await page.getByText('Table paused',{exact:true}).waitFor()
    assert.match(await page.locator('#notice').innerText(),/journal is full/i)
    const before = await page.evaluate(key=>localStorage.getItem(key),journalKey)
    page.once('dialog',dialog=>dialog.dismiss())
    await page.getByRole('button',{name:'Start new demo',exact:true}).click()
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),journalKey),before)
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),backupKey),null)
    await page.getByText('Table paused',{exact:true}).waitFor()

    // Quota failure while archiving must leave the active journal untouched.
    await page.evaluate(key=>{
      const original = Storage.prototype.setItem
      Storage.prototype.setItem = function(name,value) {
        if (name === key) throw new DOMException('Full','QuotaExceededError')
        return original.call(this,name,value)
      }
      window.restoreStorageWrites = ()=>{ Storage.prototype.setItem = original }
    },backupKey)
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'Start new demo',exact:true}).click()
    await page.locator('#notice').filter({hasText:'Could not save the journal backup'}).waitFor()
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),journalKey),before)
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),backupKey),null)
    await page.getByText('Table paused',{exact:true}).waitFor()
    await page.evaluate(()=>window.restoreStorageWrites())

    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'Start new demo',exact:true}).click()
    await page.getByText('Table live',{exact:true}).waitFor()
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),backupKey),before)
    assert.equal(await page.locator('[data-node="credits"]').innerText(),'1,000')
    await page.clock.fastForward(1000)
    await page.getByText('Bets open',{exact:true}).waitFor()
    await page.getByRole('button',{name:'Red',exact:true}).click()
    assert.equal(await page.locator('[data-node="credits"]').innerText(),'999')
    assert.equal(await page.locator('[data-node="stake"]').innerText(),'1')
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    await new Promise(resolve=>server.close(resolve))
  }
})

test('failed demo initialization can be retried and resets the wheel in writer and mirror', async () => {
  const { server, url } = await serveBuild()
  let browser
  try {
    browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined, headless:true})
    const context = await browser.newContext({viewport:{width:1366,height:768}})
    const page = await context.newPage()
    const errors = []
    page.on('pageerror',e=>errors.push(e.message))
    await page.clock.install({time:new Date('2026-01-01T12:00:00Z')})
    await page.clock.pauseAt(new Date('2026-01-01T12:01:00Z'))
    await page.goto(url+'#/play')
    await page.getByText('Table live',{exact:true}).waitFor()
    const toResult = async () => {
      for (const ms of [700,20200,1400,1800,1200]) await page.clock.fastForward(ms)
      await page.getByText('Result',{exact:true}).waitFor()
    }
    await toResult()
    const mirror = await context.newPage()
    mirror.on('pageerror',e=>errors.push(e.message))
    await mirror.goto(url+'#/play')
    await mirror.getByText('Read-only mirror',{exact:true}).waitFor()
    await mirror.getByText('Result',{exact:true}).waitFor()
    const oldWheel = await page.locator('canvas[role="img"]').elementHandle()
    const oldMirrorWheel = await mirror.locator('canvas[role="img"]').elementHandle()
    const before = await page.evaluate(key=>localStorage.getItem(key),journalKey)

    // Let backup succeed but reject just the fresh engine's first durable write.
    // Restoring the previous journal must still work, followed by another reset.
    await page.evaluate(key=>{
      const original = Storage.prototype.setItem
      let failed = false
      Storage.prototype.setItem = function(name,value) {
        if (name === key && !failed) { failed = true; throw new DOMException('Full','QuotaExceededError') }
        return original.call(this,name,value)
      }
    },journalKey)
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'Start new demo',exact:true}).click()
    await page.locator('#notice').filter({hasText:'saved journal was restored'}).waitFor()
    assert.equal(await page.evaluate(key=>localStorage.getItem(key),journalKey),before)
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'Start new demo',exact:true}).click()
    await page.getByText('Table live',{exact:true}).waitFor()
    await mirror.getByText('Between rounds',{exact:true}).waitFor()
    assert.equal(await oldWheel.evaluate(node=>node.isConnected),false)
    assert.equal(await oldMirrorWheel.evaluate(node=>node.isConnected),false)
    for (const current of [page,mirror]) {
      assert.equal(await current.locator('[data-node="credits"]').innerText(),'1,000')
      assert.equal(await current.locator('canvas[role="img"]').getAttribute('aria-label'),'European roulette wheel with 37 numbered pockets')
    }
    await toResult()
    await mirror.getByText('Result',{exact:true}).waitFor()
    const number = await page.locator('[data-node="clock"]').innerText()
    for (const current of [page,mirror]) {
      assert.equal(await current.locator('[data-node="round"]').innerText(),'Round 001')
      assert.equal(await current.locator('canvas[role="img"]').getAttribute('aria-label'),'European wheel, recorded result '+number)
    }
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    await new Promise(resolve=>server.close(resolve))
  }
})
