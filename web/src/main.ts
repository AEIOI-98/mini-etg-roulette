import './global.css'
import { Player } from './player'
import { Operator } from './operator'
import { parseView, type BrowserSession, type Catalog, type SessionView } from './bridge-types'

const screen = document.querySelector<HTMLElement>('#screen')!
const status = document.querySelector<HTMLElement>('.connection')!
const notice = document.querySelector<HTMLElement>('#notice')!
const help = document.querySelector<HTMLElement>('#session-help')!
const takeControl = document.querySelector<HTMLButtonElement>('#take-control')!
const saveJournal = document.querySelector<HTMLButtonElement>('#save-journal')!
const newDemo = document.querySelector<HTMLButtonElement>('#new-demo')!
const journalKey = 'mini-etg-roulette.journal.v1'
const backupKey = 'mini-etg-roulette.journal.backup.v1'
const tabId = crypto.randomUUID()
const now = () => Math.floor(performance.now()) >>> 0
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mini-etg-roulette.views.v1') : undefined
let session: BrowserSession | undefined
let catalog: Catalog | undefined
let view: SessionView | undefined
let player: Player | undefined
let operator: Operator | undefined
let route = ''
let owner = false
let ready = false
let stopped = false
let remaining = 0
let sampled = 0
let recoveryShown = ''
let halted = ''
let unlock: (()=>void) | undefined
let connecting = false
let starting = false
let generation = 0
let eligibleAt = 0
let requestedControl = false
let resetting = false
let pendingControl = ''
let tableEpoch = ''

function clearPresentation() {
  player?.destroy()
  player = undefined
  operator = undefined
  route = ''
  view = undefined
  screen.replaceChildren()
}

function message(value:string) {
  notice.textContent = value
  notice.hidden = !value
}
function connection(label:string, live = false) {
  status.textContent = label
  status.classList.toggle('live',live)
}
function run(action:(s:BrowserSession)=>string) {
  if (!ready || !session || !owner || halted) return 'This table is read-only.'
  const result = action(session)
  refresh(true)
  return result
}
function draw() {
  takeControl.hidden = owner || !navigator.locks || !channel
  takeControl.disabled = requestedControl
  saveJournal.hidden = !owner
  newDemo.hidden = !owner
  saveJournal.disabled = newDemo.disabled = starting || resetting
  help.hidden = owner && !halted
  help.textContent = owner
    ? halted ? 'Table paused. Save the journal or start a new demo with fresh credits.' : 'Demo credits · saved in this browser'
    : requestedControl
      ? 'Waiting for control. If the other tab is frozen or running an older version, close it to continue here.'
      : 'Another tab controls betting. Use this tab to continue here, or close the other tab.'
  const next = location.hash === '#/operator' ? 'operator' : 'play'
  document.querySelectorAll<HTMLAnchorElement>('.mast nav a').forEach(a => {
    if (a.hash === '#/'+next) a.setAttribute('aria-current','page')
    else a.removeAttribute('aria-current')
  })
  document.title = (next === 'play' ? 'Player terminal' : 'Operator dashboard') + ' · Orbit Table'
  if (!catalog || !view) return
  if (route !== next) {
    player?.destroy()
    player = undefined
    operator = undefined
    screen.replaceChildren()
    if (next === 'play') player = new Player(screen,catalog,{
      place:(id,stake)=>run(s=>s.place(id,stake,now())), undo:()=>run(s=>s.undo(now())),
      clear:()=>run(s=>s.clear(now())), repeat:()=>run(s=>s.repeat(now()))
    })
    else operator = new Operator(screen,type=>run(s=>s.armFault(type,now())))
    route = next
  }
  const writable = owner && ready && !halted
  const ms = Math.max(0,remaining - (performance.now()-sampled))
  player?.update(view,ms,writable)
  operator?.update(view,writable)
  if (owner && view.recovery && view.recovery !== recoveryShown && !halted) {
    recoveryShown = view.recovery
    message(view.recovery)
  }
}
function sendView(includeCatalog = false) {
  if (!owner) return
  if (!ready && halted) {
    channel?.postMessage({type:'paused', reason:halted})
    return
  }
  if (ready && view) channel?.postMessage({
    type:'view', view, catalog:includeCatalog ? catalog : undefined,
    remaining, time:Date.now(), halted, epoch:tableEpoch
  })
}
function refresh(force = false) {
  if (!session || !ready) return
  const changed = force || !view || session.revision() !== view.revision
  if (changed) view = parseView(session.view())
  remaining = session.remainingMs(now())
  sampled = performance.now()
  draw()
  if (changed) sendView()
}
function pause(reason:string) {
  halted = reason
  connection('Table paused')
  message(reason)
  if (!view) screen.textContent = 'Table unavailable.'
  draw()
  sendView()
}
async function lead(token = ++generation) {
  clearPresentation()
  tableEpoch = crypto.randomUUID()
  starting = true
  ready = false
  halted = ''
  connection('Starting engine')
  draw()
  try {
    const moduleUrl = new URL(import.meta.env.BASE_URL + 'engine/roulette.mjs',document.baseURI).href
    const { default: createEngine } = await import(/* @vite-ignore */ moduleUrl)
    if (stopped || token !== generation) return
    const module = await createEngine()
    if (stopped || token !== generation) return
    const seed = crypto.getRandomValues(new Uint32Array(1))[0]
    session = new module.BrowserSession(seed) as BrowserSession
    const error = session.start(now())
    if (error) { pause(error); return }
    catalog = JSON.parse(session.catalog()) as Catalog
    ready = true
    halted = ''
    connection('Table live',true)
    message('')
    refresh(true)
    sendView(true)
  } catch (e) {
    if (!stopped && token === generation) pause(e instanceof Error ? e.message : 'The browser engine could not start.')
  } finally {
    if (token === generation) { starting = false; draw() }
  }
}

