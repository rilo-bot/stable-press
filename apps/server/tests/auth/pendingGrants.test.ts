// ---------------------------------------------------------------------------
// Pending access applied at sign-in — the pure rules.
//
// The contract: an invite (Team, or a magazine share to someone not on the team)
// is a role waiting on an EMAIL. Signing in with that address applies the newest
// live one — but only into an empty seat, never over a role they already hold.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { liveGrantCandidates, mayReceivePendingRole } from '../../src/lib/pendingGrantRules.js';
import type { RoleDoc } from '../../src/lib/roleRegistry.js';

function role(name: string, extra: Partial<RoleDoc> = {}): RoleDoc {
  return {
    id: `id-${name}`,
    name,
    label: name,
    isSystem: false,
    isImmutable: false,
    isSuper: false,
    permissions: [],
    ...extra,
  } as RoleDoc;
}

const NOW = Date.parse('2026-12-01T00:00:00Z');
const roles = new Map<string, RoleDoc>([
  ['editor', role('editor')],
  ['magazine-contributor', role('magazine-contributor')],
]);

test('an expired invite is never applied', () => {
  const rows = [{ _id: 'a', role: 'editor', expiresAt: '2026-11-30T00:00:00Z' }];
  assert.deepEqual(liveGrantCandidates(rows, roles, NOW), []);
});

test('an invite with no expiry stays live', () => {
  const rows = [{ _id: 'a', role: 'editor' }];
  assert.equal(liveGrantCandidates(rows, roles, NOW).length, 1);
});

test('an invite whose role was deleted is skipped, not applied as nothing', () => {
  const rows = [
    { _id: 'gone', role: 'deleted-role', expiresAt: '2026-12-10T00:00:00Z' },
    { _id: 'ok', role: 'editor', expiresAt: '2026-12-10T00:00:00Z' },
  ];
  const out = liveGrantCandidates(rows, roles, NOW);
  assert.deepEqual(out.map((c) => c.row._id), ['ok']);
  assert.equal(out[0]!.role.name, 'editor');
});

test('the most recently sent invite wins', () => {
  const rows = [
    { _id: 'old', role: 'editor', createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z' },
    { _id: 'new', role: 'magazine-contributor', createdAt: '2026-11-02T00:00:00Z', lastSentAt: '2026-11-20T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z' },
  ];
  assert.deepEqual(liveGrantCandidates(rows, roles, NOW).map((c) => c.row._id), ['new', 'old']);
});

test('a resend (lastSentAt) counts as newer than an older creation', () => {
  const rows = [
    { _id: 'resent', role: 'editor', createdAt: '2026-10-01T00:00:00Z', lastSentAt: '2026-11-25T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z' },
    { _id: 'created', role: 'magazine-contributor', createdAt: '2026-11-10T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z' },
  ];
  assert.equal(liveGrantCandidates(rows, roles, NOW)[0]!.row._id, 'resent');
});

test('a pending role only fills an empty seat — never replaces a held role', () => {
  assert.equal(mayReceivePendingRole(null), true);
  assert.equal(mayReceivePendingRole(role('editor')), false);
  assert.equal(mayReceivePendingRole(role('superadmin', { isSuper: true })), false);
});
