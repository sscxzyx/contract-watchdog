// Pure deadline-reminder logic, kept separate from the cron route so it can be
// tested without a database. All dates are 'YYYY-MM-DD' calendar dates.

export const DEFAULT_ALERT_DAYS = [90, 60, 30, 14, 7]

// If the daily job misses a run (or an email fails), a reminder may still go
// out up to this many days late. The last reminder before a deadline can go
// out any time until the deadline itself.
export const CATCH_UP_DAYS = 3

export interface Deadline {
  contractId: string
  contractName: string
  label: string
  date: string
}

export interface ContractDates {
  id: string
  contract_name: string | null
  end_date: string | null
  renewal_date: string | null
  notice_deadline: string | null
}

export interface SentAlert {
  contract_id: string
  alert_type: string
  days_before: number
  sent_at: string
}

export interface DueReminder extends Deadline {
  daysLeft: number
  /** The configured alert day this reminder satisfies (stored in alerts_log). */
  threshold: number
}

const DAY_MS = 86_400_000
const toMs = (ymd: string) => Date.parse(`${ymd}T00:00:00Z`)

/** Calendar date in the product's home timezone, whatever the server clock says. */
export function brisbaneDate(at: Date = new Date()): string {
  return at.toLocaleDateString('en-CA', { timeZone: 'Australia/Brisbane' })
}

export function addDays(ymd: string, days: number): string {
  return new Date(toMs(ymd) + days * DAY_MS).toISOString().slice(0, 10)
}

export function daysText(days: number): string {
  if (days === 0) return 'today'
  return `in ${days} day${days === 1 ? '' : 's'}`
}

export function cleanAlertDays(raw: unknown): number[] {
  const days = (Array.isArray(raw) ? raw : DEFAULT_ALERT_DAYS)
    .filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 365)
  return Array.from(new Set(days)).sort((a, b) => a - b)
}

/**
 * Timeline events plus the contract's own end and notice dates. The events come
 * from AI extraction and don't always include the end date, so without this a
 * lease could expire with no reminder at all. An event already on the same day
 * wins, so nobody gets two emails for one deadline.
 */
export function collectDeadlines(events: Deadline[], contracts: ContractDates[]): Deadline[] {
  const out = [...events]
  const covered = new Set(events.map(e => `${e.contractId}|${e.date}`))
  for (const c of contracts) {
    const add = (label: string, date: string | null) => {
      if (!date || covered.has(`${c.id}|${date}`)) return
      covered.add(`${c.id}|${date}`)
      out.push({ contractId: c.id, contractName: c.contract_name ?? 'Your contract', label, date })
    }
    add('Notice deadline', c.notice_deadline)
    // Renewal usually falls on or right after the end date; one reminder is enough.
    if (c.end_date) add('Contract ends', c.end_date)
    else add('Contract renews', c.renewal_date)
  }
  return out
}

/** Which reminders should go out today. */
export function findDueReminders(
  deadlines: Deadline[], alertDays: number[], sent: SentAlert[], today: string,
): DueReminder[] {
  if (!alertDays.length) return []
  const last = Math.min(...alertDays)
  const due: DueReminder[] = []
  const queued = new Set<string>()

  for (const d of deadlines) {
    const daysLeft = Math.round((toMs(d.date) - toMs(today)) / DAY_MS)
    if (daysLeft < 0) continue
    // The tightest alert day already reached, e.g. 6 days left → the 7-day one.
    const reached = alertDays.filter(a => a >= daysLeft)
    if (!reached.length) continue
    const threshold = Math.min(...reached)
    if (threshold !== last && threshold - daysLeft > CATCH_UP_DAYS) continue

    // Only a log entry from this deadline's own window counts, so a repeating
    // label (e.g. "Payment due" each quarter) isn't silenced by an earlier one.
    const windowStart = addDays(d.date, -threshold)
    const alreadySent = sent.some(s =>
      s.contract_id === d.contractId && s.alert_type === d.label &&
      s.days_before === threshold && brisbaneDate(new Date(s.sent_at)) >= windowStart)
    const key = `${d.contractId}|${d.label}|${d.date}`
    if (alreadySent || queued.has(key)) continue

    queued.add(key)
    due.push({ ...d, daysLeft, threshold })
  }
  return due
}
