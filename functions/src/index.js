// Firebase Cloud Function: every /api route, as one function.
//
// Firebase Hosting serves the built site from dist/ and rewrites /api/** here
// (see firebase.json), so the Express app in backend/server/app.js answers in
// production exactly as it does against the local dev server. One function
// rather than one per route: the routes share all their setup, and a single
// warm instance serving every endpoint gives fewer cold starts than a dozen
// rarely-hit ones.
//
// Hosting passes the original URL through unchanged, so Express still sees
// /api/contact and its existing route table needs no adjustment.
import { onRequest } from 'firebase-functions/v2/https'
import { app } from '../../backend/server/app.js'

export const api = onRequest(
  {
    region: 'asia-south1',
    // The gateways and Supabase are all reached over the network, so these
    // spend most of their time waiting rather than computing.
    // Invoice PDFs and tracker spreadsheets are built in memory.
    memory: '512MiB',
    // Long enough for a Groq completion, which is the slowest thing here;
    // every payment call has its own 15s deadline well inside this.
    timeoutSeconds: 60,
    // Keeps the checkout and chat paths from paying a cold start on the first
    // request of a quiet period. Raise it if cold starts still show up.
    // One instance kept warm (campaign days, 27 Nov 2026): the first visitors after a quiet spell, or the first
    // seconds of a TV ad, do not wait for a cold start. Set back to 0 to save the small idle cost.
    minInstances: 1,
    maxInstances: 10,
    // Plain settings come from functions/.env, which the Firebase CLI uploads
    // as environment variables on deploy (the file itself is git-ignored).
    // Passwords belong in Secret Manager instead, listed here:
    // SMTP_PASS: the support@ Google Workspace app password, used to send the
    // order emails (firebase functions:secrets:set SMTP_PASS).
    // DB_PASSWORD: the chennairice_app password for Cloud SQL, copied from the
    // database project's Secret Manager (infra/gcp/GO-LIVE.md, step 3).
    // MSG91_AUTH_KEY: MSG91's auth key, for the contest sign-up OTP
    // (firebase functions:secrets:set MSG91_AUTH_KEY). The OTP template ID is a
    // plain setting: MSG91_OTP_TEMPLATE_ID in functions/.env.
    // AUTOMATION_API_KEY: the X-API-Key for /api/automation/contacts, the
    // contest sign-up feed for the email-automation tool.
    // SALESDADDY_API_KEY: the Sales Daddy CRM Developer API key (Leads scope);
    // website leads are sent there (backend/lib/crm.js).
    // ASKEVA_TOKEN: the AskEva API token, for the WhatsApp "order placed"
    // message (backend/lib/whatsapp.js).
    // ASKEVA_WEBHOOK_KEY: the secret in the URL AskEva calls with WhatsApp
    // messages (/api/askeva/webhook?key=…), backend/lib/askeva-inbound.js.
    // NEODOVE_ENDPOINT: the NeoDove campaign's Custom Integration URL; NEODOVE_WEBHOOK_KEY:
    // the secret NeoDove's webhook sends (backend/lib/neodove.js).
    // NEODOVE_ENDPOINT_META / _GOOGLE_ADS / _WHATSAPP / _CART / _ENQUIRY: one NeoDove campaign per lead source (neodove.js);
    // NEODOVE_ENDPOINT_LEADS_10DEC: the Meta "Leads campaign 10/12/26" sign-ups (neodove.js AD_CAMPAIGN_ROUTES);
    // NEODOVE_UPDATE_ENDPOINT_<same five>: each campaign's "Endpoint (Update only)" link, for a customer NeoDove already
    // has (a Spin & Win, checkout or second form after their first lead). Saved 28 Nov 2026; without them here the
    // server cannot read them and those items wait (both functions: api sends at once, salesJobs every 10 minutes).
    // all five campaign links are set (14 Nov 2026): add each campaign's secret here as it is created; until then its leads go round robin to
    // NEODOVE_ENDPOINT_GAYATHRI / _RAMYA / _LAVANYA, the telecallers' old campaigns.
    // META_CAPI_TOKEN: the Meta Conversions API access token for the server-side
    // Purchase (backend/lib/sales/meta-capi.js).
    // WHATSAPP_TOKEN / WHATSAPP_APP_SECRET / WHATSAPP_VERIFY_TOKEN: Meta's WhatsApp Cloud API for /whatsapp
    // (system user token, the app secret that signs webhook calls, the phrase typed into Meta's webhook screen).
    // META_ADS_TOKEN: a Meta system user token with ads_read, for Analyst → Campaigns → Meta ads
    // (backend/lib/sales/meta-ads.js). SALESDADDY_MCP_TOKEN: a read-only Sales Daddy AI-assistant token
    // (Marketing & ads), for Analyst → Campaigns → Google Ads (backend/lib/sales/google-ads.js).
    // CFF_TAP_WEBHOOK_KEY: the Chennai Fresh Foods backend's AskEva key; Diwali contest button taps
    // are handed to it (backend/lib/cff-contest.js).
    secrets: ['SMTP_PASS', 'DB_PASSWORD', 'MSG91_AUTH_KEY', 'AUTOMATION_API_KEY', 'SALESDADDY_API_KEY', 'ASKEVA_TOKEN', 'ASKEVA_WEBHOOK_KEY', 'NEODOVE_ENDPOINT', 'NEODOVE_ENDPOINT_GAYATHRI', 'NEODOVE_ENDPOINT_RAMYA', 'NEODOVE_ENDPOINT_LAVANYA', 'NEODOVE_ENDPOINT_META', 'NEODOVE_ENDPOINT_GOOGLE_ADS', 'NEODOVE_ENDPOINT_WHATSAPP', 'NEODOVE_ENDPOINT_CART', 'NEODOVE_ENDPOINT_ENQUIRY', 'NEODOVE_ENDPOINT_LEADS_10DEC', 'NEODOVE_UPDATE_ENDPOINT_META', 'NEODOVE_UPDATE_ENDPOINT_GOOGLE_ADS', 'NEODOVE_UPDATE_ENDPOINT_WHATSAPP', 'NEODOVE_UPDATE_ENDPOINT_CART', 'NEODOVE_UPDATE_ENDPOINT_ENQUIRY', 'NEODOVE_WEBHOOK_KEY', 'META_CAPI_TOKEN', 'SALESDADDY_MCP_TOKEN', 'CFF_TAP_WEBHOOK_KEY', 'META_ADS_TOKEN', 'WHATSAPP_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN'],
    // Runs as the backend account that phase1-setup.ps1 allowed into Cloud SQL
    // (Cloud SQL client) and nothing else.
    serviceAccount: 'api-backend@chennai-rice-website.iam.gserviceaccount.com',
    invoker: 'public',
  },
  app
)

