// ---------------------------------------------------------------------------
// /invite/:token — OLD invite links still sitting in people's inboxes.
//
// Invites no longer carry a token. Sharing a magazine (or a Team invite) grants
// access to the EMAIL address, the server applies it the first time that address
// signs in (apps/server/src/lib/pendingGrants.ts), and new emails link straight to
// the magazine or the Campaign Engine. There is nothing to accept.
//
// So an old link just goes where it pointed. The server says where (a sanitized
// same-origin path, even for a link that was already used), and the normal route
// guards take it from there: signed out → sign in → back here; signed in → the
// page itself. It never shows "invalid or expired" — the old dead end.
// ---------------------------------------------------------------------------

import { useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { apiUrl } from '@/lib/api';
import { safeRedirect } from '@/lib/safeRedirect';

const FALLBACK = '/production-system';

export default function LegacyInviteLink() {
  const { token = '' } = useParams();
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let target = FALLBACK;
      try {
        const res = await fetch(apiUrl(`/api/invites/${encodeURIComponent(token)}`));
        if (res.ok) {
          const data = await res.json().catch(() => null);
          target = safeRedirect(data?.redirectTo, FALLBACK);
        }
      } catch {
        /* unreachable server — the fallback still gets them signed in */
      }
      if (!cancelled) navigate(target, { replace: true });
    })();
    return () => {
      cancelled = true;
    };
  }, [token, navigate]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 py-12">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 size={15} className="animate-spin" /> Opening Stable Press…
      </p>
    </div>
  );
}
