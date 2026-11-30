// OLD invite links — `/invite/<token>` — still sitting in inboxes.
//
// Invites no longer carry a token: access is applied when the address signs in
// (lib/pendingGrants.ts), and new emails link straight to the magazine or the
// Campaign Engine. This route only tells an old link where it pointed, so the web
// page can send the reader there (through sign-in if needed) instead of showing
// "invalid or expired". It grants nothing and reveals only a same-origin path.
//
// UNAUTHENTICATED by necessity — the reader may not be signed in yet. Unknown
// tokens and tokens with no destination get the same 404.

import { Router } from 'express'
import { legacyInviteRedirect } from '../../lib/invites.js'

const router = Router()

// No rateLimit: it counts only non-GET requests. The lookup is one indexed read
// of a 256-bit token hash, so there is nothing to brute-force or amplify.
router.get('/:token', async (req, res) => {
  const redirectTo = await legacyInviteRedirect(String(req.params.token))
  if (!redirectTo) {
    res.status(404).json({ error: 'Unknown invitation link.' })
    return
  }
  res.json({ redirectTo })
})

export default router
