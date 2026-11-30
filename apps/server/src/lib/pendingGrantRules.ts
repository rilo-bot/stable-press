// ---------------------------------------------------------------------------
// The pure half of lib/pendingGrants.ts: which pending role rows may be applied
// to a person signing in. No db import (type-only below), so it is unit-testable
// without a database — the same split as magazineV2/pendingShares.ts.
// ---------------------------------------------------------------------------

import type { RoleDoc } from './roleRegistry.js'

export interface PendingGrantRow {
  _id: string
  email?: unknown
  role?: unknown
  expiresAt?: unknown
  invitedBy?: unknown
  lastSentAt?: unknown
  createdAt?: unknown
  [key: string]: unknown
}

function expiredAt(row: PendingGrantRow, now: number): boolean {
  if (typeof row.expiresAt !== 'string' || !row.expiresAt) return false
  const t = Date.parse(row.expiresAt)
  return Number.isFinite(t) && now > t
}

function sentAt(row: PendingGrantRow): number {
  const t = Date.parse(String(row.lastSentAt || row.createdAt || ''))
  return Number.isFinite(t) ? t : 0
}

/**
 * The rows that could still be applied, NEWEST first: unexpired, and pointing at
 * a role that still exists. Newest wins because it is the most recent decision
 * someone made about this address.
 */
export function liveGrantCandidates<R extends PendingGrantRow>(
  rows: R[],
  roles: ReadonlyMap<string, RoleDoc>,
  now: number = Date.now(),
): { row: R; role: RoleDoc }[] {
  return rows
    .filter((row) => !expiredAt(row, now))
    .map((row) => ({ row, role: roles.get(String(row.role ?? '')) }))
    .filter((c): c is { row: R; role: RoleDoc } => !!c.role)
    .sort((a, b) => sentAt(b.row) - sentAt(a.row))
}

/** A pending row only ever fills an EMPTY seat: it never replaces or downgrades a
 *  role someone already holds — and so can never touch a superadmin. */
export function mayReceivePendingRole(held: RoleDoc | null): boolean {
  return held === null
}