function release() {
  // Destroy the writer before releasing its lock. An async module load from this
  // ownership generation must never construct a writer after a handoff.
  ++generation
  ready = false
  starting = false
  owner = false
  session?.delete()
  session = undefined
  unlock?.()
  unlock = undefined
  if (stopped) return
  connection('Read-only mirror')
  message('')
  draw()
}

function handoff(target:string) {
  eligibleAt = Date.now() + 5000
  channel?.postMessage({type:'control-released',target})
  release()
}

channel?.addEventListener('message',({data})=>{
  if (stopped || !data) return
  if ((data.type === 'take-control' || data.type === 'control-released') && typeof data.target === 'string') {
    // Let the requested tab acquire next, including when several mirrors are
    // open. Never steal a Web Lock from a frozen writer.
    requestedControl = data.target === tabId
    eligibleAt = requestedControl ? 0 : Date.now() + 5000
    if (data.type === 'take-control' && owner) {
      if (resetting) pendingControl = data.target
      else handoff(data.target)
    }
    draw()
    if (requestedControl) void connect()
    return
  }
  if (data.type === 'subscribe' && owner) { sendView(true); return }
  if (owner) return
  if (data.type === 'paused') {
    halted = String(data.reason)
    connection('Read-only mirror')
    message(halted)
    draw()
    return
  }
  if (data.type !== 'view') return
  const epoch = typeof data.epoch === 'string' ? data.epoch : 'legacy'
  if (tableEpoch !== epoch) {
    clearPresentation()
    tableEpoch = epoch
  }
  if (data.catalog) catalog = data.catalog
  if (!catalog) { channel.postMessage({type:'subscribe'}); return }
  view = data.view
  remaining = Math.max(0,data.remaining - Math.max(0,Date.now()-data.time))
  sampled = performance.now()
  halted = data.halted
  connection('Read-only mirror')
  message(halted || '')
  draw()
})
async function connect() {
  if (owner || connecting || stopped || Date.now() < eligibleAt) return
  if (!navigator.locks) {
    pause('Web Locks are unavailable. Open this table over HTTPS or localhost in a browser with Web Locks.')
    return
  }
  connecting = true
  try {
    // Mirrors poll without queueing, so an older passive mirror cannot jump
    // ahead of a tab that explicitly requests control.
    await navigator.locks.request('mini-etg-roulette.writer.v1',{ifAvailable:true},async lock=>{
      if (stopped || !lock || Date.now() < eligibleAt) return
      owner = true
      requestedControl = false
      const held = new Promise<void>(resolve=>{unlock = resolve})
      void lead()
      await held
    })
    if (!owner && !stopped) {
      connection('Read-only mirror')
      channel?.postMessage({type:'subscribe'})
      draw()
    }
  } catch (e) { pause(String(e)) }
  finally { connecting = false }
}