// Sales housekeeping every 10 minutes: expire unpaid orders (freeing their
// stock), remind the team about orders stuck at a step, low-stock warnings,
// and sending queued emails. Does nothing until the sales database is
// configured (CLOUD_SQL_INSTANCE), so deploying it early is harmless.
import { onSchedule } from 'firebase-functions/v2/scheduler'
import { hasDatabase, query } from '../../backend/lib/db.js'
import { runJobs } from '../../backend/lib/sales/jobs.js'
import { recordJobRun } from '../../backend/lib/sales/api-usage.js'

export const salesJobs = onSchedule(
  {
    // 512MiB since 11 Dec 2026: on 10 Dec runs went just over 256MiB (256–264) and were stopped mid-run ~46 times.
    schedule: 'every 10 minutes', region: 'asia-south1', timeZone: 'Asia/Kolkata', memory: '512MiB', timeoutSeconds: 120,
    // NEODOVE_PAYMENT_ENDPOINT / NEODOVE_DETAILS_ENDPOINT: the two checkout NeoDove campaigns (journey-followup.js);
    // until one holds a real https URL its leads wait in the outbox.
    secrets: ['SMTP_PASS', 'DB_PASSWORD', 'SALESDADDY_API_KEY', 'ASKEVA_TOKEN', 'NEODOVE_ENDPOINT', 'NEODOVE_PAYMENT_ENDPOINT', 'NEODOVE_DETAILS_ENDPOINT', 'NEODOVE_ENDPOINT_GAYATHRI', 'NEODOVE_ENDPOINT_RAMYA', 'NEODOVE_ENDPOINT_LAVANYA', 'NEODOVE_ENDPOINT_META', 'NEODOVE_ENDPOINT_GOOGLE_ADS', 'NEODOVE_ENDPOINT_WHATSAPP', 'NEODOVE_ENDPOINT_CART', 'NEODOVE_ENDPOINT_ENQUIRY', 'NEODOVE_ENDPOINT_LEADS_10DEC', 'NEODOVE_UPDATE_ENDPOINT_META', 'NEODOVE_UPDATE_ENDPOINT_GOOGLE_ADS', 'NEODOVE_UPDATE_ENDPOINT_WHATSAPP', 'NEODOVE_UPDATE_ENDPOINT_CART', 'NEODOVE_UPDATE_ENDPOINT_ENQUIRY', 'META_CAPI_TOKEN', 'WHATSAPP_TOKEN', 'META_ADS_TOKEN'], // the database, queued emails, CRM, WhatsApp, NeoDove and Meta Purchase retries
    serviceAccount: 'api-backend@chennai-rice-website.iam.gserviceaccount.com',
  },
  async () => {
    if (!hasDatabase()) return
    // Each run is kept for /admin → Cloud Centre (job_runs, migration 032).
    const started = new Date()
    let result
    try {
      result = await runJobs()
    } catch (err) {
      await recordJobRun({ query }, 'salesJobs', started, null, err)
      throw err
    }
    await recordJobRun({ query }, 'salesJobs', started, result)
    console.log('[salesJobs]', JSON.stringify(result))
  }
)
