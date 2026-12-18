// Staff sign-in and permissions for the admin panel.
//
// Sign-in is Firebase Auth (same project as the website). The browser sends
// its Firebase ID token as "Authorization: Bearer <token>"; we verify it, then
// look the email up in staff_users. No row, inactive row, or unverified email
// means no access — anyone can create a Firebase account, so the token alone
// proves only who someone is, never what they may do.
//
// First owner: list their email in OWNER_EMAILS (comma separated). On their
// first sign-in they are added as owner; from then on they add everyone else
// from the panel, and OWNER_EMAILS can be emptied.
import { query } from '../db.js'
import { httpError, str } from './util.js'
import { isWriterToken, verifyWriterToken, writerFromClaims } from './writer-login.js'

// warehouse: the team at the mill who confirm and pack orders on /warehouse.
// 'it' is the IT Team: Admin's access plus company settings.
// accounts: the accounts team — invoices, payments, refunds and GST, read-only.
// cloud: a login for /cloud (the Cloud Centre) and nothing else (Oct 2026).
// blog: a writer for the journal (signs in at /admin) and nothing else (Oct 2026).
// performance: /admin → Analyst, Business Advisor, Checkout journeys, Reports and Ad campaigns, nothing else (Nov 2026).
// mis: the MIS dashboard (leads from the MIS Google Sheet; signs in at /admin) and nothing else (Nov 2026).
// whatsapp: the telesales login for /whatsappbot (inbox, templates, broadcasts, bot) and nothing else (Dec 2026).
export const ROLES = ['owner', 'admin', 'it', 'sales', 'inventory', 'plant', 'dispatch', 'warehouse', 'accounts', 'cloud', 'blog', 'mis', 'performance', 'whatsapp']
// The website's working roles: the Cloud Centre login sees none of the orders, stock or money.
const STAFF = ROLES.filter((r) => r !== 'cloud' && r !== 'blog' && r !== 'mis' && r !== 'performance' && r !== 'whatsapp')
const ALL = STAFF
// Everyone except warehouse: these views carry prices and revenue, which the
// warehouse team does not need to pack an order.
const OFFICE = STAFF.filter((r) => r !== 'warehouse')

// Who may do what. Kept as one table so the whole policy is reviewable at once.
const PERMISSIONS = {
  'dashboard.view': OFFICE,
  'order.view': OFFICE,
  'order.note': ALL,
  'order.confirm': ['owner', 'admin', 'it', 'sales', 'warehouse'],
  'order.pack': ['owner', 'admin', 'it', 'dispatch', 'inventory', 'warehouse'],
  // The /warehouse page and its CSV export. Prices are never sent to it.
  'warehouse.view': ['owner', 'admin', 'it', 'sales', 'dispatch', 'inventory', 'warehouse'],
  // The Customers list (converted or not, source, dates, CSV; no money): the warehouse page, and /admin for Performance.
  'customers.view': ['owner', 'admin', 'it', 'sales', 'dispatch', 'inventory', 'warehouse', 'performance'],
  'order.ship': ['owner', 'admin', 'it', 'dispatch', 'warehouse'],
  'order.deliver': ['owner', 'admin', 'it', 'dispatch', 'warehouse'],
  'order.cancel': ['owner', 'admin', 'it', 'sales'],
  'order.return': ['owner', 'admin', 'it', 'sales'],
  'order.resolve': ['owner', 'admin', 'it', 'sales'],
  // Deleting a cancelled, never-paid order for good: owner and IT team only.
  'order.delete': ['owner', 'it'],
  // The Analyst page (sales, leads, campaigns, delivery KPIs; ad spend, rice types, kg target): owner and IT team only.
  'analyst.view': ['owner', 'it', 'performance'],
  // /admin → Cloud Centre: every Google Cloud and Firebase project, its usage and deploys (cloud.js): owner and IT team only.
  'cloud.view': ['owner', 'it', 'cloud'],
  // The journal: write, preview, publish and delete blog posts and their pictures (blog.js).
  'blog.manage': ['owner', 'admin', 'it', 'blog'],
  // The MIS dashboard: leads, brands, telecallers and reports from the MIS Google Sheet (mis.js).
  'mis.view': ['owner', 'admin', 'it', 'mis'],
  // Deleting an expo QR lead (a test or a mistake): owner and IT team only.
  'expo.delete': ['owner', 'it'],
  // The website's contact and bulk-order enquiries (/admin → Enquiries).
  'enquiries.view': ['owner', 'admin', 'it', 'sales'],
  'refund.create': ['owner', 'admin', 'it'],
  // Refund requests (owner, 28 Nov 2026): raised with a reason and remark, then approved or not approved by the
  // accounts team in Accounts → Refunds; approval sends the money back and issues the GST credit note.
  'refund.request': ['owner', 'admin', 'it', 'sales', 'accounts'],
  'refund.approve': ['owner', 'admin', 'it', 'accounts'],
  // Returns & Issues: anyone on the panel may log and work an issue.
  'issues.manage': ['owner', 'admin', 'it', 'sales', 'dispatch', 'inventory', 'warehouse'],
  // Money in the panel (order amounts, sales figures): owner and admin only.
  'money.view': ['owner', 'admin', 'it', 'accounts', 'performance'],
  // The amount of each order, nothing more (no revenue or reports): also warehouse staff and telesales (owner, 16 Dec 2026).
  'order.price': ['owner', 'admin', 'it', 'accounts', 'performance', 'warehouse', 'whatsapp'],
  // The Accounts section: invoices (GST register), payments, refunds.
  'accounts.view': ['owner', 'admin', 'it', 'accounts'],
  'inventory.view': ALL,
  'inventory.adjust': ['owner', 'admin', 'it', 'inventory', 'warehouse'],
  'production.create': ['owner', 'admin', 'it', 'plant', 'inventory', 'warehouse'],
  'catalog.edit': ['owner', 'admin', 'it'],
  'staff.manage': ['owner', 'admin', 'it'],
  'settings.manage': ['owner', 'it'],
  'shipping.manage': ['owner', 'admin', 'it'],
  'emails.view': ['owner', 'admin', 'it'],
  // The register of every Order ID / Shipment ID issued, with Razorpay refs.
  'ids.view': ['owner', 'admin', 'it', 'accounts'],
  // /whatsapp: the WhatsApp dashboard (templates, messages, settings; Cloud API, Nov 2026).
  'whatsapp.manage': ['owner', 'admin', 'it', 'whatsapp'],
  // /admin website analytics (visitors, pages, clicks, heatmaps), in Cloud SQL since Nov 2026 (web-analytics.js).
  'web.analytics': ['owner', 'admin', 'it'],
}

