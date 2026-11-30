// Team invitations — PENDING GRANTS keyed by email (`pendingStaffGrants`).
//
// A row says "when this address signs in, give it this role" and is applied by
// lib/pendingGrants.ts at sign-in. There is no token: the email the person gets
// is a notification carrying a permanent link (the magazine, or the Campaign
// Engine), and signing in with that address is the proof. The expiry below bounds
// how long the offer stands, not how long the link works.
//
// Rows from before this change carry a `tokenHash`, and their `/invite/<token>`
// links are still in inboxes. `legacyInviteRedirect` lets those links land where
// they pointed instead of dead-ending; they grant nothing by themselves.

import crypto from 'crypto'
import { rawCollection } from './db.js'
import { INVITES } from './collections.js'

const INVITE_TTL_DAYS = 14
const INVITE_TTL_MS = INVITE_TTL_DAYS * 24 * 60 * 60 * 1000

export const INVITE_RESEND_COOLDOWN_MS = 60 * 1000

export function inviteExpiry(from: Date = new Date()): string {
  return new Date(from.getTime() + INVITE_TTL_MS).toISOString()
}

export function expiresInLabel(): string {
  return `${INVITE_TTL_DAYS} days`
}

export function isExpired(row: Record<string, any>): boolean {
  if (typeof row.expiresAt !== 'string' || !row.expiresAt) return false
  return Date.now() > new Date(row.expiresAt).getTime()
}

/**
 * Where an OLD `/invite/<token>` link pointed, so it can land there.
 *
 * Reads tombstones too (rawCollection), on purpose: the link most likely to be
 * clicked again is one whose row was already used, and that row still knows the
 * magazine it was for. Returns only a sanitized same-origin path — never the
 * address or the role — so a token holder learns nothing the email didn't say,
 * and gets nothing either: access comes from signing in, not from the link.
 */
export async function legacyInviteRedirect(rawToken: string): Promise<string | undefined> {
  if (!rawToken || rawToken.length < 20 || rawToken.length > 128) return undefined
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
  const row = await (await rawCollection(INVITES)).findOne({ tokenHash }, { projection: { redirectTo: 1 } })
  return row ? sanitizeRedirect(row.redirectTo) : undefined
}

/** Whitespace or a C0/DEL control character. Both enable URL/header smuggling. */
function hasWhitespaceOrControl(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c <= 0x20 || c === 0x7f) return true
  }
  return false
}

/**
 * OPEN-REDIRECT GUARD. This value is stored, emailed, and fed to the router, so
 * it must be a same-origin PATH. Rejects absolute URLs, protocol-relative `//`,
 * the `/\` parser trick, and anything carrying whitespace or control characters.
 */
export function sanitizeRedirect(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const v = value.trim()
  if (!v || v.length > 512) return undefined
  if (!v.startsWith('/')) return undefined
  if (v.startsWith('//') || v.startsWith('/\\')) return undefined
  if (hasWhitespaceOrControl(v)) return undefined
  return v
}

export function magazinePath(magazineId: string, version: 'v1' | 'v2' = 'v2'): string {
  return version === 'v2'
    ? `/production-system/magazine-v2/${magazineId}`
    : `/production-system/magazine/${magazineId}`
}

export function absoluteUrl(webBaseUrl: string, path: string): string {
  return `${webBaseUrl.replace(/\/$/, '')}${path.startsWith('/') ? path : `/${path}`}`
}
