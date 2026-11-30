// ---------------------------------------------------------------------------
// Pending access, applied when the address SIGNS IN.
//
// Sharing (a magazine, or a Team invite) is the grant. When the person has no
// staff account yet, the decision is stored against their EMAIL — a role row in
// `pendingStaffGrants`, plus `pendingCollaborators` on each shared magazine — and
// the email they get is only a notification with a permanent link. Proving they
// hold that mailbox (the sign-in code, or a session that was established by one)
// is what turns the pending rows into access. There is no token and no accept
// step, so the link in the email keeps working for as long as they have access.
//
// Two callers: POST /api/auth/verify (a fresh sign-in) and GET /api/auth/me (a
// session that was already open when the share arrived). Both identities are
// mailbox-proven, so both may claim what was addressed to that mailbox.
//
// THE GUARDS. Applying a role at sign-in is a privilege change with no admin in
// the request, so every rule an admin's own grant would face is re-run here:
//   - only someone who holds NO role gets one: a pending row never replaces or
//     downgrades a role (and so can never touch a superadmin)
//   - an expired row, or one whose role was deleted, is ignored
//   - the person who issued the row must STILL be able to issue it: an account
//     that exists, can still manage the team, and could still grant that role
//     (canOfferRole — which is also what refuses superadmin from a non-superadmin)
//
// NEVER THROWS. It runs inside sign-in; a failure is logged and the sign-in
// proceeds — the rows are untouched, so the next sign-in tries again.
// ---------------------------------------------------------------------------

import { db } from './db.js'
import { INVITES, USERS } from './collections.js'
import { withIdentityDefaults } from './identity.js'
import { resolveAccount } from './effectiveAccess.js'
import { canManageTeam } from './rbac.js'
import { canOfferRole } from './roleGrant.js'
import { assignRole, getRoles, roleOfUser, type RoleDoc } from './roleRegistry.js'
import { claimPendingShares } from './magazineV2/claimPendingShares.js'
import { liveGrantCandidates, mayReceivePendingRole, type PendingGrantRow } from './pendingGrantRules.js'
import type { UserDoc } from './session.js'

/** Null when the issuer could still make this grant today; otherwise why not. */
async function issuerMayStillGrant(row: PendingGrantRow, role: RoleDoc): Promise<string | null> {
  const issuerId = typeof row.invitedBy === 'string' ? row.invitedBy : ''
  if (!issuerId) return 'no issuer is recorded on the invite'
  const doc = await db.collection(USERS).findById(issuerId)
  if (!doc) return 'the person who invited them no longer has an account'
  const issuer = await resolveAccount(withIdentityDefaults({ id: doc._id, ...doc }))
  if (!canManageTeam(issuer)) return 'the person who invited them can no longer manage the team'
  const offer = canOfferRole(issuer, role)
  return offer.ok ? null : offer.error
}

export interface PendingGrantOutcome {
  /** The role applied by this call, if any. */
  applied: RoleDoc | null
  /** Magazines they were added to by this call. */
  claimed: string[]
}

/**
 * Apply whatever is waiting for this person's address. Cheap when nothing is:
 * one indexed lookup on `pendingStaffGrants.email`, then return.
 */
export async function applyPendingGrants(user: UserDoc): Promise<PendingGrantOutcome> {
  const none: PendingGrantOutcome = { applied: null, claimed: [] }
  const userId = String(user._id)
  const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : ''
  if (!userId || !email) return none
  try {
    const rows = (await db.collection(INVITES).find({ email })) as unknown as PendingGrantRow[]
    if (rows.length === 0) return none

    const held = await roleOfUser(user)
    let applied: RoleDoc | null = null
    if (mayReceivePendingRole(held)) {
      for (const { row, role } of liveGrantCandidates(rows, await getRoles())) {
        const refused = await issuerMayStillGrant(row, role)
        if (refused) {
          console.warn(`[invite] not applying "${role.name}" to ${email}: ${refused}`)
          continue
        }
        await assignRole(userId, role.id, String(row.invitedBy))
        applied = role
        console.log(`[invite] ${email} signed in — applied "${role.name}" (invited by ${String(row.invitedBy)})`)
        break
      }
    }

    // Nothing left to decide once they hold a role: either one was just applied,
    // or they already had one (granted directly since the invite went out). Rows
    // that could not be applied are LEFT, so the Team screen still shows them as
    // pending/expired and an admin can resend or cancel.
    if (!applied && !held) return none
    await Promise.all(rows.map((row) => db.collection(INVITES).deleteOne(row._id)))

    // First time on the team: show them round (web: components/tour).
    if (applied && user.isAdmin !== true && !user.tourCompletedAt) {
      await db.collection(USERS).updateOne(userId, { tourPending: true })
    }

    // Staff now, so every magazine shared with this address becomes theirs.
    const claimed = await claimPendingShares({ id: userId, email, name: typeof user.name === 'string' ? user.name : undefined })
    return { applied, claimed }
  } catch (err) {
    console.error('[invite] applying pending access failed (sign-in continues):', err instanceof Error ? err.message : err)
    return none
  }
}