// Roles that can be given on top of the main one (Warehouse → Team): the panel roles plus WhatsApp (/whatsappbot), never owner.
export const EXTRA_ROLES = [...STAFF.filter((r) => r !== 'owner'), 'whatsapp']

/** The main role and any extra roles. */
export function rolesOf(staff) {
  return [staff?.role, ...(Array.isArray(staff?.extra_roles) ? staff.extra_roles : [])].filter(Boolean)
}

/** Whether any of the person's roles allows it. */
export function can(staff, permission) {
  const allowed = PERMISSIONS[permission]
  return Boolean(staff && allowed && rolesOf(staff).some((r) => allowed.includes(r)))
}

/** Everything a role (or several: the main role and extra roles) allows. */
export function permissionsFor(role, extra = []) {
  const roles = [role, ...(extra || [])]
  return Object.keys(PERMISSIONS).filter((p) => roles.some((r) => PERMISSIONS[p].includes(r)))
}

export function requirePermission(staff, permission) {
  if (!can(staff, permission)) {
    throw httpError(`Role ${staff?.role} lacks ${permission}`, { status: 403, publicMessage: 'Your role does not allow that.' })
  }
}

let defaultVerifier = null
async function firebaseVerifier() {
  if (!defaultVerifier) {
    const { initializeApp, getApps } = await import('firebase-admin/app')
    const { getAuth } = await import('firebase-admin/auth')
    // The default app by name, never getApps()[0]: the slogan contest (contest.js) starts its own app for another
    // project (couponchennairice), and when that one came first here every staff token was checked against the wrong
    // project and refused (auth/argument-error, 27 Nov 2026).
    const app = getApps().find((a) => a.name === '[DEFAULT]') || initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'chennai-rice-website' })
    const auth = getAuth(app)
    // Signature, expiry and project are checked here. Taking access away is
    // handled by staff_users.is_active, read on every request, so the extra
    // "revoked?" lookup (which needs Firebase Auth admin rights) is not used.
    defaultVerifier = (token) => auth.verifyIdToken(token)
  }
  return defaultVerifier
}

/**
 * Local sign-in by email alone ("dev:<email>" as the token), for trying the
 * staff pages on a developer's machine before Firebase sign-in is set up.
 * Three locks, all required: STAFF_DEV_LOGIN=true, no Cloud SQL instance, and
 * a DATABASE_URL pointing at this machine. A live server fails all three.
 */
export function devLoginEnabled() {
  return (
    process.env.STAFF_DEV_LOGIN === 'true' &&
    !process.env.CLOUD_SQL_INSTANCE &&
    /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(String(process.env.DATABASE_URL || ''))
  )
}