takeControl.addEventListener('click',()=>{
  if (owner || !channel) return
  requestedControl = true
  eligibleAt = 0
  channel.postMessage({type:'take-control',target:tabId})
  draw()
  void connect()
})
saveJournal.addEventListener('click',()=>{
  if (!owner) return
  try {
    const journal = localStorage.getItem(journalKey)
    if (journal === null) { message('There is no saved journal to export.'); return }
    const url = URL.createObjectURL(new Blob([journal],{type:'text/plain'}))
    const link = document.createElement('a')
    link.href = url
    link.download = 'orbit-table-journal.txt'
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),1000)
  } catch { message('The browser could not read the journal. Check its storage permissions.') }
})
newDemo.addEventListener('click',async()=>{
  if (!owner || starting || resetting) return
  if (!window.confirm('Start a new demo with 1,000 credits per seat? This resets all bets, balances and charts. The current journal will replace the previous local backup. Use Save journal first if you want to keep a separate copy.')) return
  resetting = true
  draw()
  let original: string | null = null
  let removed = false
  try {
    original = localStorage.getItem(journalKey)
    // If the backup cannot be saved (quota/permissions), do not touch the live
    // journal. The lock remains held throughout backup and initialization.
    if (original !== null) localStorage.setItem(backupKey,original)
    localStorage.removeItem(journalKey)
    removed = true
    session?.delete()
    session = undefined
    view = undefined
    recoveryShown = ''
    await lead()
    if (halted) throw new Error(halted)
  } catch (e) {
    if (removed) {
      session?.delete()
      session = undefined
      ready = false
      try {
        if (original !== null) localStorage.setItem(journalKey,original)
        else localStorage.removeItem(journalKey)
      } catch {
        pause('Restart failed. The previous journal is preserved in the local backup; browser storage is unavailable.')
        resetting = false
        draw()
        return
      }
      pause('Restart failed; the saved journal was restored. Reload to recover it. ' + String(e))
    } else message('Could not save the journal backup. The current table is unchanged. Export the journal and check browser storage space.')
  } finally {
    resetting = false
    if (pendingControl && owner) {
      const target = pendingControl
      pendingControl = ''
      handoff(target)
    }
    draw()
  }
})

const timer = window.setInterval(()=>{
  if (owner && ready && session && !halted && !resetting) {
    try {
      const error = session.tick(now())
      if (error) pause(error)
      else refresh()
    } catch (e) { pause(e instanceof Error ? e.message : 'The table stopped unexpectedly.') }
  } else if (!owner && view) draw()
},150)
const reconnectTimer = window.setInterval(()=>{ void connect() },1000)
window.addEventListener('hashchange',draw)
window.addEventListener('pagehide',()=>{
  stopped = true
  clearInterval(timer)
  clearInterval(reconnectTimer)
  player?.destroy()
  channel?.close()
  release()
})
window.addEventListener('pageshow',event=>{ if (event.persisted) location.reload() })
draw()
void connect()
