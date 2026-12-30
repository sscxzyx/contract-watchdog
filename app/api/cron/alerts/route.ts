import { createAdminClient } from '@/lib/supabase/admin'
import { Resend } from 'resend'
import { NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import {
  addDays, brisbaneDate, cleanAlertDays, collectDeadlines, daysText, findDueReminders,
  type ContractDates, type Deadline, type SentAlert,
} from '@/lib/alerts'

export const runtime = 'nodejs'
// Never run this at build time or cache it.
export const dynamic = 'force-dynamic'

function secretMatches(header: string | null): boolean {
  const secret = process.env.CRON_SECRET
  // Refuse to run at all if the secret isn't configured — otherwise a literal
  // "Bearer undefined" header would authenticate.
  if (!secret || !header) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const received = Buffer.from(header)
  return expected.length === received.length && timingSafeEqual(expected, received)
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// Resend rejects bursts, so leave a gap between emails.
const SEND_GAP_MS = 600

// Called by Vercel Cron or any scheduler — protected by CRON_SECRET
export async function GET(request: Request) {
  // Without the secret Vercel's own cron call is rejected too, so say why.
  if (!process.env.CRON_SECRET) {
    console.error('[cron/alerts] CRON_SECRET is not set: no reminders can be sent')
  }
  if (!secretMatches(request.headers.get('authorization'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.RESEND_API_KEY) {
    console.error('[cron/alerts] SUPABASE_SERVICE_ROLE_KEY or RESEND_API_KEY is not set: no reminders can be sent')
    return NextResponse.json({ error: 'Missing SUPABASE_SERVICE_ROLE_KEY or RESEND_API_KEY' }, { status: 500 })
  }

  const supabase = createAdminClient()
  const resend = new Resend(process.env.RESEND_API_KEY)
  const today = brisbaneDate()
  let sent = 0
  let skipped = 0
  let failed = 0

  // Get all users with email alerts enabled
  const { data: settings, error: settingsError } = await supabase
    .from('user_settings')
    .select('user_id, alert_days_before, email_alerts_enabled, extra_recipients')
    .eq('email_alerts_enabled', true)

  if (settingsError) {
    console.error('[cron/alerts] Could not load user settings:', settingsError.message)
    return NextResponse.json({ error: 'Could not load user settings' }, { status: 500 })
  }
  if (!settings?.length) {
    return NextResponse.json({ sent: 0, skipped: 0, message: 'No users with alerts enabled' })
  }

  // Email alerts are a paid feature (Starter+). Enforce here — the settings
  // toggle is client UX only.
  const { data: plans, error: plansError } = await supabase
    .from('users')
    .select('id, plan_tier')
    .in('id', settings.map(row => row.user_id as string))
  if (plansError) {
    console.error('[cron/alerts] Could not load plans:', plansError.message)
    return NextResponse.json({ error: 'Could not load plans' }, { status: 500 })
  }
  const tierById = new Map((plans ?? []).map(p => [p.id as string, p.plan_tier as string]))

  for (const row of settings) {
    if ((tierById.get(row.user_id as string) ?? 'free') === 'free') {
      skipped++
      continue
    }
    const alertDays = cleanAlertDays(row.alert_days_before)
    if (!alertDays.length) continue
    const extraRecipients = (row.extra_recipients as string[]) ?? []
    const lastDate = addDays(today, Math.max(...alertDays))

    // Fetch user email from auth
    const { data: { user }, error: userError } = await supabase.auth.admin.getUserById(row.user_id as string)
    if (userError || !user?.email) {
      console.error('[cron/alerts] No email address for user', row.user_id, userError?.message ?? '')
      failed++
      continue
    }

    const recipients = [user.email, ...extraRecipients]

    const [eventsRes, contractsRes, sentRes] = await Promise.all([
      supabase
        .from('contract_events')
        .select('contract_id, event_label, event_date, contracts(contract_name)')
        .eq('user_id', row.user_id)
        .gte('event_date', today)
        .lte('event_date', lastDate),
      supabase
        .from('contracts')
        .select('id, contract_name, end_date, renewal_date, notice_deadline')
        .eq('user_id', row.user_id),
      supabase
        .from('alerts_log')
        .select('contract_id, alert_type, days_before, sent_at')
        .eq('user_id', row.user_id)
        .gte('sent_at', `${addDays(today, -366)}T00:00:00Z`),
    ])
    const loadError = eventsRes.error ?? contractsRes.error ?? sentRes.error
    if (loadError) {
      // Never send without the log, or people could get the same email daily.
      console.error('[cron/alerts] Could not load deadlines for user', row.user_id, loadError.message)
      failed++
      continue
    }

    const events: Deadline[] = (eventsRes.data ?? []).map(e => ({
      contractId: e.contract_id as string,
      contractName: (e.contracts as { contract_name?: string } | null)?.contract_name ?? 'Your contract',
      label: e.event_label as string,
      date: e.event_date as string,
    }))
    const deadlines = collectDeadlines(events, (contractsRes.data ?? []) as ContractDates[])
    const due = findDueReminders(deadlines, alertDays, (sentRes.data ?? []) as SentAlert[], today)
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://controva.co'

    for (const reminder of due) {
      if (sent + failed > 0) await new Promise(resolve => setTimeout(resolve, SEND_GAP_MS))
      try {
        // Resend reports failures in `error` instead of throwing. Only log the
        // alert as sent if it was accepted, so a failed one is tried again.
        const { error: sendError } = await resend.emails.send({
          from: 'Controva <alerts@controva.co>',
          to: recipients,
          subject: `${reminder.label} ${daysText(reminder.daysLeft)} — ${reminder.contractName}`,
          html: buildEmailHtml({
            contractName: reminder.contractName,
            eventLabel: reminder.label,
            days: reminder.daysLeft,
            eventDate: reminder.date,
            contractId: reminder.contractId,
            siteUrl,
          }),
        })
        if (sendError) throw new Error(`${sendError.name}: ${sendError.message}`)
        sent++

        const { error: logError } = await supabase.from('alerts_log').insert({
          contract_id: reminder.contractId,
          user_id: row.user_id,
          alert_type: reminder.label,
          days_before: reminder.threshold,
        })
        if (logError) console.error('[cron/alerts] Sent, but could not log alert:', logError.message)
      } catch (err) {
        // Log but don't abort — one failed email shouldn't stop the rest
        console.error('[cron/alerts] Failed to send alert:', err)
        failed++
      }
    }
  }

  // A non-200 makes failed runs stand out in Vercel's cron logs.
  return NextResponse.json({ sent, skipped, failed }, { status: failed ? 500 : 200 })
}

function buildEmailHtml({ contractName, eventLabel, days, eventDate, contractId, siteUrl }: {
  contractName: string
  eventLabel: string
  days: number
  eventDate: string
  contractId: string
  siteUrl: string
}) {
  // Contract names and event labels come from AI extraction of user-uploaded
  // documents — escape them so a crafted document can't inject HTML.
  const safeName = escapeHtml(contractName)
  const safeLabel = escapeHtml(eventLabel)
  const formatted = new Date(eventDate).toLocaleDateString('en-AU', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Australia/Brisbane',
  })
  const dot = days <= 7 ? '#E5484D' : days <= 14 ? '#E8A73C' : '#4ADE80'
  const urgency = days <= 7 ? 'Urgent Alert' : days <= 14 ? 'Reminder' : 'Upcoming Deadline'

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0F1115;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <div style="max-width:560px;margin:40px auto;padding:0 20px">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:32px">
      <div style="width:32px;height:32px;background:#4ADE80;border-radius:8px;display:flex;align-items:center;justify-content:center">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#0F1115" stroke-width="2.5"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
      </div>
      <span style="color:#F2F0EB;font-weight:600;font-size:16px">Controva</span>
    </div>

    <div style="background:#171A21;border:1px solid #262A33;border-radius:12px;padding:28px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:16px">
        <div style="width:8px;height:8px;background:${dot};border-radius:50%"></div>
        <span style="color:#9BA1AC;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;font-weight:600">${urgency}</span>
      </div>

      <h1 style="color:#F2F0EB;font-size:20px;font-weight:600;margin:0 0 8px 0;line-height:1.3">
        ${safeLabel} ${daysText(days)}
      </h1>
      <p style="color:#9BA1AC;font-size:14px;margin:0 0 8px 0;line-height:1.6">
        <strong style="color:#F2F0EB">${safeName}</strong>
      </p>
      <p style="color:#9BA1AC;font-size:14px;margin:0 0 24px 0">Due date: <strong style="color:#F2F0EB">${formatted}</strong></p>

      <a href="${siteUrl}/contracts/${contractId}"
         style="display:inline-block;background:#4ADE80;color:#0F1115;text-decoration:none;font-size:14px;font-weight:500;padding:10px 20px;border-radius:8px">
        View Contract →
      </a>
    </div>

    <p style="color:#9BA1AC;font-size:12px;text-align:center;margin-top:24px;line-height:1.6">
      You're receiving this because email alerts are enabled on your Controva account.<br>
      <a href="${siteUrl}/settings" style="color:#4ADE80;text-decoration:none">Manage notification preferences</a>
    </p>
  </div>
</body>
</html>`
}