/** Express middleware: sets req.staff or answers 401/403. */
export function staffAuth({ verifyIdToken } = {}) {
  return async (req, res, next) => {
    try {
      const header = String(req.headers.authorization || '')
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
      if (!token) throw httpError('Missing token', { status: 401, publicMessage: 'Please sign in.' })

      // A blog writer's own login (writer-login.js): a JWT we signed, good for the 'blog' role only.
      if (isWriterToken(token)) {
        const writer = await writerFromClaims({ query }, verifyWriterToken(token))
        if (!writer) throw httpError('Not staff', { status: 403, publicMessage: 'This account does not have access to the admin panel.' })
        req.staff = writer
        return next()
      }

      let decoded
      const devLogin = token.startsWith('dev:') && devLoginEnabled()
      if (devLogin) {
        // Local testing only — see devLoginEnabled(). The email must still be
        // on the staff list (or in OWNER_EMAILS) to get in.
        decoded = { email: token.slice(4), uid: null, email_verified: true }
      } else {
        try {
          const verify = verifyIdToken || (await firebaseVerifier())
          decoded = await verify(token)
        } catch (err) {
          // The reason only (never the token), so a failing sign-in can be diagnosed.
          console.warn('[staff] token rejected:', err?.code || err?.message || err)
          throw httpError('Invalid token', { status: 401, publicMessage: 'Your session has expired. Please sign in again.' })
        }
      }

      const email = str(decoded.email).toLowerCase()
      if (!email || decoded.email_verified !== true) {
        throw httpError('Unverified email', { status: 403, publicMessage: 'Please verify your email address before signing in.' })
      }

      let { rows: [staff] } = await query('select * from staff_users where email = $1', [email])
      if (!staff) {
        const owners = String(process.env.OWNER_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
        if (owners.includes(email)) {
          ;({ rows: [staff] } = await query(
            `insert into staff_users (email, firebase_uid, full_name, role) values ($1, $2, $3, 'owner')
             on conflict (email) do update set email = excluded.email returning *`,
            [email, decoded.uid, decoded.name || email.split('@')[0]]
          ))
        }
      }
      if (!staff || !staff.is_active) {
        throw httpError('Not staff', { status: 403, publicMessage: 'This account does not have access to the admin panel.' })
      }
      if (!devLogin && staff.firebase_uid && staff.firebase_uid !== decoded.uid) {
        throw httpError('UID mismatch', { status: 403, publicMessage: 'This account does not have access to the admin panel.' })
      }
      if (!devLogin && !staff.firebase_uid) {
        await query('update staff_users set firebase_uid = $2 where id = $1', [staff.id, decoded.uid])
      }
      req.staff = staff
      next()
    } catch (err) {
      next(err)
    }
  }
}

export async function audit(db, staff, action, entityType, entityId, details = null) {
  await db.query(
    `insert into staff_audit_log (staff_id, action, entity_type, entity_id, details) values ($1, $2, $3, $4, $5)`,
    [staff?.id || null, action, entityType, entityId == null ? null : String(entityId), details]
  )
}

// ---- managing staff ---------------------------------------------------------

export async function listStaff() {
  const { rows } = await query('select id, email, full_name, role, extra_roles, is_active, created_at from staff_users order by role, full_name')
  return rows
}

export async function createStaff(actor, body) {
  requirePermission(actor, 'staff.manage')
  const email = str(body?.email).toLowerCase()
  const fullName = str(body?.fullName)
  const role = str(body?.role)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError('A valid email is required.')
  if (!fullName) throw httpError('A name is required.')
  if (!ROLES.includes(role)) throw httpError('Role must be one of ' + ROLES.join(', ') + '.')
  if (role === 'owner' && actor.role !== 'owner') throw httpError('Only an owner can add an owner.', { status: 403 })
  const { rows: [row] } = await query(
    `insert into staff_users (email, full_name, role) values ($1, $2, $3)
     on conflict (email) do nothing returning id, email, full_name, role, is_active`,
    [email, fullName, role]
  )
  if (!row) throw httpError('That email is already on the team.', { status: 409 })
  await audit({ query }, actor, 'staff.create', 'staff', row.id, { email, role })
  return row
}

export async function updateStaff(actor, id, body) {
  requirePermission(actor, 'staff.manage')
  const { rows: [target] } = await query('select * from staff_users where id = $1', [id])
  if (!target) throw httpError('No such staff member.', { status: 404 })
  if ((target.role === 'owner' || body?.role === 'owner') && actor.role !== 'owner') {
    throw httpError('Only an owner can change an owner.', { status: 403 })
  }
  if (target.id === actor.id && (body?.isActive === false || (body?.role && body.role !== actor.role))) {
    throw httpError('You cannot remove your own access.', { status: 400 })
  }
  const role = body?.role ?? target.role
  if (!ROLES.includes(role)) throw httpError('Unknown role.')
  const isActive = typeof body?.isActive === 'boolean' ? body.isActive : target.is_active
  const fullName = str(body?.fullName) || target.full_name
  // Extra roles: given as a list; the main role is not repeated in it.
  let extra = Array.isArray(body?.extraRoles) ? [...new Set(body.extraRoles.map(str))] : (target.extra_roles || [])
  if (extra.some((r) => !EXTRA_ROLES.includes(r))) throw httpError('Extra roles must be panel roles (not owner).')
  if (target.id === actor.id && Array.isArray(body?.extraRoles)) throw httpError('Ask another admin to change your own roles.', { status: 400 })
  extra = extra.filter((r) => r !== role)
  const { rows: [row] } = await query(
    `update staff_users set role = $2, is_active = $3, full_name = $4, extra_roles = $5 where id = $1
     returning id, email, full_name, role, extra_roles, is_active`,
    [id, role, isActive, fullName, extra]
  )
  await audit({ query }, actor, 'staff.update', 'staff', id, { role, extraRoles: extra, isActive })
  return row
}
