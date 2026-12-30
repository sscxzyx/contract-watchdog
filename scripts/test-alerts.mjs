// Runs the real /api/cron/alerts handler against fake Supabase and Resend
// servers on localhost. Sends no real email and needs no secrets. Run:
//
//   node scripts/test-alerts.mjs        (Node 24+)
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve as resolvePath } from 'node:path'

const root = resolvePath(import.meta.dirname, '..')
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'next/server') return next('next/server.js', ctx)
    if (spec.startsWith('@/')) {
      const file = resolvePath(root, `${spec.slice(2)}.ts`)
      if (existsSync(file)) return next(pathToFileURL(file).href, ctx)
    }
    return next(spec, ctx)
  },
})

// ── Fake Supabase + Resend ──────────────────────────────────────────────────
const UID = '00000000-0000-4000-8000-000000000001'
let db, emails, resendFails, brokenTable
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = raw ? JSON.parse(raw) : null
  const url = new URL(req.url, 'http://x')
  const reply = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(data))
  }
  if (url.pathname === '/emails') {
    if (resendFails) return reply(403, { statusCode: 403, name: 'validation_error', message: 'domain not verified' })
    emails.push(body)
    return reply(200, { id: 'fake' })
  }
  if (url.pathname.startsWith('/auth/v1/admin/users/')) {
    return reply(200, { id: url.pathname.split('/').pop(), email: 'owner@example.test' })
  }
  const table = url.pathname.replace('/rest/v1/', '')
  if (table === brokenTable) return reply(500, { message: 'database down' })
  if (req.method === 'POST' && table === 'alerts_log') {
    db.alerts_log.push({ sent_at: new Date().toISOString(), ...body })
    return reply(201, null)
  }
  let rows = db[table] ?? []
  for (const [col, filter] of url.searchParams) {
    const m = /^(eq|gte|lte)\.(.*)$/.exec(filter)
    if (!m) continue
    rows = rows.filter(r => m[1] === 'eq' ? String(r[col]) === m[2] : m[1] === 'gte' ? r[col] >= m[2] : r[col] <= m[2])
  }
  reply(200, rows)
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: base, RESEND_BASE_URL: base, NEXT_PUBLIC_SITE_URL: 'https://example.test',
  SUPABASE_SERVICE_ROLE_KEY: 'fake', RESEND_API_KEY: 're_fake', CRON_SECRET: 'fake-secret',
})

const { GET } = await import(pathToFileURL(resolvePath(root, 'app/api/cron/alerts/route.ts')).href)
const { addDays, brisbaneDate } = await import(pathToFileURL(resolvePath(root, 'lib/alerts.ts')).href)
const today = brisbaneDate()
const inDays = n => addDays(today, n)

function reset({ plan = 'starter', contracts = [], events = [], log = [] }) {
  emails = []; resendFails = false; brokenTable = null
  db = {
    user_settings: [{ user_id: UID, alert_days_before: [90, 60, 30, 14, 7], email_alerts_enabled: true, extra_recipients: [] }],
    users: [{ id: UID, plan_tier: plan }],
    contracts: contracts.map(c => ({ user_id: UID, contract_name: 'Shop lease', end_date: null, renewal_date: null, notice_deadline: null, ...c })),
    contract_events: events.map(e => ({ user_id: UID, contracts: { contract_name: 'Shop lease' }, ...e })),
    alerts_log: log.map(l => ({ user_id: UID, ...l })),
  }
}
async function run(secret = 'fake-secret') {
  const res = await GET(new Request('https://example.test/api/cron/alerts', { headers: { authorization: `Bearer ${secret}` } }))
  return { status: res.status, ...(await res.json()) }
}

let failures = 0
const check = (name, ok, detail) => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${JSON.stringify(detail)}`}`)
}
const quiet = async fn => { const e = console.error; console.error = () => {}; try { return await fn() } finally { console.error = e } }
const lease = days => ({ id: 'c1', end_date: inDays(days) })
const event = (days, label = 'Lease term ends') => ({ contract_id: 'c1', event_label: label, event_date: inDays(days) })
let r

for (const days of [90, 60, 30, 14, 7]) {
  reset({ contracts: [lease(days)], events: [event(days)] }); r = await run()
  check(`reminds ${days} days before, once`, r.status === 200 && emails.length === 1 && emails[0].subject === `Lease term ends in ${days} days — Shop lease`, { r, emails })
}
r = await run()
check('second run the same day sends nothing', r.sent === 0 && emails.length === 1, r)

reset({ contracts: [lease(30)] }); r = await run()
check('lease end date with no timeline event still reminds', emails[0]?.subject === 'Contract ends in 30 days — Shop lease', emails)

reset({ contracts: [lease(28)] }); r = await run()
check('missed run is caught up with the true day count', emails[0]?.subject === 'Contract ends in 28 days — Shop lease', emails)

reset({ contracts: [lease(45)] }); r = await run()
check('no reminder between alert days', emails.length === 0, emails)

reset({ contracts: [lease(2)] }); r = await run()
check('last reminder still goes out close to the end', emails[0]?.subject === 'Contract ends in 2 days — Shop lease', emails)

reset({ contracts: [lease(0)] }); r = await run()
check('deadline today reads "today"', emails[0]?.subject === 'Contract ends today — Shop lease', emails)

reset({ contracts: [lease(-1)] }); r = await run()
check('expired lease is not emailed', emails.length === 0, emails)

reset({ contracts: [lease(30)], plan: 'free' }); r = await run()
check('free plan is skipped', emails.length === 0 && r.skipped === 1, r)

reset({ contracts: [lease(30)] }); resendFails = true; r = await quiet(run)
check('rejected email is reported and not logged as sent', r.status === 500 && r.failed === 1 && db.alerts_log.length === 0, r)
resendFails = false; r = await run()
check('rejected email is retried on the next run', r.sent === 1 && db.alerts_log.length === 1, r)

reset({ contracts: [lease(30)] }); brokenTable = 'alerts_log'; r = await quiet(run)
check('sends nothing if the sent log cannot be read', r.status === 500 && emails.length === 0, r)

reset({ events: [event(7, 'Payment due')], log: [{ contract_id: 'c1', alert_type: 'Payment due', days_before: 7, sent_at: `${inDays(-90)}T00:00:00.000Z` }] }); r = await run()
check('repeating label is not silenced by last quarter', emails.length === 1, r)

reset({ contracts: [lease(30)] }); r = await run('wrong')
check('wrong secret is rejected', r.status === 401 && emails.length === 0, r)
delete process.env.CRON_SECRET; r = await quiet(() => run('undefined'))
check('missing CRON_SECRET is rejected', r.status === 401 && emails.length === 0, r)

server.close()
console.log(failures ? `\n${failures} failed` : '\nAll passed')
process.exitCode = failures ? 1 : 0
