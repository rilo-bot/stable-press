// ---------------------------------------------------------------------------
// Magazine Builder v2 — REST API (drafts).
//
// Two collections: issue meta (magazinesV2) + per-page elements (magazinePagesV2).
// The client NEVER sends a whole pages array — every mutation is a targeted
// issue/page/element op applied server-side against stored data:
//   - Element writes (add/patch/delete) are an ATOMIC compare-and-set on the
//     page's `rev` (db.updateOneIf), so concurrent edits can't lose updates —
//     a stale writer gets a 409 with the current page to reconcile. `rev` is
//     MANDATORY on every element write (no silent last-write-wins).
//   - Structural ops (add/duplicate/delete/reorder page) are serialised per
//     issue with an in-process lock, so their multi-write reindex can't interleave.
// Together these fix the v1 clobbering class (REVIEW-FINDINGS H1/M13). Elements
// and pages are addressed by STABLE ids (not array position), so a reorder can't
// misdirect an in-flight edit. Staff-gated; per-magazine owner/collaborator
// scoped; non-GET writes rate-limited (H5). All behind the MAGAZINE_V2 flag.
// ---------------------------------------------------------------------------

import crypto from 'crypto';
import { Router, type RequestHandler, type Request, type Response } from 'express';
import { db, rawCollection } from '../../lib/db.js';
import { attachAccount } from '../../lib/auth.js';
import { can, isAdmin, canManageTeam } from '../../lib/rbac.js';
import { MAGAZINE_V2_ENABLED, PAGE_W, PAGE_H, MAX_PAGES_PER_ISSUE, MAX_SOURCE_BYTES, ALLOWED_SOURCE_MIME, sourceExtForMime, MAX_IMAGE_BYTES, ALLOWED_IMAGE_MIME, imageExtFor } from '../../lib/magazineV2/config.js';
import { COL } from '../../lib/magazineV2/collections.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { safePublicImageUrl } from '../../lib/magazineV2/url.js';
import { roleOnMagazine, isOwner, canViewPage, pageEditBlock, editablePageIds, collaboratorsOf, assigneesOfPage, collaboratorRoleWarning, type V2Collaborator, type MagRole } from '../../lib/magazineV2/access.js';
import { reviewOf, reviewRoundOf, isApprovalStale, needsRepublish, pageEditedSincePublish, reviewIs, reviewTransitionError, type PageReview, type ReviewAction } from '../../lib/magazineV2/review.js';
import { publishApprovalBlock } from '../../lib/magazineV2/publishGate.js';
import { canReadThread, canWriteThread, threadSummary, legacyThreadSummary, titleFromMessage, cleanTitle, LEGACY_THREAD_ID } from '../../lib/magazineV2/threads.js';
import { notifyShared } from '../../lib/notifyShare.js';
import { scopeLabel } from '../../lib/notifyShare.js';
import { inviteForShare, hasLiveInvite, inviteRoleOptions, resolveInviteRole } from '../../lib/shareInvite.js';
import { pendingSharesOf, upsertPendingShare, withoutPendingShare, prunePendingPageId, normalizeEmail as normalizeShareEmail } from '../../lib/magazineV2/pendingShares.js';
import { claimPendingShares } from '../../lib/magazineV2/claimPendingShares.js';
import { notifySubmitted, notifyReviewed, notifyPageRemoved } from '../../lib/notifyReview.js';
import { pageNumbersLabel } from '../../lib/pageLabels.js';
import { magazinePath } from '../../lib/invites.js';
import { withIdentityDefaults } from '../../lib/identity.js';
import { resolveAccount } from '../../lib/effectiveAccess.js';
import { normalizeElements, normalizeElementPatch } from '../../lib/magazineV2/writePipeline.js';
import { MAX_ELEMENTS_PER_PAGE, type MagazineElement } from '../../lib/magazineV2/model.js';
import { isAgentConfigured } from '../../lib/agent/provider.js';
import { magazineAiUsage } from '../../lib/agent/aiUsageRoute.js';
import { storage } from '../../lib/storage.js';
import { enqueueJob, healStuckIssue } from '../../lib/magazineV2/jobs.js';
import { pagesAlreadyIn } from '../../lib/magazineV2/pageDigest.js';
import { renumberFolios, syncContentsNumbers } from '../../lib/magazineV2/renumberFolios.js';
import { FURNITURE_IDS, type RefurnishContext } from '../../lib/magazineV2/pageFurniture.js';
import { isDropCapPiece } from '../../lib/magazineV2/dropCap.js';
import type { GenFonts, GenPalette } from '../../lib/magazineV2/templates.js';
import { runPageAgent, type AttachedImage } from '../../lib/magazineV2/agent.js';
import { backgroundUrlAllowed, parseBackgroundAsk, plausibleSize, storedBackground } from '../../lib/magazineV2/agentPanelPure.js';
import { pendingFromWire, type AttachedDocState } from '../../lib/magazineV2/agentTurnGuard.js';
import { formatPageText, charGuideFor } from '../../lib/magazineV2/format.js';
import { pageCopyEdits, type CopyContext } from '../../lib/magazineV2/copyHygiene.js';
import { adjustPageLayout, type RelayoutResult } from '../../lib/magazineV2/relayoutPage.js';
import { readLayoutImage } from '../../lib/magazineV2/readLayout.js';
import { aspectMismatch, normalizeLayoutReading, type LayoutReading } from '../../lib/magazineV2/layoutReading.js';
// The document door onto the same LayoutReading the image door produces — see the
// layout-reference route for why both live behind one endpoint.
import { readLayoutPdfPage } from '../../lib/magazineV2/readLayoutPdf.js';
import { applyReadingToPage, themeForPage, tightSummary, unfilledSlots, type ExtraContent, type LayoutFit } from '../../lib/magazineV2/applyLayout.js';
import { chooseImageSize, imageDimensions, isPlaceableMedia, mediaOrigin, rankMediaForPage, sizedPictures, type RankableMediaRow } from '../../lib/magazineV2/media.js';
// The two ways a picture nobody uploaded gets into the library: found, or made.
import { getStockPhoto, isStockConfigured, searchStockPhotos, storeStockPhoto, type StockOrientation } from '../../lib/stock.js';
import { generateImageAsset, isImageGenConfigured } from '../../lib/magazineV2/imagegen.js';
import { imageBriefLimit, imageFailureHttpStatus, isImageStyle } from '../../lib/magazineV2/imagePrompt.js';
import { draftReferenceFill } from '../../lib/magazineV2/referenceFill.js';
import { createSourceDoc, getSourceDoc, listSourceDocs } from '../../lib/magazineV2/sourceDocsDb.js';
import { isReadable, type SourceDocStatus } from '../../lib/magazineV2/sourceStore.js';
import { canCopyLayout, fetchLayoutPdf, linkedSourceDocId, magazineDocument, mediaDocumentText, registerAttachedDocument } from '../../lib/magazineV2/magazineDocs.js';
// Seeing a page: the deterministic check (estimated, or measured on a render) and the look.
import { checkPage, checkPageFromMeasurements, type PageCheck } from '../../lib/magazineV2/pageCheck.js';
import { measurePagePreview, previewRendererAvailable, type PreviewPage } from '../../lib/magazineV2/renderPreview.js';
import { lookAtPage } from '../../lib/magazineV2/pageLook.js';
// Charts drawn exactly from numbers, placed like any picture.
import {
  applyChartChanges,
  CHART_GUARD_USER_MESSAGE,
  chartRequestBlocked,
  chartSlot,
  preferredChartAspect,
  topZ,
  validateChartSpec,
  type ChartSpec,
} from '../../lib/magazineV2/chartSpec.js';
import { chartTheme } from '../../lib/magazineV2/chartTheme.js';
import { loadChartAsset, renderAndStoreChart } from '../../lib/magazineV2/charts.js';
import { planPageReplace, replaceReport, type ReplacePageReport } from '../../lib/magazineV2/replaceAcross.js';
import {
  addedElementSource,
  attachedDocsTag,
  clampBoxToPage,
  historyEntry,
  imageFailureUserText,
  joinDocumentTexts,
  latestAttachedDoc,
  pageStoryLine,
  parseAttachedDocs,
  parseDocIds,
  parsePendingProposals,
  parseReplaceTextBody,
  previewBackground,
  refersToDocument,
  withStagedOutcome,
  zIndexForAdd,
  type AttachedDoc,
} from '../../lib/magazineV2/studioRequests.js';
import type { JobPayloads } from '../../lib/magazineV2/jobs.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Doc = { _id: string; [k: string]: any };
type StructResult = { status: number; error?: string; pages?: any[] };
/** Publish either fails with a reason or reports the snapshot it wrote. */
type PublishResult =
  | { status: number; error: string; reason?: string; pageNumbers?: number[] }
  | { status: 200; publishedIssueId: string; version: number };

function project(doc: Doc) {
  const { _id, ...rest } = doc;
  return { id: _id, ...rest };
}

const router = Router();

// ── Async error safety ────────────────────────────────────────────────────────
// Express 4 IGNORES a rejected promise returned by an async handler, so an
// `await db…` that throws never reaches the error middleware (index.ts) — the
// request just hangs until the client times out (audit H3). Patch this router's
// verb methods ONCE so every handler registered below has its rejections
// forwarded to next(err); the route definitions stay plain `async (req,res)=>{…}`.
// Wrapping sync middleware (e.g. rateLimit) is harmless: a non-promise return
// resolves with nothing to catch.
const forwardAsyncErrors =
  (h: RequestHandler): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(h(req, res, next)).catch(next);
for (const verb of ['get', 'post', 'put', 'patch', 'delete'] as const) {
  const original = router[verb].bind(router) as (path: string, ...handlers: RequestHandler[]) => Router;
  (router as unknown as Record<string, unknown>)[verb] = (path: string, ...handlers: RequestHandler[]) =>
    original(path, ...handlers.map(forwardAsyncErrors));
}

// ── Gates: feature flag → signed-in staff → write rate limit ──────────────────
router.use((_req, res, next) => {
  if (!MAGAZINE_V2_ENABLED) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});
router.use(attachAccount);
/**
 * Staff, AND the Magazine Builder verb for what they are doing.
 *
 * `isAdmin` alone was the whole gate until now — magazines had no permission in
 * the catalogue at all, so every staff member could build, edit, delete and share
 * an edition regardless of role. (Open High in
 * docs/RBAC-STAFF-CAMPAIGN-ENGINE-REVIEW.md.)
 *
 * Route → verb. Most writes here are EDITS of an existing issue; the exceptions are
 * spelled out below, and the per-issue ownership check (`roleOnMagazine`) still
 * runs underneath — this decides whether the role may touch magazines at all, not
 * which magazines.
 *
 *   create — every route that brings a NEW magazine into existence. This used to
 *            match only `POST /issues`, a route that does not exist: the real ones
 *            are /blank, /prepare, /generate, /upload and /:id/reuse, so all five
 *            were checked as `edit` and a role without `magazine.create` could
 *            create magazines freely.
 *   delete — deleting the MAGAZINE. Deleting an element, a page, a chat thread or
 *            a collaborator is an edit of the magazine, and used to need
 *            `magazine.delete` purely because it travels as an HTTP DELETE — so a
 *            view+edit role could not remove an element from its own page.
 */
const CREATE_ROUTE = /^\/issues(?:\/(?:blank|prepare|generate|upload)|\/[^/]+\/reuse)?\/?$/;
const DELETE_ISSUE_ROUTE = /^\/issues\/[^/]+\/?$/;
router.use((req, res, next) => {
  if (!isAdmin(req.account)) {
    res.status(403).json({ error: 'Staff access required.' });
    return;
  }
  const path = req.url.split('?')[0]!;
  const verb =
    req.method === 'GET' ? 'view'
    : req.method === 'POST' && CREATE_ROUTE.test(path) ? 'create'
    : req.method === 'DELETE' && DELETE_ISSUE_ROUTE.test(path) ? 'delete'
    : 'edit';
  if (!can(req.account, 'magazine', verb)) {
    res.status(403).json({ error: `You do not have permission to ${verb} magazines.` });
    return;
  }
  next();
});
// Generous runaway-backstop for cheap, authenticated element/page writes — high
// enough not to bite an intensive editing session (drag/type bursts), low enough
// to stop a looping client. Expensive AI/upload endpoints get their own STRICTER
// limits when those phases land (import/generation/agent).
router.use(rateLimit('mag2-write', 300, 60_000));
// AI Activity: every model call made while serving a request here (studio chat,
// Fill/Adjust, read-layout, reference fill, image generation…) is metered as the
// Magazine Builder, against the caller and the magazine in the path.
router.use(magazineAiUsage);

// ── Per-issue serialization for structural ops ───────────────────────────────
// Structural reindexing is several writes; serialising per issue (single API
// process) prevents two concurrent owner ops from interleaving into duplicate /
// gapped page indexes.
const issueChains = new Map<string, Promise<void>>();
async function withIssueLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = issueChains.get(id) ?? Promise.resolve();
  let resolveNext!: () => void;
  const next = new Promise<void>((r) => (resolveNext = r));
  const chained = prev.then(() => next);
  issueChains.set(id, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    resolveNext();
    if (issueChains.get(id) === chained) issueChains.delete(id);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────
async function loadIssue(id: string): Promise<Doc | null> {
  return (await db.collection(COL.magazines).findById(id)) as Doc | null;
}

async function pagesFor(magazineId: string): Promise<Doc[]> {
  const pages = (await db.collection(COL.pages).find({ magazineId })) as Doc[];
  return pages.sort((a, b) => (a.index as number) - (b.index as number));
}

/**
 * The pages of a magazine WITHOUT their elements — everything `pageSummary`,
 * `visiblePages` and `needsRepublish` read, and nothing else.
 *
 * `pagesFor` loads each page's full `elements[]`, which is by far the heaviest
 * field in the system. Any caller that only wants counts, stamps and review flags
 * was therefore pulling megabytes across the wire to compute a `.length` — and the
 * worst of them was GET /issues/:id, the route the studio POLLS while a magazine
 * generates or a document is read. The list route already avoids this with a
 * `$group` rollup; this is the same idea for one magazine's rail.
 *
 * `aggregate` does NOT get the wrapper's implicit soft-delete filter, so the
 * `deletedAt: null` match is explicit — drop it and deleted pages come back.
 * Sorted in the query (the {magazineId, deletedAt, index} index serves it) rather
 * than in JS, since there is no longer a reason to hold the whole list to sort it.
 */
async function pageSummariesFor(magazineId: string): Promise<Doc[]> {
  return (await db.collection(COL.pages).aggregate([
    { $match: { magazineId, deletedAt: null } },
    {
      $project: {
        index: 1,
        width: 1,
        height: 1,
        status: 1,
        rev: 1,
        selectedForPublish: 1,
        // needsRepublish / editedSincePublish compare this against publishedAt.
        updatedAt: 1,
        review: 1,
        reviewRound: 1,
        approvedAtRev: 1,
        submitNote: 1,
        reviewNote: 1,
        submittedBy: 1,
        submittedAt: 1,
        // Why a page failed to build, and what an extraction could not keep editable —
        // the rail and The Stable Hand report these instead of a generic sentence.
        error: 1,
        notice: 1,
        copiedFrom: 1,
        // The ONE thing anybody wanted the elements for. `$isArray` rather than a
        // bare `$size` because `$size` throws on a non-array, which would fail the
        // whole read for one malformed page — the JS it replaces just returned 0.
        elementCount: { $cond: [{ $isArray: '$elements' }, { $size: '$elements' }, 0] },
      },
    },
    { $sort: { index: 1 } },
  ])) as Doc[];
}

async function pageById(pageId: string): Promise<Doc | null> {
  return (await db.collection(COL.pages).findById(pageId)) as Doc | null;
}

function pageDims(p: Doc): { width: number; height: number } {
  return { width: Number(p.width) || PAGE_W, height: Number(p.height) || PAGE_H };
}

/**
 * Write a new page order two-phase (park all at a high offset, then land each at
 * its final 0..n-1 index) so it's safe even if a unique {magazineId,index} index
 * is added later. Callers run this inside withIssueLock so it can't interleave.
 *
 * Every structural op (insert blank, duplicate, delete, reorder) lands here, which
 * is why the folio repair lives here too: a generated page's printed page number
 * is an element, so moving the page would otherwise leave it printing its old
 * number. See lib/magazineV2/renumberFolios.ts. The contents page's entry numbers
 * ("04 — Bloodlines") are repaired right after, from the same order; `previousIds`
 * (the order before this op) lets an entry keep its page when two pages share a
 * headline. That repair never throws, so it can never fail the op.
 */
async function writeOrder(orderedIds: string[], previousIds?: string[]): Promise<void> {
  const OFFSET = 1_000_000;
  for (let i = 0; i < orderedIds.length; i++) {
    await db.collection(COL.pages).updateOne(orderedIds[i]!, { index: OFFSET + i });
  }
  for (let i = 0; i < orderedIds.length; i++) {
    await db.collection(COL.pages).updateOne(orderedIds[i]!, { index: i });
  }
  await renumberFolios(orderedIds);
  await syncContentsNumbers(orderedIds, previousIds ? { previousIds } : {});
}

function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'issue'
  );
}
async function uniqueSlug(title: string): Promise<string> {
  const base = slugify(title);
  // Only load slugs that could collide with `base` (exactly `base` or `base-N`)
  // instead of every issue in the library — a prefix-anchored regex a slug index
  // can serve, rather than a full-collection scan on every issue create.
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rows = (await db.collection(COL.magazines).find({ slug: { $regex: `^${escaped}(-[0-9]+)?$` } })) as Doc[];
  const taken = new Set(rows.map((d) => String(d.slug)));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 9999; n++) {
    const s = `${base}-${n}`;
    if (!taken.has(s)) return s;
  }
  return `${base}-${Date.now()}`;
}

/**
 * `pages` is optional and only feeds `needsRepublish`, which cannot be answered
 * without them — a page's own `updatedAt` is what moves on an element write. Callers
 * that already have the pages pass them; the rest report `false`, and the client
 * layers its own "I have edited since I loaded this" on top so the studio reacts
 * immediately rather than waiting for a refetch.
 */
function withViewer(doc: Doc, uid: string, pages?: Doc[]) {
  const role = roleOnMagazine(doc, uid);
  const out = project(doc) as Record<string, unknown>;
  // Pending shares are the owner's business (addresses of people not on the team
  // yet); a collaborator has no use for them and no right to the list.
  if (!isOwner(role)) delete out.pendingCollaborators;
  return {
    ...out,
    myRole: role,
    myEditablePageIds: editablePageIds(doc, uid),
    needsRepublish: pages ? needsRepublish(doc, pages) : false,
  };
}

/** The pages a user may SEE, in this share-only model: the owner and 'all'-scoped
 *  collaborators see every page; a page-scoped collaborator sees ONLY their assigned
 *  pages. View scope == edit scope here, so this mirrors editablePageIds. */
function visiblePages(doc: Doc, uid: string, pages: Doc[]): Doc[] {
  const ids = editablePageIds(doc, uid);
  if (ids === 'all') return pages;
  const set = new Set(ids.map(String));
  return pages.filter((p) => set.has(String(p._id)));
}

/**
 * Remove a deleted page's id from every collaborator's `pageIds`, returning the new
 * collaborator array — or null when nothing referenced it (so we skip the write).
 * A collaborator scoped to `'all'` is untouched: 'all' is not a list of ids.
 */
function pruneDeletedPageId(issue: Doc, pageId: string): V2Collaborator[] | null {
  const current = collaboratorsOf(issue);
  let touched = false;
  const next = current.map((c) => {
    if (c.pageIds === 'all' || !Array.isArray(c.pageIds)) return c;
    if (!c.pageIds.some((id) => String(id) === String(pageId))) return c;
    touched = true;
    return { ...c, pageIds: c.pageIds.filter((id) => String(id) !== String(pageId)) };
  });
  return touched ? next : null;
}

// NOTE: there used to be a `refuseIfDraftClosed` here, guarding six content doors so
// a published magazine could not change without an explicit revision. The immutable
// v1/v2 edition model it served was DROPPED (2026-08-11): a published magazine is
// freely editable, and the resulting divergence from the live edition is reported as
// `needs_republish` rather than prevented. The guard is gone rather than stubbed —
// a function that always returns false is a trap for whoever reads it next.

/** Guard structural ops while a worker is digitising/generating the issue. */
function isBusy(issue: Doc): boolean {
  return issue.status === 'processing' || issue.status === 'uploading';
}

async function blankPage(magazineId: string): Promise<string> {
  const now = new Date().toISOString();
  return db.collection(COL.pages).insertOne({
    magazineId,
    index: 0,
    width: PAGE_W,
    height: PAGE_H,
    background: { type: 'color', value: '#ffffff' },
    elements: [],
    status: 'reviewed',
    selectedForPublish: true,
    rev: 0,
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * `issue` is optional and only affects `editedSincePublish` — pass it wherever the
 * caller already has the magazine, so the page rail can mark what a republish would
 * change. Omitting it reports false rather than guessing.
 */
function pageSummary(p: Doc, issue?: Doc) {
  return {
    id: p._id,
    index: p.index,
    width: p.width,
    height: p.height,
    status: p.status,
    rev: p.rev ?? 0,
    selectedForPublish: p.selectedForPublish !== false,
    // Either shape works: a full page document (elements loaded) or a projected
    // summary from pageSummariesFor, which counts them in the query instead.
    elementCount: typeof p.elementCount === 'number' ? p.elementCount : Array.isArray(p.elements) ? p.elements.length : 0,
    /** Touched since the live edition was frozen, so a republish would change it. */
    editedSincePublish: issue ? pageEditedSincePublish(issue, p) : false,
    // The review axis, always resolved through the accessors so a page that
    // predates the submissions flow reports 'in_progress' rather than undefined.
    review: reviewOf(p),
    reviewRound: reviewRoundOf(p),
    approvalStale: isApprovalStale(p),
    // The two notes stay SEPARATE all the way to the client: `submitNote` is the
    // collaborator's, `reviewNote` is the owner's. One field would have the resubmit's
    // "done" overwrite the owner's "fix the headline", and the board would then
    // attribute the wrong words to the wrong person.
    submitNote: typeof p.submitNote === 'string' ? p.submitNote : '',
    reviewNote: typeof p.reviewNote === 'string' ? p.reviewNote : '',
    // Ids, not names — the client already has collaborators[] to resolve them, and a
    // per-page user lookup would be N+1 on a route that returns every page.
    submittedBy: typeof p.submittedBy === 'string' ? p.submittedBy : null,
    submittedAt: typeof p.submittedAt === 'string' ? p.submittedAt : null,
    // A failed copy or extraction used to show only an icon, and only when no thumbnail
    // was cached; the operator could say no more than "could not be rebuilt" (C25).
    error: typeof p.error === 'string' ? p.error : '',
    // '' | 'scanned' | 'no-text': the page's words are part of a picture (worker, C33).
    notice: p.notice === 'scanned' || p.notice === 'no-text' ? p.notice : '',
    // Which attached document page this one was copied from, when it was.
    copiedFrom:
      p.copiedFrom && typeof p.copiedFrom === 'object' && typeof p.copiedFrom.docId === 'string'
        ? { docId: String(p.copiedFrom.docId), sourcePage: Number(p.copiedFrom.sourcePage) || 1 }
        : null,
  };
}

// ── Issue lifecycle ─────────────────────────────────────────────────────────

/** The later of two ISO-8601 stamps, tolerating either being absent. Every stamp
 *  in this collection is written with `toISOString()` — fixed width, always UTC —
 *  so a lexical compare is a chronological one, no parsing needed. */
function maxIso(a: string, b: string): string {
  return a > b ? a : b;
}

// list — SHARE-ONLY: a magazine is listed only for its owner and the staff it's
// shared with (roleOnMagazine != null). Editing is further gated per-page by the
// collaborator's assignment; `myRole` + `ownerName` tell the client its rights.
router.get('/issues', async (req, res) => {
  const uid = req.account!.id;
  // Safety net for shares made before this person was on the team. The eager
  // claim runs when an invite is redeemed or a role is granted; this catches any
  // other way someone became staff (a script, a role granted before this code
  // shipped). One indexed lookup on their own address; never throws.
  await claimPendingShares({ id: uid, email: req.account!.email, name: req.account!.name });
  // THE ACCESS RULE IS THE QUERY, not a filter after the fact.
  //
  // This used to be a bare `find()` — every magazine ever created, loaded into the
  // API and then filtered down to the caller's in JS. Nobody noticed because the
  // answer was right; what was wrong was the cost, and it grows with the whole
  // library rather than with one person's share of it. Each of those documents now
  // also carries `genPlanPages` and `genTheme`, so a staff member opening their
  // library was pulling every generation plan in the system across the wire.
  //
  // `$or` on owner OR collaborator membership is exactly `roleOnMagazine(d, uid)
  // !== null`, so the two cannot disagree — and MongoDB can serve each branch from
  // its own index (see ensureIndexes). 'preparing' is excluded here too: it is a
  // placeholder waiting for its documents, not a magazine, and showing it would put
  // a permanent "New magazine" row in the list of anyone who abandoned an upload.
  const mine = (await db.collection(COL.magazines).find({
    $or: [{ ownerId: uid }, { 'collaborators.userId': uid }],
    status: { $ne: 'preparing' },
  })) as Doc[];
  // Page counts in ONE aggregation, SCOPED to the magazines just loaded. Previously
  // this was an N+1 that called pagesFor() per issue — each loading every page's
  // FULL elements array from Mongo just to read .length. Collapsing it to a $group
  // fixed that, but the $match still covered the entire pages collection, so a
  // library load rolled up every page of every magazine in the system to use a
  // handful of the rows. aggregate() doesn't auto-filter soft-deletes, so
  // deletedAt: null is explicit, mirroring find().
  //
  // The same rollup also carries the newest page `updatedAt`, because the
  // magazine's own stamp is NOT a record of editing: writing an element bumps the
  // page and leaves the magazine untouched (see the element CRUD below). Read
  // alone it would tell a user who spent an hour rewriting copy that they last
  // touched the issue three days ago. `lib/magazineV2/review.ts` already has to
  // take the max of both for exactly this reason; this is the same fact, computed
  // in the query rather than by loading every page.
  const ids = mine.map((d) => String(d._id));
  const countRows = ids.length === 0 ? [] : ((await db.collection(COL.pages).aggregate([
    { $match: { magazineId: { $in: ids }, deletedAt: null } },
    { $group: { _id: '$magazineId', count: { $sum: 1 }, lastPageAt: { $max: '$updatedAt' } } },
  ])) as Doc[]);
  const countByMag = new Map<string, number>(countRows.map((r) => [String(r._id), Number(r.count) || 0]));
  const lastPageAtByMag = new Map<string, string>(
    countRows.map((r) => [String(r._id), typeof r.lastPageAt === 'string' ? r.lastPageAt : '']),
  );
  const rows = mine
    .map((d) => ({
      id: d._id,
      title: d.title,
      slug: d.slug,
      status: d.status,
      origin: d.origin,
      coverImage: d.coverImage ?? '',
      pageCount: countByMag.get(d._id) ?? 0,
      myRole: roleOnMagazine(d, uid),
      ownerName: d.ownerName ?? '',
      publishedIssueId: d.publishedIssueId ?? null,
      createdAt: d.createdAt ?? '',
      // ISO-8601 UTC strings compare correctly as strings, which is what makes a
      // plain max honest here and what the sort below already assumes.
      updatedAt: maxIso(String(d.updatedAt ?? ''), lastPageAtByMag.get(d._id) ?? ''),
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  res.json(rows);
});

// create a blank scratch issue with one blank page
router.post('/issues/blank', async (req, res) => {
  const uid = req.account!.id;
  const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim() : 'Untitled issue';
  const now = new Date().toISOString();
  const id = await db.collection(COL.magazines).insertOne({
    title,
    slug: await uniqueSlug(title),
    status: 'draft',
    origin: 'scratch',
    coverImage: '',
    pagesProcessed: 0,
    pagesTotal: 1,
    ownerId: uid,
    ownerName: req.account!.name,
    collaborators: [],
    publishedIssueIds: [],
    schemaVersion: 2,
    createdAt: now,
    updatedAt: now,
  });
  await blankPage(id);
  const created = await loadIssue(id);
  if (!created) {
    res.status(500).json({ error: 'Failed to create issue' });
    return;
  }
  res.status(201).json({ issue: withViewer(created, uid), pages: (await pagesFor(id)).map((p) => pageSummary(p, created)) });
});

/**
 * Strip one element down to its DESIGN so it can seed a reusable template.
 *
 * Kept: geometry, z-order, rotation, and every styling choice (font, size, weight,
 * colour, alignment, fit, focal point) — that IS the template. Cleared: anything
 * authored — copy, photos, QR targets — so no content from the source issue leaks
 * into the new magazine.
 *
 * Decorative elements (shape, icon) survive INTACT: rules, panels, scrims and
 * glyphs carry no editorial content and are part of the design language. An empty
 * text/image/qr element still renders nothing on the public viewer, so a shell can
 * never publish placeholder junk; the EDITOR marks the empty slots so they can be
 * found and filled (see EditorCanvas).
 */
function templatizeElement(e: MagazineElement): MagazineElement {
  const out: MagazineElement = { ...e, id: undefined as unknown as string };
  if (out.text) out.text = { ...out.text, content: '' };
  if (out.image) out.image = { ...out.image, url: '', assetId: '', alt: '' };
  if (out.qr) out.qr = { ...out.qr, url: '' };
  return out;
}

/**
 * Reuse an existing magazine's LAYOUT as a brand-new magazine of your own.
 *
 * Share-only: you may reuse a magazine's layout ONLY if it's shared with you
 * (owner or collaborator). The copy is owned by the caller and the source is never
 * touched; content is stripped by templatizeElement, so this shares design only,
 * not editorial work — but the design/structure/page-count is still access-gated so
 * an unshared magazine can't be probed or cloned by id.
 */
router.post('/issues/:id/reuse', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const src = await loadIssue(String(req.params.id));
  if (!src || !roleOnMagazine(src, uid)) {
    res.status(404).json({ error: 'Magazine not found' });
    return;
  }
  if (isBusy(src)) {
    res.status(409).json({ error: 'That magazine is still being built — try again once it finishes.' });
    return;
  }
  const srcPages = await pagesFor(src._id);
  if (srcPages.length === 0) {
    res.status(409).json({ error: 'That magazine has no pages to reuse.' });
    return;
  }
  const requested = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const title = (requested || `${String(src.title ?? 'Untitled')} (template)`).slice(0, 200);
  const now = new Date().toISOString();
  const id = await db.collection(COL.magazines).insertOne({
    title,
    slug: await uniqueSlug(title),
    status: 'draft',
    origin: 'scratch',
    coverImage: '', // the source cover is a photo — content, so not carried over
    pagesProcessed: srcPages.length,
    pagesTotal: srcPages.length,
    ownerId: uid,
    ownerName: req.account!.name,
    collaborators: [],
    publishedIssueIds: [],
    // Provenance: which layout this shell came from (handy for debugging, and it
    // keeps the relationship discoverable without coupling the two documents).
    reusedFromId: src._id,
    schemaVersion: 2,
    createdAt: now,
    updatedAt: now,
  });
  for (const p of srcPages) {
    const dims = pageDims(p);
    // normalizeElements assigns fresh ids and RE-VALIDATES every box, exactly as
    // the page-duplicate path does — a stripped element still goes through the
    // same write guardrails as any other.
    const elements = normalizeElements((Array.isArray(p.elements) ? p.elements : []).map(templatizeElement), dims);
    await db.collection(COL.pages).insertOne({
      magazineId: id,
      index: p.index,
      width: dims.width,
      height: dims.height,
      // A background PHOTO is content; keep only a colour field.
      background: p.background?.type === 'color' ? p.background : { type: 'color', value: '#ffffff' },
      elements,
      status: 'reviewed',
      selectedForPublish: p.selectedForPublish !== false,
      rev: 0,
      createdAt: now,
      updatedAt: now,
    });
  }
  const created = await loadIssue(id);
  if (!created) {
    res.status(500).json({ error: 'Failed to create the magazine' });
    return;
  }
  res.status(201).json({ issue: withViewer(created, uid), pages: (await pagesFor(id)).map((p) => pageSummary(p, created)) });
});

/**
 * Everything that happens AFTER an issue exists and is marked processing: its
 * birth thread, and the background work that will build it.
 *
 * Extracted because there are now two ways in — a brand-new issue, and a PREPARED
 * one the client created first so it could upload documents against it. Two copies
 * of this would drift, and the way they would drift is the worst available: one
 * path enqueuing reads without the continuation, or without the issueId the
 * watchdog needs, and generation silently never starting.
 */
async function startGeneration(
  issueId: string,
  ctx: {
    uid: string;
    req: Request;
    prompt: string;
    pageCount?: number;
    docIds: string[];
    sourceText: string;
  },
): Promise<void> {
  const { uid, req, prompt, pageCount, docIds, sourceText } = ctx;
  const now = new Date().toISOString();
  // THE BIRTH THREAD (user direction 2026-08-17): the very first prompt IS the
  // first message of the magazine's conversation. The planner's read-back and
  // the completion note land here as assistant turns, so the user can reply and
  // continue the same conversation in the studio. Best-effort — a thread hiccup
  // must never block generation.
  let threadId: string | undefined;
  try {
    const firstMsg = prompt || 'Build a magazine from the attached document.';
    const tid = await db.collection(COL.threads).insertOne({
      magazineId: issueId,
      userId: uid,
      userName: req.account!.name || req.account!.email || 'Someone',
      title: titleFromMessage(firstMsg),
      startedOnPageId: null,
      startedOnPageIndex: 0,
      lastMessageAt: now,
      messageCount: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    threadId = String(tid);
    await db.collection(COL.chat).insertOne({
      threadId,
      userId: uid,
      magazineId: issueId,
      pageId: null,
      pageIndex: 0,
      role: 'user',
      content: firstMsg.slice(0, 8000),
      deletedAt: null,
      createdAt: now,
    });
  } catch (err) {
    console.warn('[magazineV2] birth thread failed (generation proceeds):', err instanceof Error ? err.message : err);
  }
  // Hand off to the worker: generation (per-page LLM + image calls) is slow, so
  // it runs out-of-process. The client polls the issue status until it settles.
  // CHAINED, NOT AWAITED. With documents attached, the reads run first and
  // generation is enqueued by whichever read finishes last. A generateIssue
  // handler that waited for its documents would wait on jobs that can never be
  // claimed — the worker takes one at a time — so this must never become an await.
  //
  // EVERY read carries the continuation, and chainIfReady() decides: it fires only
  // once every document has settled, and claims the right to enqueue with a
  // compare-and-set so two reads finishing together cannot build the issue twice.
  // Handing the continuation to just the first document would have started
  // generation while the others were still unread — the issue built from one
  // attachment, silently.
  if (docIds.length > 0) {
    const onDone = {
      type: 'generateIssue' as const,
      payload: { issueId, prompt, pageCount, docIds, sourceText, threadId },
    };
    // `issueId` is what makes these reads visible to the stuck-issue watchdog. The
    // issue is already 'processing' and no other job is queued against it, so
    // without it healStuckIssue saw an issue with no live job and failed it twenty
    // seconds later — while the worker was still reading.
    for (const docId of docIds) await enqueueJob('readSourceDoc', { docId, issueId, onDone });
  } else {
    await enqueueJob('generateIssue', { issueId, prompt, pageCount, sourceText, threadId });
  }
}

// Reserve an issue to attach documents to, BEFORE anything is generated.
//
// WHY THIS EXISTS. The old flow read every attachment through the API and only
// then created the issue, so the user watched a spinner for as long as the read
// took — which is exactly why the reads were capped at six pages. Now there is no
// cap, so a read can take minutes and that shape is impossible: the browser has to
// be able to leave.
//
// Reversing the order is what frees it. An issue exists first, its documents are
// uploaded straight to S3 against it, and the studio opens immediately while the
// worker reads. The issue is created 'preparing', which is deliberately NOT
// 'processing': nothing is queued for it yet, so the stuck-issue watchdog must not
// see it as work that has stalled.
router.post('/issues/prepare', rateLimit('mag2-generate', 20, 60_000), async (req, res) => {
  const uid = req.account!.id;
  if (!isAgentConfigured()) {
    res.status(503).json({ error: 'AI is not configured on this server.' });
    return;
  }
  // Clear this user's abandoned attempts first. A prepared issue whose browser
  // closed before generating is a row nobody will ever finish, and reaping here —
  // rather than on a timer or a list read — means the cleanup runs exactly when
  // somebody starts another one, costs one query, and can only ever touch its own
  // owner's rows.
  await reapPreparedIssues(uid);

  const now = new Date().toISOString();
  const id = await db.collection(COL.magazines).insertOne({
    title: 'New magazine',
    slug: await uniqueSlug('issue'),
    status: 'preparing',
    origin: 'scratch',
    coverImage: '',
    pagesProcessed: 0,
    pagesTotal: 0,
    stage: 'Waiting for your documents',
    ownerId: uid,
    ownerName: req.account!.name,
    collaborators: [],
    publishedIssueIds: [],
    schemaVersion: 2,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  });
  res.status(201).json({ issue: { id } });
});

/** How long a prepared-but-never-generated issue is kept before it is reaped. Long
 *  enough to survive a slow upload of a very large file, short enough that an
 *  abandoned attempt does not linger. */
const PREPARED_TTL_MS = 6 * 60 * 60_000;

/**
 * Soft-delete this owner's prepared issues that were never generated.
 *
 * Scoped to `status: 'preparing'`, which only ever means "created to receive
 * documents, generation not yet started" — the generate route moves it off that
 * status as its first act, so a live generation can never match. Soft delete, like
 * everything else here, so a mistake is recoverable.
 */
async function reapPreparedIssues(ownerId: string): Promise<void> {
  try {
    const rows = (await db.collection(COL.magazines).find({ ownerId: String(ownerId), status: 'preparing' })) as Doc[];
    const cutoff = Date.now() - PREPARED_TTL_MS;
    for (const row of rows) {
      const at = Date.parse(String(row.createdAt ?? ''));
      if (!Number.isFinite(at) || at > cutoff) continue;
      await db.collection(COL.magazines).deleteOne(String(row._id));
      console.log(`[magazineV2] reaped abandoned prepared issue ${row._id}`);
    }
  } catch (err) {
    // Housekeeping must never fail the request that triggered it.
    console.warn('[magazineV2] reaping prepared issues failed:', err instanceof Error ? err.message : err);
  }
}

// Build with AI — create a 'processing' issue and generate pages in the
// background (LLM art-director → curated templates). Client polls GET /issues/:id
// until status flips to 'ready'/'failed'. Tighter rate limit (AI is expensive).
router.post('/issues/generate', rateLimit('mag2-generate', 10, 60_000), async (req, res) => {
  const uid = req.account!.id;
  if (!isAgentConfigured()) {
    res.status(503).json({ error: 'AI is not configured on this server.' });
    return;
  }
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  // Stored source documents to build FROM — the real path. Cited by id, so the
  // issue can re-read them for every later pass (more pages, a fill, a re-run).
  const docIds = (Array.isArray(req.body?.docIds) ? req.body.docIds : [])
    .filter((d: unknown): d is string => typeof d === 'string' && d.length > 0)
    .slice(0, 20);
  // LEGACY: document text posted inline by the older client. Kept working for one
  // release. It cannot be re-read, which is the whole reason docIds exist.
  const sourceText = typeof req.body?.sourceText === 'string' ? req.body.sourceText.slice(0, 60_000) : '';
  if (!prompt && !sourceText.trim() && docIds.length === 0) {
    res.status(400).json({ error: 'Describe the magazine you want, or attach a document to build from.' });
    return;
  }
  const pc = Number(req.body?.pageCount);
  const pageCount = Number.isInteger(pc) && pc >= 3 && pc <= 16 ? pc : undefined;
  const now = new Date().toISOString();

  // ADOPT a prepared issue when the client made one (POST /issues/prepare) so it
  // could upload documents against it before generating. Compare-and-set from
  // 'preparing', which is what makes this safe to expose: the status can only be
  // claimed once, so a double-submitted form generates one issue and the second
  // request is told the issue is gone rather than quietly building a duplicate.
  const prepared = typeof req.body?.issueId === 'string' ? req.body.issueId.trim() : '';
  if (prepared) {
    const existing = await loadIssue(prepared);
    if (!existing || roleOnMagazine(existing, uid) !== 'owner') {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const claimed = await db.collection(COL.magazines).updateOneIf(
      String(existing._id),
      { status: 'preparing' },
      { title: 'Generating…', status: 'processing', stage: 'Designing the issue', pagesTotal: pageCount ?? 8, updatedAt: now },
    );
    if (!claimed) {
      res.status(409).json({ error: 'That magazine has already started generating.' });
      return;
    }
    await startGeneration(String(existing._id), { uid, req, prompt, pageCount, docIds, sourceText });
    const adopted = await loadIssue(String(existing._id));
    res.status(202).json({ issue: adopted ? withViewer(adopted, uid) : { id: existing._id } });
    return;
  }

  const id = await db.collection(COL.magazines).insertOne({
    title: 'Generating…',
    slug: await uniqueSlug('issue'),
    status: 'processing',
    origin: 'scratch',
    coverImage: '',
    pagesProcessed: 0,
    pagesTotal: pageCount ?? 8,
    stage: 'Designing the issue',
    ownerId: uid,
    ownerName: req.account!.name,
    collaborators: [],
    publishedIssueIds: [],
    schemaVersion: 2,
    createdAt: now,
    updatedAt: now,
  });
  await startGeneration(id, { uid, req, prompt, pageCount, docIds, sourceText });
  const created = await loadIssue(id);
  res.status(202).json({ issue: created ? withViewer(created, uid) : { id } });
});

// ── PDF import lifecycle (upload → confirm → background extraction) ──────────
// Upload bytes go browser→S3 directly via a presigned PUT (never through the
// API), matching campaign-hq. confirm-upload verifies the object landed
// (headObject — never trusts the client's size/type) and enqueues extraction on
// the worker; the client polls GET /issues/:id exactly like generation.

// create an 'uploading' issue + return a presigned S3 PUT for its source PDF
router.post('/issues/upload', async (req, res) => {
  const uid = req.account!.id;
  if (!storage.isConfigured()) {
    res.status(501).json({ error: 'File storage is not configured on this server.' });
    return;
  }
  const filename = typeof req.body?.filename === 'string' ? req.body.filename.trim() : '';
  const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.trim() : '';
  const size = Number(req.body?.size);
  if (!ALLOWED_SOURCE_MIME.has(contentType)) {
    res.status(415).json({ error: 'Only PDF, Word (.docx), JPEG or PNG files can be imported.' });
    return;
  }
  if (!Number.isFinite(size) || size <= 0 || size > MAX_SOURCE_BYTES) {
    res.status(413).json({ error: `The file must be under ${Math.round(MAX_SOURCE_BYTES / 1024 / 1024)} MB.` });
    return;
  }
  const baseTitle = (filename ? filename.replace(/\.[^.]+$/, '') : '').trim().slice(0, 120) || 'Untitled issue';
  const now = new Date().toISOString();
  const id = await db.collection(COL.magazines).insertOne({
    title: baseTitle,
    slug: await uniqueSlug(baseTitle),
    status: 'uploading',
    origin: 'upload',
    coverImage: '',
    pagesProcessed: 0,
    pagesTotal: 0,
    ownerId: uid,
    ownerName: req.account!.name,
    collaborators: [],
    publishedIssueIds: [],
    schemaVersion: 2,
    createdAt: now,
    updatedAt: now,
  });
  // Key extension follows the mime so the worker can tell PDF/DOCX/image apart.
  // Persist the key up front so confirm-upload reads it back (never reconstructs
  // a hardcoded 'source.pdf', which broke DOCX/image imports).
  //
  // Under `public/` like every other upload in the product — one prefix, no
  // per-path exceptions. Note what that means here: the imported source file is
  // readable by anyone with its URL, where previously only this API could fetch it.
  const key = `${storage.PUBLIC_PREFIX}magazinesV2/${id}/source.${sourceExtForMime(contentType)}`;
  await db.collection(COL.magazines).updateOne(id, {
    sourceFile: { key, url: '', originalName: filename.slice(0, 200), mimeType: contentType, size: 0, pageCount: 0 },
    updatedAt: now,
  });
  const uploadUrl = await storage.presignPutUrl({ key, contentType, expiresIn: 300 });
  const created = await loadIssue(id);
  res.status(201).json({ issue: created ? withViewer(created, uid) : { id }, uploadUrl, key });
});

// confirm the PUT landed → verify via headObject → enqueue extraction (owner)
router.post('/issues/:id/confirm-upload', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can do this.' });
    return;
  }
  // Confirming an upload enqueues a FULL re-extraction, which rewrites every page —
  // the most sweeping content change in the system. It must not run behind a live
  // edition, and it must not run twice concurrently.
  if (isBusy(doc)) {
    res.status(409).json({ error: 'The magazine is already processing. Try again shortly.' });
    return;
  }
  // The key (with its correct extension) was persisted at /issues/upload — use
  // it rather than reconstructing 'source.pdf' (which mis-keyed DOCX/images).
  //
  // The fallback stays on the OLD un-prefixed key on purpose: it only ever fires
  // for issues created before the key was persisted, and those objects really are
  // at `magazinesV2/<id>/source.pdf`. Moving it to `public/` would point it at an
  // object that was never written there.
  const key = (doc.sourceFile as { key?: string } | undefined)?.key || `magazinesV2/${doc._id}/source.pdf`;
  let head: { contentLength: number; contentType: string };
  try {
    head = await storage.headObject(key); // never trust the client — read real size/type from S3
  } catch {
    res.status(400).json({ error: 'Upload not found — please try uploading again.' });
    return;
  }
  const originalName =
    typeof req.body?.originalName === 'string'
      ? req.body.originalName.slice(0, 200)
      : (doc.sourceFile as { originalName?: string } | undefined)?.originalName || '';
  const now = new Date().toISOString();
  await db.collection(COL.magazines).updateOne(doc._id, {
    sourceFile: { key, url: storage.publicUrl(key), originalName, mimeType: head.contentType || (doc.sourceFile as { mimeType?: string } | undefined)?.mimeType || 'application/pdf', size: head.contentLength, pageCount: 0 },
    status: 'processing',
    stage: 'Preparing to digitize',
    updatedAt: now,
  });
  await enqueueJob('processIssue', { issueId: doc._id });
  const fresh = await loadIssue(doc._id);
  res.status(202).json({ issue: fresh ? withViewer(fresh, uid) : { id: doc._id } });
});

// re-extract a single page (owner) — sets it 'pending' and enqueues processPage
router.post('/issues/:id/pages/:pageId/retry', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can retry a page.' });
    return;
  }
  const page = await pageById(req.params.pageId);
  if (!page || page.magazineId !== doc._id) {
    res.status(404).json({ error: 'Page not found' });
    return;
  }
  // A page copied from an attached PDF is retried by copying it again (the worker reads
  // copiedFrom), so it needs no source file of the magazine's own — an AI-built
  // magazine has none, and its failed copies used to be refused here.
  const src = doc.sourceFile as { key?: string } | undefined;
  const copied = page.copiedFrom as { docId?: unknown; sourcePage?: unknown } | null | undefined;
  const isCopy = !!copied && typeof copied.docId === 'string' && !!copied.docId && Number(copied.sourcePage) > 0;
  if (!src?.key && !isCopy) {
    res.status(400).json({ error: 'This issue has no source file to re-extract from.' });
    return;
  }
  if (!(await markPagePending(page))) {
    const fresh = await pageById(page._id);
    res.status(409).json({ error: 'This page changed since you loaded it.', page: fresh ? project(fresh) : null });
    return;
  }
  await enqueueJob('processPage', { issueId: doc._id, pageId: page._id, index: Number(page.index) || 0 });
  res.status(202).json({ ok: true });
});

/**
 * Mark a page 'pending' for a background rebuild (retry, copy a document page) AND
 * move its `rev`, compare-and-set on the rev it had.
 *
 * The rebuild replaces every element. With the rev left where it was, the editor's
 * copy of the page still held a valid rev, so an edit made while the job ran was
 * accepted and then silently wiped, and an edit made after it "succeeded" against
 * element ids that no longer existed (finding C25). Moving the rev here — and again
 * when the worker writes the new elements — turns both into the ordinary 409 the
 * editor already handles by adopting the fresh page.
 *
 * `rev: null` in the condition matches a page that has never had one (Mongo's null
 * matches a missing field), so an old page is not refused for lacking a counter.
 */
async function markPagePending(page: Doc): Promise<boolean> {
  const cur = typeof page.rev === 'number' && Number.isFinite(page.rev) ? page.rev : null;
  return db.collection(COL.pages).updateOneIf(page._id, { rev: cur }, {
    status: 'pending',
    error: '',
    rev: (cur ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  });
}

// list the issue's media library (extracted photos/graphics + stock/uploads)
router.get('/issues/:id/media', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  // Images only — uploaded DOCUMENTS (kind:'doc') live in the same collection but
  // surface through GET /uploads, not the image picker.
  //
  // kind:'reference' is excluded too, and that exclusion is a PROMISE: a layout
  // reference is somebody else's licensed page, uploaded so we could read its
  // structure. Offering it in the photo picker would invite the one thing
  // docs/MAGAZINE-V2-LAYOUT-FROM-REFERENCE.md says we never do — put their picture
  // in the client's magazine.
  //
  // The rule itself lives in media.ts. It used to be written out by hand here and at
  // two other sites, and the third (loadUserPhotoPool) had it wrong — a reference is
  // `source:'upload'`, so its `kind !== 'doc'` test let one through into the pool
  // generation places first. One predicate, so there is one place to be right.
  const assets = ((await db.collection(COL.media).find({ magazineId: doc._id })) as Doc[]).filter(
    (a) => isPlaceableMedia(a as { kind?: string; url?: string }),
  );
  res.json({
    assets: assets.map((a) => ({
      id: a._id,
      url: a.url,
      alt: a.alt,
      kind: a.kind,
      pageIndex: a.pageIndex,
      contentType: a.contentType,
      size: a.size,
      // Where it came from, in words ("from “Results.pdf”, page 2", "a chart drawn from
      // data"), so a picture lifted out of an attached document can be found by the
      // document it came from (finding C45). Charts say so, so the panel can offer an edit.
      source: typeof a.source === 'string' ? a.source : undefined,
      origin: mediaOrigin(a as Parameters<typeof mediaOrigin>[0]) || undefined,
      ...(typeof a.docName === 'string' ? { docName: a.docName, ...(typeof a.docPage === 'number' ? { docPage: a.docPage } : {}) } : {}),
      // The picture's own pixel size, when recorded — so a box can be made its shape.
      ...(plausibleSize(a.width, a.height) ? { width: Number(a.width), height: Number(a.height) } : {}),
      // A drawn chart's numbers, so it can be redrawn with one value changed in a later
      // session (magazine.editChart) without anyone re-typing the data.
      ...(a.source === 'chart' && a.chart && typeof a.chart === 'object' ? { chart: a.chart } : {}),
    })),
  });
});

// ── Document uploads (the magazine's browsable "Uploads" — PDFs/Word/text) ─────
// Stored in the same media collection as kind:'doc', carrying the extracted
// digest/text so a page can later be filled from an upload without re-reading it.
const ALLOWED_DOC_MIME = new Set<string>([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
]);
const MAX_DOC_BYTES = MAX_SOURCE_BYTES; // reuse the 150 MB source-file cap
function docExtFor(mime: string): string {
  switch (mime) {
    case 'application/pdf': return 'pdf';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return 'docx';
    case 'text/csv': return 'csv';
    case 'text/markdown': return 'md';
    case 'application/json': return 'json';
    default: return 'txt';
  }
}

// list the magazine's uploaded documents (kind:'doc'), newest first.
router.get('/issues/:id/uploads', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const docs = ((await db.collection(COL.media).find({ magazineId: doc._id })) as Doc[]).filter((a) => a.kind === 'doc');
  docs.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  // The page-by-page read of each chat attachment (its linked source document), which
  // GET /sources no longer lists separately: a scan has no browser text, and its read
  // pages are what make it usable.
  const linkedStatus = new Map<string, SourceDocStatus>();
  if (docs.some((a) => typeof a.sourceDocId === 'string' && a.sourceDocId)) {
    for (const s of await listSourceDocs(String(doc._id))) linkedStatus.set(String(s._id), s.status);
  }
  res.json({
    uploads: docs.map((a) => {
      const hasText = !!(a.sourceText && String(a.sourceText).trim());
      const linked = typeof a.sourceDocId === 'string' && a.sourceDocId ? a.sourceDocId : '';
      const status = linked ? linkedStatus.get(linked) : undefined;
      return {
        id: a._id,
        url: a.url,
        originalName: a.originalName ?? a.alt ?? 'document',
        contentType: a.contentType,
        size: a.size,
        hasText,
        // The source document registered over the same file for a page-by-page read
        // (a chat attachment): GET /sources leaves it out, and this row stands for both.
        ...(linked && status !== undefined ? { sourceDocId: linked } : {}),
        // Can pages be written from it: its own text, or its finished page-by-page read
        // (POST /pages/generate follows the link). `reading` while that read runs.
        readable: hasText || (status !== undefined && isReadable(status)),
        ...(status === 'queued' || status === 'reading' ? { reading: true } : {}),
        createdAt: a.createdAt,
      };
    }),
  });
});

// presign a direct-to-S3 PUT for a DOCUMENT the user is attaching (pdf/docx/text).
router.post('/issues/:id/uploads/upload-url', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!storage.isConfigured()) {
    res.status(503).json({ error: 'File storage is not configured on this server.' });
    return;
  }
  const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.trim() : '';
  const size = Number(req.body?.size);
  if (!ALLOWED_DOC_MIME.has(contentType)) {
    res.status(415).json({ error: 'Only PDF, Word, or text documents can be uploaded here.' });
    return;
  }
  if (!Number.isFinite(size) || size <= 0 || size > MAX_DOC_BYTES) {
    res.status(413).json({ error: `The document must be under ${Math.round(MAX_DOC_BYTES / 1024 / 1024)} MB.` });
    return;
  }
  const key = `public/magazinesV2/${doc._id}/media/${crypto.randomUUID()}.${docExtFor(contentType)}`;
  const uploadUrl = await storage.presignPutUrl({ key, contentType, expiresIn: 300 });
  res.json({ uploadUrl, key, contentType });
});

// confirm an uploaded document landed → verify from S3 → insert a kind:'doc'
// MediaAsset carrying its extracted digest/text (never trusts client size/type).
router.post('/issues/:id/uploads', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const key = typeof req.body?.key === 'string' ? req.body.key : '';
  if (!key.startsWith(`public/magazinesV2/${doc._id}/media/`)) {
    res.status(400).json({ error: 'Invalid upload key.' });
    return;
  }
  let head: { contentLength: number; contentType: string };
  try {
    head = await storage.headObject(key);
  } catch {
    res.status(400).json({ error: 'Upload not found — please try again.' });
    return;
  }
  if (!ALLOWED_DOC_MIME.has(head.contentType) || head.contentLength <= 0 || head.contentLength > MAX_DOC_BYTES) {
    res.status(413).json({ error: 'That upload is not an accepted document within the size limit.' });
    return;
  }
  const originalName = typeof req.body?.originalName === 'string' ? req.body.originalName.slice(0, 200) : 'document';
  const digest = typeof req.body?.digest === 'string' ? req.body.digest.slice(0, 4000) : '';
  const sourceText = typeof req.body?.sourceText === 'string' ? req.body.sourceText.slice(0, 80_000) : '';
  const url = storage.publicUrl(key);
  const now = new Date().toISOString();
  const assetId = await db.collection(COL.media).insertOne({
    magazineId: doc._id,
    pageIndex: null,
    key,
    url,
    contentType: head.contentType,
    size: head.contentLength,
    alt: originalName,
    originalName,
    digest,
    sourceText,
    kind: 'doc',
    source: 'upload',
    createdAt: now,
    updatedAt: now,
  });
  // A PDF's pictures are lifted into the media library in the background, each
  // labelled with the document and page it came from, so "use the horse photo from
  // page 2 of the PDF" can place the client's own picture instead of a stock one
  // (C45). Best-effort: the document is stored either way, and a failed enqueue only
  // means its pictures are not offered.
  let extractingPictures = false;
  if (head.contentType === 'application/pdf') {
    try {
      await enqueueJob('extractDocumentImages', { magazineId: String(doc._id), docId: String(assetId) });
      extractingPictures = true;
    } catch (err) {
      console.warn('[magazineV2] could not queue picture extraction for an upload:', err instanceof Error ? err.message : err);
    }
  }
  res.status(201).json({
    upload: { id: String(assetId), url, originalName, contentType: head.contentType, size: head.contentLength, hasText: !!sourceText.trim(), createdAt: now },
    ...(extractingPictures ? { extractingPictures: true } : {}),
  });
});

// fetch one uploaded document's stored text (for preview / fill-from-this).
router.get('/issues/:id/uploads/:uploadId', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  let asset: Doc | null = null;
  try {
    asset = (await db.collection(COL.media).findById(String(req.params.uploadId))) as Doc | null;
  } catch {
    asset = null;
  }
  if (!asset || String(asset.magazineId) !== String(doc._id) || asset.kind !== 'doc') {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({
    id: asset._id,
    originalName: asset.originalName ?? asset.alt ?? 'document',
    url: asset.url,
    contentType: asset.contentType,
    sourceText: asset.sourceText ?? '',
    digest: asset.digest ?? '',
  });
});

// ── Source documents (the AI's reading material) ─────────────────────────────
//
// Distinct from /uploads above, which is a browsable LIBRARY of files. A source
// document is something the AI reads: uploaded to S3, then read by the worker into
// chunk rows, then cited by id for the life of the issue. Nothing here waits on
// that read — the client polls GET /sources for status, which is what lets a
// 200-page scan be read at all.

// presign a direct-to-S3 PUT for a document the AI will read.
router.post('/issues/:id/sources/upload-url', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!storage.isConfigured()) {
    res.status(503).json({ error: 'File storage is not configured on this server.' });
    return;
  }
  const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.trim() : '';
  const size = Number(req.body?.size);
  if (!ALLOWED_DOC_MIME.has(contentType)) {
    res.status(415).json({ error: 'I can read PDFs, Word documents and text files.' });
    return;
  }
  if (!Number.isFinite(size) || size <= 0 || size > MAX_DOC_BYTES) {
    res.status(413).json({ error: `The document must be under ${Math.round(MAX_DOC_BYTES / 1024 / 1024)} MB.` });
    return;
  }
  const key = `public/magazinesV2/${doc._id}/sources/${crypto.randomUUID()}.${docExtFor(contentType)}`;
  const uploadUrl = await storage.presignPutUrl({ key, contentType, expiresIn: 300 });
  res.json({ uploadUrl, key, contentType });
});

// confirm an uploaded document landed → create the row → queue the read.
router.post('/issues/:id/sources', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const key = typeof req.body?.key === 'string' ? req.body.key : '';
  if (!key.startsWith(`public/magazinesV2/${doc._id}/sources/`)) {
    res.status(400).json({ error: 'Invalid upload key.' });
    return;
  }
  // Never trust the client's size/type — read them back off the stored object.
  let head: { contentLength: number; contentType: string };
  try {
    head = await storage.headObject(key);
  } catch {
    res.status(400).json({ error: 'Upload not found — please try again.' });
    return;
  }
  if (!ALLOWED_DOC_MIME.has(head.contentType) || head.contentLength <= 0 || head.contentLength > MAX_DOC_BYTES) {
    res.status(413).json({ error: 'That upload is not an accepted document within the size limit.' });
    return;
  }
  const originalName = typeof req.body?.originalName === 'string' ? req.body.originalName.slice(0, 200) : 'document';
  const docId = await createSourceDoc({
    magazineId: String(doc._id),
    ownerId: uid,
    originalName,
    contentType: head.contentType,
    size: head.contentLength,
    s3Key: key,
    url: storage.publicUrl(key),
  });
  // The read happens in the worker. The response returns immediately with a docId
  // the caller can poll and, later, cite — no request is held open on OCR.
  //
  // `defer` exists because a caller that is ABOUT TO GENERATE from this document
  // would otherwise get it read twice. The generate route enqueues a read per docId
  // — it has to, since that read carries the continuation that starts generation —
  // so an eager read here is a second job for the same document. Observed in
  // testing: two readSourceDoc jobs on one upload, the first reading it and the
  // second finding it already done.
  //
  // It worked, by luck of the queue's ordering. But once a read is batched the two
  // jobs interleave batches, and every batch re-downloads the file and re-opens the
  // PDF — so on a 500-page document that luck costs twice the S3 traffic for the
  // whole read. The client says which it means; eager stays the default, so a
  // document uploaded on its own is still read without being asked for.
  const defer = req.body?.defer === true;
  if (!defer) await enqueueJob('readSourceDoc', { docId });
  res.status(201).json({
    source: { id: docId, originalName, contentType: head.contentType, size: head.contentLength, status: 'queued' },
  });
});

// list this issue's source documents, with read status + coverage.
router.get('/issues/:id/sources', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  // A PDF attached in the chat is ALSO registered as a source document over the same
  // stored file (magazineDocs.registerAttachedDocument), so later turns can read it
  // page by page. That second row is an implementation detail of the attachment, not a
  // build source the user added: listed here it showed the same file twice in the
  // page pickers (which also list /uploads) and in the Sources panel. Its upload row
  // names it (sourceDocId), and the upload is the one shown.
  const linked = new Set(
    ((await db.collection(COL.media).find({ magazineId: doc._id })) as Doc[])
      .filter((m) => m.kind === 'doc' && typeof m.sourceDocId === 'string' && m.sourceDocId)
      .map((m) => String(m.sourceDocId)),
  );
  const docs = (await listSourceDocs(String(doc._id))).filter((d) => !linked.has(String(d._id)));
  res.json({
    sources: docs.map((d) => ({
      id: String(d._id),
      originalName: d.originalName,
      contentType: d.contentType,
      size: d.size,
      status: d.status,
      kind: d.kind,
      // Coverage is surfaced, not just logged. "We read 6 of 40 pages" used to be
      // computed and then thrown away, so a thin magazine looked like bad AI
      // rather than a partly-read document.
      coverage: d.coverage,
      // Progress DURING the read, not only after it. There is no page cap any more,
      // so a long document is legitimately still being read minutes later, and a
      // spinner with no numbers behind it is indistinguishable from a stall.
      pagesRead: d.coverage?.pagesRead ?? 0,
      pagesTotal: d.coverage?.pagesTotal ?? 0,
      // What the read is costing. Removing the caps removed an accidental spend
      // ceiling with them, so this is the number that keeps "no cap" a decision
      // somebody made rather than one nobody saw. See ReadEstimate.
      estimate: d.estimate ?? null,
      error: d.error,
      createdAt: d.createdAt,
    })),
  });
});

// presign a direct-to-S3 PUT for an image the caller wants to add to the library
// (cover image, inspector upload). Any magazine member may add media.
router.post('/issues/:id/media/upload-url', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!storage.isConfigured()) {
    res.status(503).json({ error: 'File storage is not configured on this server.' });
    return;
  }
  const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.trim() : '';
  const size = Number(req.body?.size);
  if (!ALLOWED_IMAGE_MIME.has(contentType)) {
    res.status(415).json({ error: 'Only PNG, JPEG, WebP, or GIF images can be uploaded.' });
    return;
  }
  if (!Number.isFinite(size) || size <= 0 || size > MAX_IMAGE_BYTES) {
    res.status(413).json({ error: `The image must be under ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB.` });
    return;
  }
  // Under `public/` so the bucket's public-read rule serves it directly.
  const key = `public/magazinesV2/${doc._id}/media/${crypto.randomUUID()}.${imageExtFor(contentType)}`;
  const uploadUrl = await storage.presignPutUrl({ key, contentType, expiresIn: 300 });
  res.json({ uploadUrl, key, contentType });
});

// confirm an uploaded image landed → verify real size/type from S3 → insert a
// MediaAsset (never trusts the client's declared size/type).
router.post('/issues/:id/media', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const key = typeof req.body?.key === 'string' ? req.body.key : '';
  if (!key.startsWith(`public/magazinesV2/${doc._id}/media/`)) {
    res.status(400).json({ error: 'Invalid upload key.' });
    return;
  }
  let head: { contentLength: number; contentType: string };
  try {
    head = await storage.headObject(key);
  } catch {
    res.status(400).json({ error: 'Upload not found — please try again.' });
    return;
  }
  if (!ALLOWED_IMAGE_MIME.has(head.contentType) || head.contentLength <= 0 || head.contentLength > MAX_IMAGE_BYTES) {
    res.status(413).json({ error: 'That upload is not an accepted image within the size limit.' });
    return;
  }
  const alt = typeof req.body?.alt === 'string' ? req.body.alt.slice(0, 300) : '';
  // 'reference' = a layout the AI reads but nobody may place (see GET /media). The
  // allow-list is explicit: any other value is a caller inventing a kind, and 'doc'
  // in particular would hide an image inside the documents library.
  const kind = req.body?.kind === 'reference' ? 'reference' : 'upload';
  const url = storage.publicUrl(key);
  // The picture's own pixel size, read off the stored file's first bytes (the browser's
  // measurement, sent as width/height, settles a quarter-turned photo and stands in when
  // the bytes cannot be read). It lets the assistant make a box exactly the picture's
  // shape instead of guessing — see media.imageDimensions.
  const dims = chooseImageSize(imageDimensions((await readObjectHead(key)) ?? Buffer.alloc(0)), { width: req.body?.width, height: req.body?.height });
  const now = new Date().toISOString();
  const assetId = await db.collection(COL.media).insertOne({
    magazineId: doc._id,
    pageIndex: null,
    key,
    url,
    contentType: head.contentType,
    size: head.contentLength,
    alt,
    kind,
    source: 'upload',
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    createdAt: now,
    updatedAt: now,
  });
  res.status(201).json({
    asset: { id: String(assetId), url, alt, kind, pageIndex: null, contentType: head.contentType, size: head.contentLength, ...(dims ? { width: dims.width, height: dims.height } : {}) },
  });
});

/** How much of a stored image is read to find its pixel size. Every accepted format
 *  keeps the size in its header; a JPEG's can sit behind a long EXIF block. */
const IMAGE_HEAD_BYTES = 256 * 1024;

/** The first bytes of a stored object, or null when it cannot be read. Stops reading
 *  (and closes the stream) once it has enough. */
async function readObjectHead(key: string, max = IMAGE_HEAD_BYTES): Promise<Buffer | null> {
  try {
    const obj = await storage.getObject(key);
    const chunks: Buffer[] = [];
    let got = 0;
    for await (const chunk of obj.body as AsyncIterable<Uint8Array>) {
      const b = Buffer.from(chunk);
      chunks.push(b);
      got += b.length;
      if (got >= max) break;
    }
    (obj.body as { destroy?: () => void }).destroy?.();
    return Buffer.concat(chunks).subarray(0, max);
  } catch {
    return null;
  }
}

/** The magazine's pictures whose own pixel size is recorded (for the Studio). Only
 *  the fields that matter are read — a document row carries its whole text. */
async function mediaImageSizes(magazineId: string): Promise<ReturnType<typeof sizedPictures>> {
  try {
    const rows = await db.collection(COL.media).aggregate([
      { $match: { magazineId, deletedAt: null, kind: { $ne: 'doc' } } },
      { $project: { url: 1, kind: 1, width: 1, height: 1, chartBox: 1 } },
      { $limit: 2000 },
    ]);
    return sizedPictures(rows);
  } catch (err) {
    console.warn('[magazineV2] could not read picture sizes:', err instanceof Error ? err.message : err);
    return [];
  }
}

// ── Pictures the user did not take: FIND one, or MAKE one ────────────────────
//
// The same two sources automatic generation uses (curateFills: Pexels, then the
// image model), exposed as manual doors so the editor's media panel can offer
// them directly. Until now both were reachable ONLY by asking the Design Helper
// in chat, which is a strange way to ask for a photo of a horse.
//
// Both land in the SAME media library as an upload, as a normal placeable row —
// so a photo is sourced once and can then be placed, re-placed, alt-edited and
// re-used exactly like one the user uploaded themselves, and the client places
// it with the element CRUD it already has.
//
// Every magazine member may use these (same bar as uploading an image); nothing
// here touches a page, so there is no edit-access question to answer.

/** Whether each source is usable, so the client can hide what this server can't do. */
router.get('/issues/:id/media/sources', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ stock: isStockConfigured(), generate: isImageGenConfigured() });
});

// Search Pexels WITHOUT storing anything — a picker has to be able to offer a
// choice it has not already committed to. Returns provider ids + thumbnails; the
// caller posts back an ID (never a URL), which is what makes a fabricated or
// swapped-in image impossible: an id either resolves at the provider or it does
// not. Thumbnails are provider-hosted and never stored.
//
// A POST for what is plainly a read, and deliberately: `rateLimit` returns early
// on GET (see lib/rateLimit.ts), so as a GET this would be an UNLIMITED door onto
// a third party's quota — one key, shared by every magazine, and a typing picker
// fires a request per keystroke-pause. The limiter only binds if the verb is one
// it inspects.
router.post('/issues/:id/media/stock/search', rateLimit('mag2-stock', 60, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isStockConfigured()) {
    res.status(503).json({ error: 'Stock photo search is not set up on this server.' });
    return;
  }
  const q = typeof req.body?.q === 'string' ? req.body.q.trim().slice(0, 200) : '';
  if (!q) {
    res.status(400).json({ error: 'Type what you are looking for.' });
    return;
  }
  const orientation = req.body?.orientation;
  const photos = await searchStockPhotos(q, {
    ...(orientation === 'portrait' || orientation === 'landscape' || orientation === 'square'
      ? { orientation }
      : {}),
    count: 12,
  });
  res.json({ photos });
});

// Store a chosen search result in the library. Takes the provider's photo id —
// see the note above; `storeStockPhoto` re-resolves it, downloads the full-size
// bytes into OUR bucket (nothing is hotlinked) and carries the photographer's
// credit onto the row.
router.post('/issues/:id/media/stock', rateLimit('mag2-write', 300, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isStockConfigured()) {
    res.status(503).json({ error: 'Stock photo search is not set up on this server.' });
    return;
  }
  const photoId = typeof req.body?.photoId === 'string' ? req.body.photoId.trim() : '';
  if (!photoId) {
    res.status(400).json({ error: 'Pick a photo.' });
    return;
  }
  const candidate = await getStockPhoto(photoId);
  if (!candidate) {
    res.status(404).json({ error: 'That photo is no longer available.' });
    return;
  }
  const stored = await storeStockPhoto(candidate, `public/magazinesV2/${doc._id}/media`);
  if (!stored) {
    res.status(502).json({ error: 'Could not save that photo. Please try another.' });
    return;
  }
  // The caller's alt wins over the provider's description when given — whoever is
  // placing the picture knows what it is doing on THEIR page.
  const alt = (typeof req.body?.alt === 'string' && req.body.alt.trim() ? req.body.alt : stored.alt).slice(0, 300);
  const now = new Date().toISOString();
  const assetId = await db.collection(COL.media).insertOne({
    magazineId: doc._id,
    pageIndex: null,
    key: stored.key,
    url: stored.url,
    contentType: stored.contentType,
    size: stored.bytes,
    alt,
    kind: 'photo',
    source: 'stock',
    attribution: stored.attribution,
    // The exact stock photo, so generation's used-photo ledger never places it twice.
    ...(stored.provider ? { stockProvider: stored.provider } : {}),
    ...(stored.providerId ? { stockId: stored.providerId } : {}),
    ...(stored.sourceUrl ? { sourceUrl: stored.sourceUrl } : {}),
    // The provider reports the photo's size: its shape is what a box is fitted to.
    ...(plausibleSize(stored.width, stored.height) ? { width: Number(stored.width), height: Number(stored.height) } : {}),
    createdAt: now,
    updatedAt: now,
  });
  res.status(201).json({
    asset: {
      id: String(assetId),
      url: stored.url,
      alt,
      kind: 'photo',
      pageIndex: null,
      contentType: stored.contentType,
      size: stored.bytes,
      attribution: stored.attribution,
    },
  });
});

// Generate an image into the library. Rate-limited far harder than the rest of
// this file: each call is a slow, paid image-model request, and unlike a search
// there is no cheap failure — so the bucket is the small one the other
// model-spending routes use.
router.post('/issues/:id/media/generate', rateLimit('mag2-imagegen', 10, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isImageGenConfigured()) {
    res.status(503).json({ error: 'AI image generation is not set up on this server.' });
    return;
  }
  // The KIND of picture: 'photo' (the default — a text-free editorial photograph, as
  // this button always made), or 'illustration' | 'graphic' | 'poster', which may carry
  // the words the description asks for. Anything else is ignored rather than refused,
  // so an older client keeps getting a photo.
  const style = isImageStyle(req.body?.style) ? req.body.style : 'photo';
  const decorative = req.body?.decorative === true;
  // A design brief (poster, graphic) carries its words and layout, so it gets more room
  // than a photo's subject and setting.
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim().slice(0, imageBriefLimit(style)) : '';
  if (!prompt) {
    res.status(400).json({ error: 'Describe the image you want.' });
    return;
  }
  // A chart is DRAWN from the numbers, never generated: the image model would invent
  // the bars and the labels. Refused before any money is spent, with a hint the client
  // can turn into "ask the Design Helper for a chart" — unless the caller says it is a
  // purely decorative illustration that shows no real data.
  if (chartRequestBlocked(prompt, { style, decorative })) {
    res.status(400).json({ error: CHART_GUARD_USER_MESSAGE, hint: 'chart' });
    return;
  }
  // The exact frame, when the caller knows the box it is for ("4:5"); imagegen snaps
  // it to a ratio the model supports. Without an explicit orientation the frame's own
  // shape decides it, so a 4:5 request is never described to the model as landscape.
  const aspectRatio = typeof req.body?.aspectRatio === 'string' ? req.body.aspectRatio.trim().slice(0, 12) : '';
  const o = req.body?.orientation;
  const orientation: StockOrientation | undefined =
    o === 'portrait' || o === 'square' || o === 'landscape' ? o : aspectRatio ? undefined : 'landscape';
  const out = await generateImageAsset(
    {
      prompt,
      style,
      ...(orientation ? { orientation } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(decorative ? { decorative: true } : {}),
    },
    { magazineId: doc._id, pageIndex: null },
  );
  if (!out.ok) {
    // The REASON, in words for the person who pressed the button: a refusal needs a
    // different subject, credit and rate limits need waiting, only an unexplained
    // failure is worth a retry. Each used to be "try again, or reword it" (C42).
    res.status(imageFailureHttpStatus(out.reason)).json({ error: imageFailureUserText(out.reason, out.detail), reason: out.reason });
    return;
  }
  res.status(201).json({
    asset: { id: out.assetId, url: out.url, alt: out.alt, kind: out.kind, pageIndex: null, source: 'ai-image', style: out.style },
  });
});

// ── Reference layouts: "take this layout" ────────────────────────────────────
// Read a layout out of an image already in the magazine's media library. P1 of
// docs/MAGAZINE-V2-LAYOUT-FROM-REFERENCE.md: this ONLY reads — it builds nothing
// and writes nothing, so the user can see what we understood before committing.
//
// It takes an assetId, NEVER a URL. A caller-supplied URL would let anyone spend
// our model budget on any image on the internet and make our server the thing that
// fetched it; the media lookup below is the id-in-our-DB proof.
router.post('/issues/:id/layout-reference', rateLimit('mag2-layout-read', 10, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(String(req.params.id));
  // A non-member gets 404 (never "exists but not yours"), and myRole null — another
  // admin's magazine, view-only — lands here too: reading a layout is the first step
  // of editing one, so it needs an editing role, not just sight of the magazine.
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const hint = typeof req.body?.hint === 'string' ? req.body.hint.slice(0, 400) : '';

  // TWO SOURCES, ONE READING. A layout can come from a picture the user uploaded
  // or from a page of a document they attached, and everything downstream — the
  // aspect warning below, apply-layout, referenceFill — takes a LayoutReading and
  // cannot tell which. Keeping them one endpoint rather than two is what stops
  // "match this layout" quietly becoming two features with different behaviour.
  //
  // They are NOT equally good, and the difference runs the way you would not
  // guess: the picture is read by a vision model and every number in it is an
  // estimate, while the PDF is MEASURED — it states where its words and pictures
  // are, so nothing has to be guessed at all.
  const docId = typeof req.body?.docId === 'string' ? req.body.docId.trim() : '';
  let reading: LayoutReading | null = null;
  let error = '';
  let from: Record<string, unknown> = {};

  if (docId) {
    // Both stores, one lookup — the same one the agent's use_document_as_layout
    // uses, so a PDF attached in the chat behaves here exactly as one uploaded on
    // the way in. See magazineDocs.ts.
    const source = await magazineDocument(String(doc._id), docId);
    if (!source) {
      res.status(404).json({ error: 'That document is not in this magazine.' });
      return;
    }
    if (!canCopyLayout(source)) {
      res.status(415).json({ error: 'I can only take a layout from a PDF — a Word or text file has no page design to copy.' });
      return;
    }
    const pn = Number(req.body?.pageNo);
    const pageNo = Number.isInteger(pn) && pn > 0 ? pn : 1;
    // Size-checked BEFORE it is downloaded: the whole PDF is parsed in this process,
    // and one 150 MB print file could take the API down with it (C34).
    const fetched = await fetchLayoutPdf(source);
    if (!fetched.ok) {
      res.status(fetched.status).json({ error: fetched.error });
      return;
    }
    const out = await readLayoutPdfPage(fetched.bytes, pageNo);
    reading = out.reading;
    error = out.error;
    from = { docId: source.docId, originalName: source.name, pageNo, pageCount: out.pageCount };
  } else {
    const assetId = typeof req.body?.assetId === 'string' ? req.body.assetId.trim() : '';
    if (!assetId) {
      res.status(400).json({ error: 'An assetId (an image) or a docId (a PDF) is required.' });
      return;
    }
    const asset = (await db.collection(COL.media).findById(assetId)) as Doc | null;
    if (!asset || asset.magazineId !== doc._id || asset.kind === 'doc' || !asset.url) {
      res.status(404).json({ error: 'That image is not in this magazine.' });
      return;
    }
    const out = await readLayoutImage(String(asset.url), hint);
    reading = out.reading;
    error = out.error;
    from = { assetId: String(asset._id), url: String(asset.url) };
  }

  if (!reading) {
    // 422, not 500: the request was fine and the server is fine — the reference
    // could not be read. The sentence is the user's to act on.
    res.status(422).json({ error: error || 'Could not read a layout from that reference.' });
    return;
  }
  // Optional: judge the reference against the page it is destined for, so the
  // client can warn BEFORE anything is built rather than explain afterwards.
  let warning = '';
  const pageId = typeof req.body?.pageId === 'string' ? req.body.pageId.trim() : '';
  if (pageId) {
    const page = await pageById(pageId);
    if (page && page.magazineId === doc._id) {
      // pageDims, not raw width/height: a not-yet-extracted page carries 0×0, and
      // judging the reference against nothing would report a bogus mismatch.
      const dims = pageDims(page);
      warning = aspectMismatch(reading, dims.width, dims.height);
    }
  }
  // `from` says which door this came through — an image asset or a document page —
  // so the client can label what it is about to copy. `asset` is kept alongside it
  // for the callers written before documents were a source.
  res.json({ reading, warning, from, ...(from.assetId ? { asset: { id: from.assetId, url: from.url } } : {}) });
});

// get issue meta + page summaries (NOT full element payloads). Owner/collaborator
// only (share-only access); a page-scoped collaborator sees only their pages.
router.get('/issues/:id', async (req, res) => {
  const uid = req.account!.id;
  let doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  // Self-heal on read: a dead worker leaves an issue 'processing' forever (the
  // worker-side orphan sweep only runs inside a living worker). This is the
  // client's progress poll, so it is exactly the read that must never spin on a
  // job that can no longer finish. Conservative — see healStuckIssue.
  if (String(doc.status) === 'processing' && (await healStuckIssue(doc))) {
    doc = (await loadIssue(req.params.id)) ?? doc;
  }
  // ALL pages feed needsRepublish (any edited page means the live edition is behind),
  // while only the VISIBLE ones are returned — a page-scoped collaborator still needs
  // to know the magazine is out of sync, without learning which other pages exist.
  //
  // SUMMARIES, not full pages: nothing on this route reads an element. The client
  // fetches a page's elements separately when it opens one, and this is the route it
  // polls every couple of seconds while a magazine builds — so loading every page's
  // elements here was re-transferring the entire magazine on a timer to compute
  // counts and timestamps.
  const allPages = await pageSummariesFor(doc._id);
  res.json({
    issue: withViewer(doc, uid, allPages),
    pages: visiblePages(doc, uid, allPages).map((p) => pageSummary(p, doc)),
  });
});

// settings — owner only (slug is immutable). Accepts `title` and/or a cover:
//   { title }                      → rename
//   { coverImage: '<url>' | '' }   → set an explicit cover URL, or '' to auto-derive
//   { coverPageId: '<pageId>' }    → use that page's image as the cover
// The cover is stored on the draft and frozen into the public snapshot at publish
// time; it's rendered server-side by the PDF export, so the URL is validated
// against a public-host allowlist (no loopback / private / metadata hosts).
router.patch('/issues/:id', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can change settings.' });
    return;
  }
  const body = req.body ?? {};
  const update: Record<string, unknown> = {};

  if ('title' in body) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      res.status(400).json({ error: 'title is required' });
      return;
    }
    update.title = title;
  }

  if ('coverPageId' in body) {
    const pageId = typeof body.coverPageId === 'string' ? body.coverPageId : '';
    const page = pageId ? await pageById(pageId) : null;
    if (!page || page.magazineId !== doc._id) {
      res.status(404).json({ error: 'Page not found in this magazine.' });
      return;
    }
    const cover = coverUrlOfPage(page);
    if (!cover) {
      res.status(400).json({ error: 'That page has no image to use as a cover.' });
      return;
    }
    update.coverImage = safePublicImageUrl(cover);
  } else if ('coverImage' in body) {
    const raw = typeof body.coverImage === 'string' ? body.coverImage.trim() : '';
    if (raw === '') {
      update.coverImage = ''; // clear → publish auto-derives from page 0
    } else {
      const safe = safePublicImageUrl(raw);
      if (!safe) {
        res.status(400).json({ error: 'That image URL is not allowed.' });
        return;
      }
      update.coverImage = safe;
    }
  }

  if (Object.keys(update).length === 0) {
    res.status(400).json({ error: 'Nothing to update.' });
    return;
  }
  update.updatedAt = new Date().toISOString();
  await db.collection(COL.magazines).updateOne(doc._id, update);
  const fresh = await loadIssue(doc._id);
  if (!fresh) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json(withViewer(fresh, uid));
});

// delete — owner only (soft-delete issue + its pages)
router.delete('/issues/:id', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can delete this magazine.' });
    return;
  }
  // Deleting a magazine that is LIVE also takes it off the public newsstand, which is
  // not obvious from a button in the studio — so say so and require confirmation. This
  // is milder than the edition-history version of this guard (there is only ever one
  // snapshot now), but the surprise is the same: readers lose it.
  const publishedId = typeof doc.publishedIssueId === 'string' ? doc.publishedIssueId : '';
  const live = publishedId ? ((await db.collection(COL.published).findById(publishedId)) as Doc | null) : null;
  const isLive = !!live && !live.unpublishedAt;
  if (isLive && String(req.query.confirm ?? '') !== '1') {
    res.status(409).json({
      error: 'This magazine is live on Bulletins. Deleting the draft removes it from the newsstand too.',
      reason: 'is-live',
    });
    return;
  }
  await withIssueLock(doc._id, async () => {
    for (const p of await pagesFor(doc._id)) await db.collection(COL.pages).deleteOne(p._id);
    // Remove the published Bulletin snapshot too, so deleting a draft can't leave an
    // orphan edition on the newsstand. deleteOne is a soft delete, so this is
    // recoverable in the database if it turns out to be a mistake.
    if (live) await db.collection(COL.published).deleteOne(String(live._id));
    await db.collection(COL.magazines).deleteOne(doc._id);
  });
  res.json({ success: true });
});

// ── Publish → Bulletins ─────────────────────────────────────────────────────
// A published v2 issue is a FROZEN snapshot written into the SHARED `issues`
// collection — the same one that powers the public Bulletins newsstand and the
// Puppeteer PDF route (apps/server/src/routes/issues.ts). We tag it
// `builder:'v2'` so the reader (BulletinViewer) renders it with the v2 free-form
// canvas; v1 issues (no `builder`) keep their template renderer. The snapshot
// stores each SELECTED page's full element payload by value, so a reader needs
// no access to the editor draft. Publishing again (republish) refreshes the same
// snapshot in place and bumps its version (so the PDF cache key changes).

/**
 * Freeze the issue's pages into the public snapshot shape. `scope:'full'`
 * publishes every page; `'selected'` honours each page's selectedForPublish.
 *
 * Returns the source docs alongside the snapshot: the approval gate has to read each
 * page's review state, and re-loading them would risk gating a different set of pages
 * than the one actually frozen. `all` is the FULL ordered list, which is the only
 * honest source of page NUMBERS (a selected-scope snapshot renumbers from 0).
 */
async function buildPublishSnapshot(
  magazineId: string,
  scope: 'full' | 'selected',
): Promise<{ snapshot: Doc[]; included: Doc[]; all: Doc[] }> {
  const all = await pagesFor(magazineId);
  const included = scope === 'full' ? all : all.filter((p) => p.selectedForPublish !== false);
  const snapshot = included.map((p, i) => ({
    id: p._id,
    index: i,
    width: Number(p.width) || PAGE_W,
    height: Number(p.height) || PAGE_H,
    background: p.background ?? { type: 'color', value: '#ffffff' },
    // Elements are already validated + sanitised on every write; the reader also
    // re-sanitises text on render (defense-in-depth, matching the v1 flow).
    elements: Array.isArray(p.elements) ? p.elements : [],
    // The draft `rev` this page was frozen at — provenance for the snapshot itself,
    // recording exactly which version of the page readers were given. Nothing reads it
    // today ("edited since publish" is answered from timestamps, which needs no
    // snapshot load), but it costs one integer and it is a fact about this record.
    rev: Number(p.rev) || 0,
  })) as unknown as Doc[];
  return { snapshot, included, all };
}

// The publish approval gate lives in lib/magazineV2/publishGate.ts — pure, and
// therefore testable, which the route file is not.

/** A page's own best cover URL: its background image, else its first image element. */
function coverUrlOfPage(page: any): string {
  if (!page) return '';
  if (page.background?.type === 'image' && page.background.value) return String(page.background.value);
  const img = (page.elements ?? []).find((e: any) => e.type === 'image' && e.image?.url);
  return img?.image?.url ? String(img.image.url) : '';
}

/** Best cover URL for the newsstand card: page-0 background image, else its hero. */
function coverUrlFromPages(pages: any[]): string {
  return coverUrlOfPage(pages[0]);
}

/**
 * publish (or republish) — the owner, AND only with `magazine.publish`.
 *
 * THE SECOND CHECK IS NEW, AND IT IS THE ONE THE PERMISSION IS NAMED AFTER. The
 * router-level gate maps HTTP method → verb, and that mapping can only ever produce
 * view/create/edit/delete — so `POST /publish` was arriving as an *edit*, and
 * `magazine.publish` was enforced NOWHERE. Its single appearance in server code
 * picked an icon in the share dialog. A role with Magazine Edit and the Publish box
 * deliberately UNTICKED could put an edition on the public newsstand; the console
 * said otherwise. (Podcast already does this properly — see the `podcast.publish`
 * transition gate in routes/podcastEpisodes.)
 *
 * `can()` is used, not `canOn()`: ownership is already established above, and this
 * asks the unscoped question "may this role publish magazines at all".
 */
router.post('/issues/:id/publish', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can publish this magazine.' });
    return;
  }
  if (!can(req.account, 'magazine', 'publish')) {
    res.status(403).json({ error: 'You do not have permission to publish magazines. Ask an administrator to take this one live.' });
    return;
  }
  // SERIALISED per issue, and re-checked inside the lock.
  //
  // Publishing writes the snapshot, the selection flags and the magazine's own state,
  // and it shares this lock with the structural ops — so a publish can no longer freeze
  // a snapshot halfway through someone's page reorder, and two concurrent publishes
  // can't interleave their writes into a half-old, half-new edition.
  const out = await withIssueLock<PublishResult>(doc._id, async () => {
    // Re-read inside the lock: `doc` was loaded before it, so anything decided from
    // magazine state has to come from a document that cannot change underneath it.
    const current = await loadIssue(doc._id);
    if (!current) return { status: 404, error: 'Not found' };
    if (isBusy(current)) return { status: 409, error: 'The magazine is still processing. Try again shortly.' };
    // Optional page selection (v1-parity): mark exactly these pages selectedForPublish
    // (others deselected) before freezing the snapshot. When provided, the snapshot is
    // scoped to the selection; otherwise fall back to the explicit `scope` (default 'full').
    const hasSelection = Array.isArray(req.body?.selectedPageIds);
    if (hasSelection) {
      const sel = new Set((req.body.selectedPageIds as unknown[]).filter((x): x is string => typeof x === 'string'));
      for (const p of await pagesFor(current._id)) {
        await db.collection(COL.pages).updateOne(p._id, { selectedForPublish: sel.has(p._id) });
      }
    }
    const scope: 'full' | 'selected' = hasSelection || req.body?.scope === 'selected' ? 'selected' : 'full';
    const { snapshot, included, all } = await buildPublishSnapshot(current._id, scope);
    if (snapshot.length === 0) return { status: 400, error: 'Select at least one page to publish.' };
    const numbers = new Map(all.map((p, i) => [String(p._id), i + 1]));
    const blocked = publishApprovalBlock(current, included, (id) => numbers.get(String(id)) ?? 0);
    if (blocked) return { status: 409, ...blocked };
    const cover = (typeof current.coverImage === 'string' && current.coverImage) || coverUrlFromPages(snapshot);
    const now = new Date().toISOString();
    const existingId = typeof current.publishedIssueId === 'string' ? current.publishedIssueId : '';
    const existing = existingId ? ((await db.collection(COL.published).findById(existingId)) as Doc | null) : null;

    // ONE SNAPSHOT PER MAGAZINE, refreshed in place.
    //
    // The immutable-editions model (insert a document per edition, stamp the previous
    // one `supersededAt`, keep a v1/v2 history) was built and then dropped: editing a
    // published magazine no longer forks a version. So publishing is back to
    // overwriting the same document — which also means the public URL never changes,
    // and reader reactions and comments stay attached to it.
    //
    // `version` still increments, because the PDF cache key is
    // `${id}:${version}:${updatedAt}` — without the bump a republished edition could
    // serve the previous render.
    const version = (typeof existing?.version === 'number' ? existing.version : 0) + 1;

    let publishedIssueId: string;
    if (existing) {
      await db.collection(COL.published).updateOne(existingId, {
        title: current.title,
        coverImage: cover,
        coverImageUrl: cover,
        pages: snapshot,
        pageCount: snapshot.length,
        scope,
        version,
        publishedAt: now,
        unpublishedAt: null,
        updatedAt: now,
      });
      publishedIssueId = existingId;
    } else {
      publishedIssueId = await db.collection(COL.published).insertOne({
        builder: 'v2', // discriminator — BulletinViewer renders these with the v2 canvas
        magazineIdV2: current._id, // link back to the draft (for republish/cleanup)
        magazineId: null, // v1 field kept null so canManageIssue falls back to createdByUserId
        title: current.title,
        edition: '',
        coverImage: cover,
        coverImageUrl: cover,
        pages: snapshot,
        pageCount: snapshot.length,
        scope,
        version,
        publishedAt: now,
        unpublishedAt: null,
        createdByUserId: uid,
        createdAt: now,
        updatedAt: now,
      });
    }

    await db.collection(COL.magazines).updateOne(current._id, {
      status: 'published',
      publishedIssueId,
      publishedAt: now,
      // Same instant as `publishedAt` on purpose: `needsRepublish` compares the two, so
      // a freshly published magazine must read as in sync. Any later edit moves this (or
      // a page's own updatedAt) past it, and the studio says "needs republish".
      updatedAt: now,
    });
    // Start the PDF now, rather than when a reader first asks for it. The render
    // takes tens of seconds on an image-heavy issue, so doing it at publish time is
    // what makes "Download PDF" instant instead of a wait — and the version bump
    // above is what makes this the ONLY place that has to remember: a republish
    // enqueues a fresh render, and the stale one stops matching on `version`.
    //
    // Best-effort: a queue write must never fail a publish that already succeeded.
    // The download route enqueues on demand too, so a lost job here costs the first
    // reader a wait, not the file.
    try {
      await enqueueJob('renderIssuePdf', { publishedIssueId });
    } catch (err) {
      console.warn('[magazineV2] publish: could not queue the PDF render:', err instanceof Error ? err.message : err);
    }
    return { status: 200, publishedIssueId, version };
  });

  if ('error' in out) {
    res.status(out.status).json({
      error: out.error,
      ...(out.reason ? { reason: out.reason } : {}),
      ...(out.pageNumbers ? { pageNumbers: out.pageNumbers } : {}),
    });
    return;
  }
  const fresh = await loadIssue(doc._id);
  res.json({
    issue: withViewer(fresh ?? doc, uid),
    publishedIssueId: out.publishedIssueId,
    version: out.version,
  });
});

// unpublish — owner only. Hides the bulletin (keeps the snapshot so re-publish
// is a one-click re-show) and returns the draft to an editable 'ready' state.
router.post('/issues/:id/unpublish', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can unpublish this magazine.' });
    return;
  }
  // Same verb as publish: taking an edition off the newsstand is a distribution
  // decision, and someone who cannot put it up should not be able to pull it down.
  if (!can(req.account, 'magazine', 'publish')) {
    res.status(403).json({ error: 'You do not have permission to publish or unpublish magazines.' });
    return;
  }
  const now = new Date().toISOString();
  const publishedIssueId = typeof doc.publishedIssueId === 'string' ? doc.publishedIssueId : '';
  if (publishedIssueId) {
    await db.collection(COL.published).updateOne(publishedIssueId, { unpublishedAt: now, updatedAt: now });
  }
  await db.collection(COL.magazines).updateOne(doc._id, { status: 'ready', updatedAt: now });
  const fresh = await loadIssue(doc._id);
  res.json({ issue: withViewer(fresh ?? doc, uid) });
});

// NOTE: `POST /issues/:id/revision` lived here. It was the key to the published-is-
// read-only lock, opening a v2 draft while v1 stayed live. Both the lock and the
// version were dropped (2026-08-11) — a published magazine is simply editable, and the
// studio shows `needs_republish` until the owner republishes. Nothing needs unlocking,
// so there is nothing for this endpoint to do.

// toggle a page's selectedForPublish flag — owner only (drives "publish selected
// pages": the publish snapshot with scope 'selected' honours these flags).
router.patch('/issues/:id/pages/:pageId/select', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can choose which pages publish.' });
    return;
  }
  const page = await pageById(req.params.pageId);
  if (!page || page.magazineId !== doc._id) {
    res.status(404).json({ error: 'Page not found' });
    return;
  }
  const selected = req.body?.selected !== false;
  await db.collection(COL.pages).updateOne(page._id, { selectedForPublish: selected, updatedAt: new Date().toISOString() });
  res.json({ pages: (await pagesFor(doc._id)).map((p) => pageSummary(p, doc)) });
});

// ── Collaborators (Share) — owner only ──────────────────────────────────────
// A share decides ONE thing: which pages they may edit ('all' or specific page
// ids). That choice is also what puts a page in REVIEW scope, so it is the input
// to the approval flow, not a convenience. There is no per-magazine role.

// NOTE: `magRoleForStaff` is gone. It read `magazine.publish` to stamp a
// collaborator as 'editor' or 'contributor' — a badge its own comment admitted
// "grants nothing on its own", and which the share dialog nonetheless rendered as
// a shield and the word "Editor". The permission now gates the publish routes for
// real (see POST /publish), and a non-owner with access is simply a collaborator.

// add / update a collaborator (by email) — staff accounts only
router.post('/issues/:id/collaborators', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can manage collaborators.' });
    return;
  }
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'A valid email is required.' });
    return;
  }
  const rawPageIds = req.body?.pageIds;
  const pageIds: string[] | 'all' =
    rawPageIds === 'all' || rawPageIds == null ? 'all' : Array.isArray(rawPageIds) ? rawPageIds.map(String) : 'all';

  const existing = (await db.collection('users').find({ email }))[0];
  // RESOLVED, not read off the user document. `users.isAdmin` is a denormalised
  // copy of "has an `admins` row" and can be stale, so a collaborator check that
  // trusted it would add someone the newsroom itself refuses to let in.
  const acct = existing ? await resolveAccount(withIdentityDefaults({ id: existing._id, ...existing })) : null;

  // NOT ON THE TEAM YET — no account at all, or an account with no staff role (a
  // reader who signed up on the public site). A collaborator must be staff, so
  // they can't be added now; instead the share is REMEMBERED by email and an
  // invite goes out. Their first sign-in with that address makes them staff
  // (lib/pendingGrants.ts), and claimPendingShares turns
  // this row into a real collaborator — the owner never has to share again.
  // This used to be a dead end: "No account with that email. Ask them to sign up
  // first." — after which the owner had to come back and repeat the share.
  if (!acct || !isAdmin(acct)) {
    const priorPending = pendingSharesOf(doc);
    const alreadyPending = priorPending.some((p) => normalizeShareEmail(p.email) === email);
    const liveInvite = await hasLiveInvite(email);
    // A NEW invite is needed when none is waiting for them. Its role is the
    // sharer's decision (joining through a share is still joining the team), so
    // it is asked for — never guessed — and checked BEFORE anything is saved: a
    // missing or forbidden role is a plain refusal, not a half-done share.
    const needsNewInvite = !liveInvite && canManageTeam(req.account!);
    const requestedRole = typeof req.body?.role === 'string' ? req.body.role.trim() : '';
    let chosenRole: Awaited<ReturnType<typeof resolveInviteRole>>['role'];
    if (needsNewInvite) {
      if (!requestedRole) {
        const { roles } = await inviteRoleOptions(req.account!);
        res.status(400).json({
          error: `${email} isn't on the team yet. Choose the role they should join with.`,
          needsRole: true,
          roles,
        });
        return;
      }
      const picked = await resolveInviteRole(req.account!, requestedRole);
      if (!picked.role) {
        res.status(picked.status ?? 400).json({ error: picked.error, needsRole: true, roles: (await inviteRoleOptions(req.account!)).roles });
        return;
      }
      chosenRole = picked.role;
    }
    const nextPending = upsertPendingShare(priorPending, {
      email,
      pageIds,
      invitedBy: uid,
      invitedByName: req.account!.name || req.account!.email,
      createdAt: new Date().toISOString(),
    });
    await db.collection(COL.magazines).updateOne(doc._id, { pendingCollaborators: nextPending, updatedAt: new Date().toISOString() });

    // Invite on the FIRST share to this address, like the share email below:
    // changing a pending person's pages must not re-send the invite email.
    // Unless there is no live invite to ride on — the first attempt couldn't send
    // one, or it expired / was cancelled — in which case sharing again is exactly
    // how the owner retries.
    let invite: Awaited<ReturnType<typeof inviteForShare>> = { invited: true, emailed: false };
    if (!alreadyPending || !liveInvite) {
      const all = await pagesFor(String(doc._id));
      const numberOf = new Map(all.map((p, i) => [String(p._id), i + 1]));
      const pageNumbers: number[] | 'all' =
        pageIds === 'all' ? 'all' : pageIds.map((id) => numberOf.get(String(id))).filter((n): n is number => !!n);
      invite = await inviteForShare({
        actor: req.account!,
        email,
        magazineTitle: String(doc.title ?? 'Untitled magazine'),
        magazinePath: magazinePath(String(doc._id), 'v2'),
        scope: scopeLabel(pageNumbers, all.length),
        role: chosenRole,
      });
    }
    // Invited with a role that can't open magazines: the owner hears it now, not
    // from the newcomer who clicks the link and finds nothing there.
    const roleWarning =
      chosenRole && !invite.keptExistingRole && !(chosenRole.permissions.includes('magazine.view') && chosenRole.permissions.includes('magazine.edit'))
        ? collaboratorRoleWarning(email, {
            view: chosenRole.permissions.includes('magazine.view'),
            edit: chosenRole.permissions.includes('magazine.edit'),
          })
        : '';

    const fresh = await loadIssue(doc._id);
    res.status(201).json({
      issue: withViewer(fresh ?? doc, uid),
      pending: true,
      invited: invite.invited,
      emailed: invite.emailed,
      ...(invite.roleLabel ? { roleLabel: invite.roleLabel } : {}),
      ...(invite.keptExistingRole ? { keptExistingRole: true } : {}),
      ...(roleWarning ? { warning: roleWarning } : {}),
      ...(invite.error ? { emailError: invite.error } : {}),
      ...(alreadyPending && invite.invited && !invite.emailed && !invite.error ? { updated: true } : {}),
    });
    return;
  }
  if (acct.id === doc.ownerId) {
    res.status(409).json({ error: 'That person is the owner of this magazine.' });
    return;
  }
  const next: V2Collaborator = {
    userId: acct.id,
    email: acct.email,
    displayName: acct.name,
    pageIds,
  };
  const others = collaboratorsOf(doc).filter((c) => c.userId !== acct.id);
  const alreadyShared = collaboratorsOf(doc).some((c) => c.userId === acct.id);
  const shareUpdate: Record<string, unknown> = { collaborators: [...others, next], updatedAt: new Date().toISOString() };
  // A pending row for this address is now answered by a real one.
  const pendingBefore = pendingSharesOf(doc);
  const pendingAfter = withoutPendingShare(pendingBefore, acct.email);
  if (pendingAfter.length !== pendingBefore.length) shareUpdate.pendingCollaborators = pendingAfter;
  await db.collection(COL.magazines).updateOne(doc._id, shareUpdate);

  // Email a deep link to the magazine. Only on the FIRST share — re-saving
  // someone's page assignment shouldn't spam them. The share itself is already
  // committed, so a delivery failure is reported, never fatal.
  let emailed = false;
  let emailError: string | undefined;
  if (!alreadyShared) {
    // Resolve the assigned page IDS to the page NUMBERS the recipient will see, so
    // the email can name them instead of counting them. This route is the only
    // place that knows the order, hence resolving here rather than in notifyShare.
    const all = await pagesFor(String(doc._id));
    const numberOf = new Map(all.map((p, i) => [String(p._id), i + 1]));
    const pageNumbers: number[] | 'all' =
      pageIds === 'all'
        ? 'all'
        : pageIds.map((id) => numberOf.get(String(id))).filter((n): n is number => !!n);

    const r = await notifyShared({
      to: acct.email,
      sharedBy: req.account!.name || req.account!.email,
      title: String(doc.title ?? 'Untitled magazine'),
      path: magazinePath(String(doc._id), 'v2'),
      pages: pageNumbers,
      totalPages: all.length,
    });
    emailed = r.delivered;
    emailError = r.error;
  }

  // Shared, but can their ROLE use it? See collaboratorRoleWarning — the share stands
  // either way; the owner just learns now rather than from the contributor later.
  const warning = collaboratorRoleWarning(acct.name || acct.email, {
    view: can(acct, 'magazine', 'view'),
    edit: can(acct, 'magazine', 'edit'),
  });

  const fresh = await loadIssue(doc._id);
  res.status(201).json({ issue: withViewer(fresh ?? doc, uid), emailed, emailError, ...(warning ? { warning } : {}) });
});

// remove a collaborator — owner only
router.delete('/issues/:id/collaborators/:userId', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can manage collaborators.' });
    return;
  }
  const next = collaboratorsOf(doc).filter((c) => c.userId !== req.params.userId);
  await db.collection(COL.magazines).updateOne(doc._id, { collaborators: next, updatedAt: new Date().toISOString() });
  const fresh = await loadIssue(doc._id);
  res.json({ issue: withViewer(fresh ?? doc, uid) });
});

// The roles the owner may invite someone new with, for the Share dialog's role
// picker and Stable Hand. `canInvite` false = no team-management permission: the
// share can still be saved, but a team admin has to send the invite.
router.get('/issues/:id/invite-roles', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can manage collaborators.' });
    return;
  }
  res.json(await inviteRoleOptions(req.account!));
});

// cancel a pending share (someone invited through a share who hasn't joined yet) —
// owner only. Leaves any team invite alone: that belongs to the Team screen, and
// the person may have been invited for other reasons too.
router.delete('/issues/:id/pending-collaborators/:email', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can manage collaborators.' });
    return;
  }
  const next = withoutPendingShare(pendingSharesOf(doc), String(req.params.email));
  await db.collection(COL.magazines).updateOne(doc._id, { pendingCollaborators: next, updatedAt: new Date().toISOString() });
  const fresh = await loadIssue(doc._id);
  res.json({ issue: withViewer(fresh ?? doc, uid) });
});

// reset — owner only. Wipes all pages back to a single blank page and returns
// the issue to an editable 'draft' state (a "start over"). Blocked while a
// worker/generation run is in flight so it can't race the page writer.
router.post('/issues/:id/reset', async (req, res) => {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can reset this magazine.' });
    return;
  }
  if (isBusy(doc)) {
    res.status(409).json({ error: 'The magazine is still processing. Try again shortly.' });
    return;
  }
  await withIssueLock(doc._id, async () => {
    for (const p of await pagesFor(doc._id)) await db.collection(COL.pages).deleteOne(p._id);
    await blankPage(doc._id);
    await db.collection(COL.magazines).updateOne(doc._id, {
      status: 'draft',
      stage: '',
      processingError: '',
      pagesProcessed: 0,
      pagesTotal: 1,
      coverImage: '',
      updatedAt: new Date().toISOString(),
    });
  });
  const fresh = await loadIssue(doc._id);
  res.json({ issue: withViewer(fresh ?? doc, uid), pages: (await pagesFor(doc._id)).map((p) => pageSummary(p, doc)) });
});

// ── Submissions & approval (the per-page review axis) ───────────────────────
//
// A SUBMISSION IS AN EVENT OVER A SET OF PAGES; the state lives on each page.
// That is what resolves "per page or per contributor" — a contributor hits Submit
// once for all three of their pages, and it becomes one event, three transitions
// and one email naming pages 4, 5 and 6.
//
// Every endpoint here therefore takes `pageIds[]`, never a single page, and the
// batch is validated in FULL before anything is written: these routes email
// someone naming specific pages, so a half-applied batch would send a message
// about pages that never moved.
//
// See docs/MAGAZINE-V2-SUBMISSIONS-PLAN.md §5.

/** A whole issue at once must fit — "approve everything" is the common case — so
 *  this tracks the page cap rather than guessing a round number under it. */
const MAX_REVIEW_BATCH = MAX_PAGES_PER_ISSUE;
const MAX_REVIEW_NOTE = 2000;

/** Who did it, for the audit trail. Name falls back to email so a row is never anonymous. */
function actorOf(req: any): { id: string; name: string } {
  return { id: req.account!.id, name: req.account!.name || req.account!.email || 'Someone' };
}

interface ReviewCtx {
  issue: Doc;
  role: MagRole;
  /** The requested pages, in page order. */
  batch: Doc[];
  note: string;
  /** 1-based page number, resolved from the full ordered page list. */
  numberOf: (pageId: string) => number;
}

/**
 * The shared front half of submit / approve / request-changes: membership, the note,
 * and the pageIds[] batch resolved to real page docs.
 *
 * Review decisions stay available on a PUBLISHED magazine, because editing does too:
 * a collaborator can revise their page after the edition went out, submit it again,
 * and the owner approves and republishes. Nothing about publishing closes the flow.
 */
async function loadReviewCtx(
  req: any,
  res: any,
  opts: { ownerOnly?: boolean; noteRequired?: boolean } = {},
): Promise<ReviewCtx | null> {
  const uid = req.account!.id;
  const issue = await loadIssue(req.params.id);
  const role = issue ? roleOnMagazine(issue, uid) : null;
  if (!issue || !role) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  if (opts.ownerOnly && !isOwner(role)) {
    res.status(403).json({ error: 'Only the owner can approve pages or send them back.' });
    return null;
  }

  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, MAX_REVIEW_NOTE) : '';
  if (opts.noteRequired && !note) {
    res.status(400).json({ error: 'Say what needs changing — a note is required when you send pages back.' });
    return null;
  }

  const raw = req.body?.pageIds;
  if (!Array.isArray(raw) || raw.length === 0) {
    res.status(400).json({ error: 'pageIds[] is required.' });
    return null;
  }
  if (raw.length > MAX_REVIEW_BATCH) {
    res.status(400).json({ error: `At most ${MAX_REVIEW_BATCH} pages at a time.` });
    return null;
  }
  const all = await pagesFor(issue._id);
  const numbers = new Map(all.map((p, i) => [String(p._id), i + 1]));
  const want = new Set(raw.map(String));
  const batch = all.filter((p) => want.has(String(p._id)));
  // Length mismatch means an id belongs to another magazine or no longer exists.
  // Refuse the whole batch rather than silently acting on the subset that resolved.
  if (batch.length !== want.size) {
    res.status(404).json({ error: 'One or more of those pages is not in this magazine.' });
    return null;
  }
  return { issue, role, batch, note, numberOf: (id) => numbers.get(String(id)) ?? 0 };
}

/**
 * Append to the audit trail. Best-effort by design: the transition it describes is
 * already committed, so losing a row must not fail the request that earned it —
 * the same reasoning as the chat persist in the agent route.
 */
async function recordReviews(
  issue: Doc,
  actor: { id: string; name: string },
  action: ReviewAction | 'page-removed',
  entries: { page: Doc; from: PageReview; to: PageReview | null; pageNumber: number }[],
  note: string,
): Promise<void> {
  if (entries.length === 0) return;
  const at = new Date().toISOString();
  try {
    for (const e of entries) {
      await db.collection(COL.reviews).insertOne({
        magazineId: String(issue._id),
        pageId: String(e.page._id),
        // The page NUMBER at the time — pages get reordered, so the id alone can't
        // reconstruct what the actor was looking at.
        pageNumber: e.pageNumber,
        action,
        from: e.from,
        to: e.to,
        rev: Number(e.page.rev) || 0,
        actorId: actor.id,
        actorName: actor.name,
        note,
        at,
      });
    }
  } catch (err) {
    console.warn('[magazineV2] review audit write failed:', err instanceof Error ? err.message : err);
  }
}

/**
 * Group the affected pages by the collaborator they concern.
 *
 * Approving eight pages split between two people must send TWO emails, each
 * naming that person's own pages — not eight emails, and not one email listing
 * pages the recipient has nothing to do with.
 */
function recipientsFor(issue: Doc, pages: Doc[], numberOf: (id: string) => number) {
  const byUser = new Map<string, { collaborator: V2Collaborator; pageNumbers: number[] }>();
  for (const p of pages) {
    for (const c of assigneesOfPage(issue, p._id)) {
      const entry = byUser.get(c.userId) ?? { collaborator: c, pageNumbers: [] };
      entry.pageNumbers.push(numberOf(p._id));
      byUser.set(c.userId, entry);
    }
  }
  return [...byUser.values()];
}

/** submit — a collaborator sends their assigned pages to the owner. */
router.post('/issues/:id/pages/submit', async (req, res) => {
  const ctx = await loadReviewCtx(req, res);
  if (!ctx) return;
  const uid = req.account!.id;
  // THE OWNER NEVER SUBMITS. They are the approver, so self-submission is pure
  // ceremony — and it would lock them out of their own pages for no benefit.
  if (isOwner(ctx.role)) {
    res.status(400).json({
      error: "You own this magazine, so your pages don't need submitting — publish when the issue is ready.",
      reason: 'owner-does-not-submit',
    });
    return;
  }
  for (const p of ctx.batch) {
    if (!canViewPage(ctx.issue, uid, p._id)) {
      res.status(403).json({ error: 'You can only submit the pages shared with you.' });
      return;
    }
    const why = reviewTransitionError('submit', p);
    if (why) {
      res.status(409).json({ error: `Page ${ctx.numberOf(p._id)} is ${why}.`, reason: 'review-state' });
      return;
    }
  }

  const now = new Date().toISOString();
  const moved: Doc[] = [];
  for (const p of ctx.batch) {
    // CAS on the review state so two tabs can't both submit and double-notify the
    // owner. Deliberately NOT on `rev`: an autosave landing between the check and
    // here is the submitter's own work, and the owner reviews whatever the page
    // holds when they open it. Approve is the transition that must pin `rev`.
    const ok = await db.collection(COL.pages).updateOneIf(p._id, reviewIs('in_progress'), {
      review: 'submitted',
      submittedBy: uid,
      submittedAt: now,
      // The submitter's own words, kept SEPARATE from `reviewNote`. Sharing one
      // field would overwrite the owner's "fix the headline" with the resubmit's
      // "done", and the UI would then attribute the wrong words to the owner.
      submitNote: ctx.note,
      updatedAt: now,
    });
    if (ok) moved.push(p);
  }
  if (moved.length === 0) {
    res.status(409).json({ error: 'Those pages were already submitted a moment ago.', reason: 'review-state' });
    return;
  }
  const pageNumbers = moved.map((p) => ctx.numberOf(p._id));
  await recordReviews(
    ctx.issue,
    actorOf(req),
    'submit',
    moved.map((p) => ({ page: p, from: 'in_progress' as PageReview, to: 'submitted' as PageReview, pageNumber: ctx.numberOf(p._id) })),
    ctx.note,
  );

  // Notify the owner. Best-effort: the submission is already recorded, so a mail
  // failure is REPORTED, never fatal — same contract as the share email.
  let emailed = false;
  let emailError: string | undefined;
  const owner = (await db.collection('users').findById(String(ctx.issue.ownerId))) as Doc | null;
  if (owner?.email) {
    const r = await notifySubmitted({
      to: String(owner.email),
      title: String(ctx.issue.title ?? 'Untitled magazine'),
      path: magazinePath(String(ctx.issue._id), 'v2'),
      pageNumbers,
      submittedBy: actorOf(req).name,
      note: ctx.note || undefined,
    });
    emailed = r.delivered;
    emailError = r.error;
  } else {
    emailError = "The owner's account has no email address, so we couldn't notify them.";
  }

  res.json({
    // visiblePages, not the raw list: this is the ONE review route a page-scoped
    // collaborator calls, and every other read they get is filtered the same way.
    // Handing back summaries of pages nobody shared with them would leak the shape
    // of the whole issue through the reply to their own submission.
    pages: visiblePages(ctx.issue, uid, await pagesFor(ctx.issue._id)).map((p) => pageSummary(p, ctx.issue)),
    submitted: moved.length,
    skipped: ctx.batch.length - moved.length,
    label: pageNumbersLabel(pageNumbers),
    emailed,
    emailError,
  });
});

/** approve — owner only. Records the rev it was approved AT (§4). */
router.post('/issues/:id/pages/approve', async (req, res) => {
  const ctx = await loadReviewCtx(req, res, { ownerOnly: true });
  if (!ctx) return;
  for (const p of ctx.batch) {
    const why = reviewTransitionError('approve', p);
    if (why) {
      res.status(409).json({ error: `Page ${ctx.numberOf(p._id)} is ${why}.`, reason: 'review-state' });
      return;
    }
  }

  const now = new Date().toISOString();
  const uid = req.account!.id;
  const moved: Doc[] = [];
  const conflicted: number[] = [];
  for (const p of ctx.batch) {
    const rev = Number(p.rev) || 0;
    // Pin `rev` AS WELL AS the review state. `approvedAtRev` is the entire basis of
    // isApprovalStale: record a rev the page has already moved past and the approval
    // reads as fresh while the content has changed underneath it — a page published
    // as "approved" that nobody approved in its current form.
    const ok = await db.collection(COL.pages).updateOneIf(p._id, { ...reviewIs(reviewOf(p)), rev }, {
      review: 'approved',
      approvedAtRev: rev,
      reviewedBy: uid,
      reviewedAt: now,
      // Approving with no note deliberately CLEARS the last feedback: the "fix the
      // headline" note is resolved once the page is approved, and leaving it on the
      // page would make the board show outstanding feedback on approved work. The
      // words themselves are never lost — the audit trail keeps every note.
      reviewNote: ctx.note,
      updatedAt: now,
    });
    if (ok) moved.push(p);
    else conflicted.push(ctx.numberOf(p._id));
  }
  if (moved.length === 0) {
    res.status(409).json({
      error: `${conflicted.length === 1 ? `Page ${conflicted[0]}` : 'Those pages'} changed while you were approving — reload and try again.`,
      reason: 'review-state',
    });
    return;
  }

  const actor = actorOf(req);
  await recordReviews(
    ctx.issue,
    actor,
    'approve',
    moved.map((p) => ({ page: p, from: reviewOf(p), to: 'approved' as PageReview, pageNumber: ctx.numberOf(p._id) })),
    ctx.note,
  );

  const { emailed, emailErrors } = await mailReviewed(ctx, moved, actor, 'approved');
  res.json({
    pages: (await pagesFor(ctx.issue._id)).map((p) => pageSummary(p, ctx.issue)),
    approved: moved.length,
    skipped: conflicted.length,
    label: pageNumbersLabel(moved.map((p) => ctx.numberOf(p._id))),
    emailed,
    emailErrors,
  });
});

/**
 * request-changes — owner only, and it DOUBLES AS REOPEN.
 *
 * Editing a submitted or approved page is refused with "ask the owner to reopen
 * it", so this is the door that message points at: it accepts `approved` as well
 * as `submitted`. `note` is required — sending work back without saying why is the
 * single most common way a review flow gets resented.
 */
router.post('/issues/:id/pages/request-changes', async (req, res) => {
  const ctx = await loadReviewCtx(req, res, { ownerOnly: true, noteRequired: true });
  if (!ctx) return;
  for (const p of ctx.batch) {
    const why = reviewTransitionError('request-changes', p);
    if (why) {
      res.status(409).json({ error: `Page ${ctx.numberOf(p._id)} is ${why}.`, reason: 'review-state' });
      return;
    }
  }

  const now = new Date().toISOString();
  const uid = req.account!.id;
  const moved: Doc[] = [];
  const conflicted: number[] = [];
  for (const p of ctx.batch) {
    const ok = await db.collection(COL.pages).updateOneIf(p._id, reviewIs(reviewOf(p)), {
      review: 'in_progress',
      // The round counter is what the board derives its "Needs changes" column
      // from — `revisions` is not a state, it is in_progress with a round > 0.
      reviewRound: reviewRoundOf(p) + 1,
      reviewNote: ctx.note,
      reviewedBy: uid,
      reviewedAt: now,
      // Clear the approval rev on the way out. Nothing reads it while review is
      // 'in_progress', but leaving a stale value behind invites a future path to
      // approve without setting it and inherit an approval that was never given.
      approvedAtRev: null,
      updatedAt: now,
    });
    if (ok) moved.push(p);
    else conflicted.push(ctx.numberOf(p._id));
  }
  if (moved.length === 0) {
    res.status(409).json({
      error: `${conflicted.length === 1 ? `Page ${conflicted[0]}` : 'Those pages'} changed while you were reviewing — reload and try again.`,
      reason: 'review-state',
    });
    return;
  }

  const actor = actorOf(req);
  await recordReviews(
    ctx.issue,
    actor,
    'request-changes',
    moved.map((p) => ({ page: p, from: reviewOf(p), to: 'in_progress' as PageReview, pageNumber: ctx.numberOf(p._id) })),
    ctx.note,
  );

  const { emailed, emailErrors } = await mailReviewed(ctx, moved, actor, 'changes-requested');
  res.json({
    pages: (await pagesFor(ctx.issue._id)).map((p) => pageSummary(p, ctx.issue)),
    returned: moved.length,
    skipped: conflicted.length,
    label: pageNumbersLabel(moved.map((p) => ctx.numberOf(p._id))),
    emailed,
    emailErrors,
  });
});

/** One email per affected collaborator, naming only their own pages. */
async function mailReviewed(
  ctx: ReviewCtx,
  moved: Doc[],
  actor: { id: string; name: string },
  decision: 'approved' | 'changes-requested',
): Promise<{ emailed: number; emailErrors: string[] }> {
  const title = String(ctx.issue.title ?? 'Untitled magazine');
  const path = magazinePath(String(ctx.issue._id), 'v2');
  let emailed = 0;
  const emailErrors: string[] = [];
  for (const { collaborator, pageNumbers } of recipientsFor(ctx.issue, moved, ctx.numberOf)) {
    if (!collaborator.email) continue;
    const r = await notifyReviewed({
      to: collaborator.email,
      title,
      path,
      pageNumbers,
      reviewedBy: actor.name,
      decision,
      note: ctx.note || undefined,
    });
    if (r.delivered) emailed++;
    else if (r.error) emailErrors.push(`${collaborator.email}: ${r.error}`);
  }
  return { emailed, emailErrors };
}

/**
 * The audit trail, newest first — paginated with a `before` cursor like /chat.
 *
 * TIGHTER than the plan's "any member": a page-scoped collaborator sees only rows
 * for pages shared with them. Everywhere else in this router an unshared page is a
 * 404, so leaking "page 7 was approved" through the trail would be the one
 * inconsistency in an otherwise strict share-only model.
 */
router.get('/issues/:id/reviews', async (req, res) => {
  const uid = req.account!.id;
  const issue = await loadIssue(req.params.id);
  if (!issue || !roleOnMagazine(issue, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const match: Record<string, unknown> = { magazineId: String(issue._id), deletedAt: null };
  const visible = editablePageIds(issue, uid);
  if (visible !== 'all') match.pageId = { $in: visible.map(String) };
  if (typeof req.query.before === 'string' && req.query.before) match.at = { $lt: req.query.before };
  const rows = (await db.collection(COL.reviews).aggregate([
    { $match: match },
    { $sort: { at: -1 } },
    { $limit: limit + 1 },
  ])) as Doc[];
  const hasMore = rows.length > limit;
  const batch = rows.slice(0, limit);
  res.json({
    reviews: batch.map((r) => ({
      id: String(r._id),
      pageId: String(r.pageId ?? ''),
      pageNumber: typeof r.pageNumber === 'number' ? r.pageNumber : null,
      action: String(r.action ?? ''),
      from: r.from ?? null,
      to: r.to ?? null,
      actorName: String(r.actorName ?? ''),
      note: String(r.note ?? ''),
      at: String(r.at ?? ''),
    })),
    hasMore,
    oldestAt: batch.length > 0 ? String(batch[batch.length - 1]!.at ?? '') : null,
  });
});

// ── Page structure (owner only, serialised per issue) ───────────────────────

async function requireOwnedIssue(req: any, res: any): Promise<Doc | null> {
  const uid = req.account!.id;
  const doc = await loadIssue(req.params.id);
  if (!doc || !roleOnMagazine(doc, uid)) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  if (!isOwner(roleOnMagazine(doc, uid))) {
    res.status(403).json({ error: 'Only the owner can change page structure.' });
    return null;
  }
  if (isBusy(doc)) {
    res.status(409).json({ error: 'The magazine is still processing. Try again shortly.' });
    return null;
  }
  return doc;
}

// insert a blank page (at `index`, or appended)
router.post('/issues/:id/pages', async (req, res) => {
  const doc = await requireOwnedIssue(req, res);
  if (!doc) return;
  const out = await withIssueLock<StructResult>(doc._id, async () => {
    const current = await pagesFor(doc._id);
    if (current.length >= MAX_PAGES_PER_ISSUE) return { status: 409, error: `A magazine can have at most ${MAX_PAGES_PER_ISSUE} pages.` };
    const newId = await blankPage(doc._id);
    const at = Number(req.body?.index);
    const ids = current.map((p) => p._id);
    const pos = Number.isInteger(at) && at >= 0 && at <= ids.length ? at : ids.length;
    ids.splice(pos, 0, newId);
    await writeOrder(ids, current.map((p) => p._id));
    await db.collection(COL.magazines).updateOne(doc._id, { updatedAt: new Date().toISOString() });
    return { status: 201, pages: (await pagesFor(doc._id)).map((p) => pageSummary(p, doc)) };
  });
  if (out.error) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  res.status(out.status).json({ pages: out.pages });
});

// duplicate a page (deep copy, fresh element ids), inserted right after it
router.post('/issues/:id/pages/:pageId/duplicate', async (req, res) => {
  const doc = await requireOwnedIssue(req, res);
  if (!doc) return;
  const out = await withIssueLock<StructResult>(doc._id, async () => {
    const pages = await pagesFor(doc._id);
    const srcIdx = pages.findIndex((p) => p._id === req.params.pageId);
    if (srcIdx === -1) return { status: 404, error: 'Page not found' };
    if (pages.length >= MAX_PAGES_PER_ISSUE) return { status: 409, error: `A magazine can have at most ${MAX_PAGES_PER_ISSUE} pages.` };
    const src = pages[srcIdx]!;
    const now = new Date().toISOString();
    // Strip element ids so normalizeElements assigns fresh ones (also re-validates)
    // — EXCEPT page furniture, whose ids are the handle writeOrder re-numbers the
    // folio by. Ids only have to be unique within a page, so keeping them on a copy
    // is safe; regenerating them would freeze the duplicate's page number forever.
    const freshEls = normalizeElements(
      (Array.isArray(src.elements) ? src.elements : []).map((e: MagazineElement) =>
        // Drop-cap pieces keep their ids too: the dropcap- prefix is what tells the
        // Editor-in-Chief and refits that the three boxes are one paragraph.
        FURNITURE_IDS.includes(e.id) || isDropCapPiece(e.id) ? { ...e } : { ...e, id: undefined },
      ),
      pageDims(src),
    );
    const newId = await db.collection(COL.pages).insertOne({
      magazineId: doc._id,
      index: src.index,
      width: src.width,
      height: src.height,
      background: src.background,
      elements: freshEls,
      status: 'reviewed',
      selectedForPublish: src.selectedForPublish !== false,
      rev: 0,
      createdAt: now,
      updatedAt: now,
    });
    const ids = pages.map((p) => p._id);
    ids.splice(srcIdx + 1, 0, newId);
    await writeOrder(ids, pages.map((p) => p._id));
    await db.collection(COL.magazines).updateOne(doc._id, { updatedAt: now });
    return { status: 201, pages: (await pagesFor(doc._id)).map((p) => pageSummary(p, doc)) };
  });
  if (out.error) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  res.status(out.status).json({ pages: out.pages });
});

// delete a page (never the last one)
/**
 * Deleting a page a collaborator has SUBMITTED — decided: allow, but warn and notify.
 *
 * A first attempt is refused with a 409 naming who submitted it, so the owner is
 * told what they are about to discard; `?confirm=1` goes through. Only `submitted`
 * warns: an `approved` page was signed off by the owner themselves, so deleting it
 * needs no second opinion from them.
 */
type DeletePageResult = StructResult & {
  reason?: string;
  pageNumber?: number;
  submittedBy?: { name: string; email: string }[];
  /** Set when a submitted page WAS deleted — who to tell, once out of the lock. */
  notify?: { pageNumber: number; recipients: V2Collaborator[] };
};

router.delete('/issues/:id/pages/:pageId', async (req, res) => {
  const doc = await requireOwnedIssue(req, res);
  if (!doc) return;
  const confirmed = String(req.query.confirm ?? '') === '1';
  const actor = actorOf(req);
  const out = await withIssueLock<DeletePageResult>(doc._id, async () => {
    const pages = await pagesFor(doc._id);
    if (pages.length <= 1) return { status: 409, error: 'A magazine must have at least one page.' };
    const victimIndex = pages.findIndex((p) => p._id === req.params.pageId);
    if (victimIndex === -1) return { status: 404, error: 'Page not found' };
    const victim = pages[victimIndex]!;
    const pageNumber = victimIndex + 1;

    // Re-read inside the lock before consulting `collaborators` (see the prune below).
    const current = (await loadIssue(doc._id)) ?? doc;
    const wasSubmitted = reviewOf(victim) === 'submitted';
    // Narrow to the person who ACTUALLY submitted it, not everyone the page is shared
    // with. An 'all'-scoped collaborator is an assignee of every page, and telling them
    // "a page you had submitted was removed" about someone else's submission would
    // simply be false. If that person has since been un-shared they are nobody to
    // notify — they can no longer see the magazine at all.
    const submitterId = typeof victim.submittedBy === 'string' ? victim.submittedBy : '';
    const assignees = wasSubmitted ? assigneesOfPage(current, victim._id) : [];
    const interested = submitterId ? assignees.filter((c) => c.userId === submitterId) : assignees;
    if (wasSubmitted && !confirmed) {
      const who = interested.map((c) => c.displayName || c.email).filter(Boolean).join(', ');
      return {
        status: 409,
        error: `Page ${pageNumber} has been submitted for review${who ? ` by ${who}` : ''}. Deleting it discards that work.`,
        reason: 'page-submitted',
        pageNumber,
        submittedBy: interested.map((c) => ({ name: c.displayName, email: c.email })),
      };
    }
    // Audit BEFORE the delete, so the record of who submitted what outlives the
    // page it describes — afterwards there is nothing left to read a rev off.
    if (wasSubmitted) {
      await recordReviews(current, actor, 'page-removed', [{ page: victim, from: 'submitted', to: null, pageNumber }], '');
    }

    await db.collection(COL.pages).deleteOne(victim._id);
    await writeOrder(pages.filter((p) => p._id !== victim._id).map((p) => p._id), pages.map((p) => p._id));
    // Prune the deleted page from every collaborator's assignment. Without this the
    // id lingers in collaborators[].pageIds forever: harmless for access (a stale id
    // never matches a page) but it makes the share dialog and the review board report
    // "3 pages assigned" when one of them no longer exists.
    //
    // RE-READ the magazine AGAIN, immediately before the write. `doc` was loaded by
    // requireOwnedIssue BEFORE the lock, so pruning from it would write back a whole
    // `collaborators` array assembled from stale data — silently dropping a
    // collaborator added between the load and here (two owner tabs, or a share landing
    // mid-delete). Collaborator routes don't take this lock, so the read is repeated
    // here rather than reusing `current` from the top of the block: same care, and the
    // narrowest window we can get.
    const latest = (await loadIssue(doc._id)) ?? current;
    const pruned = pruneDeletedPageId(latest, victim._id);
    const prunedPending = prunePendingPageId(latest, victim._id);
    const update: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (pruned) update.collaborators = pruned;
    if (prunedPending) update.pendingCollaborators = prunedPending;
    await db.collection(COL.magazines).updateOne(doc._id, update);
    return {
      status: 200,
      pages: (await pagesFor(doc._id)).map((p) => pageSummary(p, doc)),
      ...(wasSubmitted && interested.length > 0 ? { notify: { pageNumber, recipients: interested } } : {}),
    };
  });
  if (out.error) {
    res.status(out.status).json({
      error: out.error,
      ...(out.reason ? { reason: out.reason, pageNumber: out.pageNumber, submittedBy: out.submittedBy } : {}),
    });
    return;
  }
  // Tell whoever submitted it — outside the lock, so a slow mail provider can't
  // hold up the next structural op on this issue. The delete is already committed,
  // so a failure is reported and never fatal.
  let emailed = 0;
  const emailErrors: string[] = [];
  if (out.notify) {
    const title = String(doc.title ?? 'Untitled magazine');
    const path = magazinePath(String(doc._id), 'v2');
    for (const c of out.notify.recipients) {
      if (!c.email) continue;
      const r = await notifyPageRemoved({
        to: c.email,
        title,
        path,
        pageNumbers: [out.notify.pageNumber],
        removedBy: actor.name,
      });
      if (r.delivered) emailed++;
      else if (r.error) emailErrors.push(`${c.email}: ${r.error}`);
    }
  }
  res.json({ pages: out.pages, emailed, emailErrors });
});

// reorder — move page from → to (array positions)
router.patch('/issues/:id/pages/reorder', async (req, res) => {
  const doc = await requireOwnedIssue(req, res);
  if (!doc) return;
  const out = await withIssueLock<StructResult>(doc._id, async () => {
    const pages = await pagesFor(doc._id);
    const from = Number(req.body?.from);
    const to = Number(req.body?.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= pages.length || to >= pages.length) {
      return { status: 400, error: 'from/to out of range' };
    }
    const ids = pages.map((p) => p._id);
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved!);
    await writeOrder(ids, pages.map((p) => p._id));
    await db.collection(COL.magazines).updateOne(doc._id, { updatedAt: new Date().toISOString() });
    return { status: 200, pages: (await pagesFor(doc._id)).map((p) => pageSummary(p, doc)) };
  });
  if (out.error) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  res.json({ pages: out.pages });
});

// generate & insert on-theme AI pages at `atIndex` (owner only). Flips the issue
// to 'processing' and designs/composes in the background (matching campaign-hq's
// "add pages matching theme"); the client polls GET /issues/:id. Structural ops
// are blocked while processing, so the background reindex can't interleave.
router.post('/issues/:id/pages/generate', rateLimit('mag2-generate', 10, 60_000), async (req, res) => {
  const doc = await requireOwnedIssue(req, res);
  if (!doc) return;
  if (!isAgentConfigured()) {
    res.status(503).json({ error: 'AI is not configured on this server.' });
    return;
  }
  const count = Number(req.body?.count);
  if (!Number.isInteger(count) || count < 1 || count > 12) {
    res.status(400).json({ error: 'count must be an integer 1–12.' });
    return;
  }
  const pages = await pagesFor(doc._id);
  if (pages.length + count > MAX_PAGES_PER_ISSUE) {
    res.status(409).json({ error: `A magazine can have at most ${MAX_PAGES_PER_ISSUE} pages.` });
    return;
  }
  const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim().slice(0, 400) : undefined;
  const at = Number(req.body?.atIndex);
  const atIndex = Number.isInteger(at) && at >= 0 && at <= pages.length ? at : pages.length;
  // A GENERATED PAGE IS ALWAYS AN INTERIOR PAGE — planPages emits INTERIOR_KINDS only,
  // never a cover. Inserting one at position 0 therefore put a two-column article in
  // front of the magazine AND repointed the issue's cover image at it, silently
  // replacing a cover the user had already approved. The chat assistant can propose an
  // atIndex, so this was reachable by asking for "a page at the front".
  //
  // Refused rather than quietly clamped to 1: the caller asked for something this
  // endpoint cannot do, and a silent shift is how you end up with the page in a place
  // nobody chose. An issue with no pages yet is the one case where 0 is simply the end.
  if (atIndex === 0 && pages.length > 0) {
    res.status(400).json({
      error: 'New AI pages are interior pages, so they cannot go in front of the cover. Insert after page 1, or edit the cover directly.',
    });
    return;
  }
  // ── "Add 2 pages from this PDF" ──
  //
  // The documents the new pages are built FROM, by id (`docIds`, or one `docId`), from
  // either store. Before this, no add-pages path could carry a document: the worker read
  // only the documents the issue was first generated from, so a PDF attached later never
  // reached the page writer and the pages came out of the theme (findings C19/C28).
  //
  // THE MAGAZINE IS THE ALLOW-LIST: each id is resolved through magazineDocument, which
  // only ever answers for this magazine's own documents. A source document goes to the
  // job by id (the worker retrieves its chunks per page); a chat attachment has no
  // chunks, so its stored text goes instead. One kind per build — the source resolver
  // lets ids win over text — so when both are named the read source documents are used
  // and the response says which were left out.
  const requestedDocs = parseDocIds(req.body);
  const sourceDocIds: string[] = [];
  const attachedTexts: { name: string; text: string }[] = [];
  const skippedDocs: string[] = [];
  for (const id of requestedDocs) {
    const found = await magazineDocument(String(doc._id), id);
    if (!found) {
      res.status(404).json({ error: 'That document is not in this magazine.', docId: id });
      return;
    }
    if (found.store === 'source') {
      // A document still being read has no chunks yet: building now would quietly write
      // the pages without it, which is the very thing this door exists to stop.
      const read = await getSourceDoc(found.docId);
      if (read && (read.status === 'queued' || read.status === 'reading')) {
        res.status(409).json({ error: `“${found.name}” is still being read — add the pages once it has finished (it shows as ready in Sources).` });
        return;
      }
      if (read && isReadable(read.status)) sourceDocIds.push(found.docId);
      else skippedDocs.push(found.name);
      continue;
    }
    const text = (await mediaDocumentText(String(doc._id), found.docId)).trim();
    if (text) {
      attachedTexts.push({ name: found.name, text });
      continue;
    }
    // A chat attachment the browser could not read (a scan) is still read page by page
    // through the source document registered over the same file. GET /sources no
    // longer lists that second row (it showed the file twice), so the attachment's own
    // id must reach its read pages.
    const linkedId = await linkedSourceDocId(String(doc._id), found.docId);
    const read = linkedId ? await getSourceDoc(linkedId) : null;
    if (read && (read.status === 'queued' || read.status === 'reading')) {
      res.status(409).json({ error: `“${found.name}” is still being read — add the pages once it has finished.` });
      return;
    }
    if (linkedId && read && isReadable(read.status)) sourceDocIds.push(linkedId);
    else skippedDocs.push(found.name);
  }
  if (requestedDocs.length > 0 && sourceDocIds.length === 0 && attachedTexts.length === 0) {
    res.status(422).json({
      error: `${skippedDocs.length === 1 ? `“${skippedDocs[0]}” has` : 'Those documents have'} no readable text stored (a scan, or a picture of text), so no pages can be written from ${skippedDocs.length === 1 ? 'it' : 'them'}. Attach a PDF with selectable text, or describe the pages in the topic.`,
    });
    return;
  }
  if (sourceDocIds.length > 0) skippedDocs.push(...attachedTexts.map((d) => d.name));
  const sourceText = sourceDocIds.length === 0 && attachedTexts.length > 0 ? joinDocumentTexts(attachedTexts) : '';
  // The worker hands the document fields to generateMorePages (apps/worker/src/index.ts).
  const payload: JobPayloads['generatePages'] = {
    issueId: doc._id,
    count,
    topic,
    atIndex,
    prevStatus: String(doc.status),
    ...(sourceDocIds.length > 0 ? { docIds: sourceDocIds } : {}),
    ...(sourceText ? { sourceText } : {}),
  };
  await db.collection(COL.magazines).updateOne(doc._id, { status: 'processing', stage: 'Designing pages', updatedAt: new Date().toISOString() });
  await enqueueJob('generatePages', payload);
  const fresh = await loadIssue(doc._id);
  res.status(202).json({
    issue: fresh ? withViewer(fresh, req.account!.id) : { id: doc._id },
    ...(requestedDocs.length > 0
      ? { fromDocuments: { used: sourceDocIds.length + (sourceText ? attachedTexts.length : 0), ...(skippedDocs.length ? { skipped: skippedDocs } : {}) } }
      : {}),
  });
});

// ── Page content + elements (owner or assigned collaborator) ────────────────
// Addressed by STABLE page id so a concurrent reorder can't misdirect an edit.

async function loadEditablePage(req: any, res: any): Promise<{ issue: Doc; page: Doc } | null> {
  const uid = req.account!.id;
  const issue = await loadIssue(req.params.id);
  if (!issue || !roleOnMagazine(issue, uid)) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  const page = await pageById(req.params.pageId);
  if (!page || page.magazineId !== issue._id) {
    res.status(404).json({ error: 'Page not found' });
    return null;
  }
  // ONE gate for every write path — element add/patch/delete, the AI agent, and
  // Fill/Adjust. 403 means "not yours"; 409 means "yours, but not right now", which
  // is a state conflict the client resolves by acting, not by re-authenticating.
  const block = pageEditBlock(issue, uid, page._id, page);
  if (block === 'not-assigned') {
    res.status(403).json({ error: 'You can only edit the pages shared with you.' });
    return null;
  }
  if (block === 'page-submitted' || block === 'page-approved') {
    res.status(409).json({
      error:
        block === 'page-submitted'
          ? 'This page is submitted for review — ask the owner to reopen it.'
          : 'This page is approved — ask the owner to reopen it before editing.',
      reason: block,
    });
    return null;
  }
  return { issue, page };
}

/**
 * A locked element refuses edits and deletion. `locked` was declared on the model
 * (both server and web) but honoured NOWHERE — the CRUD, the agent's tools and the
 * canvas all ignored it, so the flag was inert while validateElements faithfully
 * stored it. An ignored guard is worse than an absent one.
 *
 * UNLOCKING is always allowed: a patch that sets `locked: false` passes through, so
 * an element can never be stranded (there is no lock affordance in the inspector
 * yet, so today this is only reachable via the API).
 */
function isLockedAgainst(stored: MagazineElement, partial?: Record<string, unknown>): boolean {
  if (stored.locked !== true) return false;
  return !(partial && partial.locked === false);
}

/** Parse & require an integer `rev` from the body (concurrency token). */
function requireRev(req: any, res: any): number | null {
  const rev = Number(req.body?.rev);
  if (!Number.isInteger(rev)) {
    res.status(400).json({ error: 'A numeric page `rev` is required for element writes.' });
    return null;
  }
  return rev;
}

// get one page's full element payload. Share-only: owner/collaborator, and a
// page-scoped collaborator only for pages shared with them. 404 (not 403) so an
// unshared page's existence isn't revealed.
router.get('/issues/:id/pages/:pageId', async (req, res) => {
  const uid = req.account!.id;
  const issue = await loadIssue(req.params.id);
  if (!issue || !roleOnMagazine(issue, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const page = await pageById(req.params.pageId);
  // canVIEWPage, not canEditPage: a collaborator must still be able to read a page
  // they have submitted — to check what they sent, or to read the feedback on it.
  // Gating reads on the edit rule would 404 their own submitted work.
  if (!page || page.magazineId !== issue._id || !canViewPage(issue, uid, page._id)) {
    res.status(404).json({ error: 'Page not found' });
    return;
  }
  res.json({ page: project(page) });
});

// add one element (atomic CAS on page rev)
router.post('/issues/:id/pages/:pageId/elements', async (req, res) => {
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const rev = requireRev(req, res);
  if (rev === null) return;
  const { page } = ctx;
  if ((page.rev ?? 0) !== rev) {
    res.status(409).json({ error: 'This page changed since you loaded it.', page: project(page) });
    return;
  }
  const els: MagazineElement[] = Array.isArray(page.elements) ? page.elements : [];
  if (els.length >= MAX_ELEMENTS_PER_PAGE) {
    res.status(409).json({ error: `A page can have at most ${MAX_ELEMENTS_PER_PAGE} elements.` });
    return;
  }
  // A RESTORE add is undo putting back an element that was just deleted (by the
  // user or by the assistant). It has to keep the original id — the undo/redo
  // stacks name elements by id, so a re-created element with a fresh id would turn
  // every other entry that mentions it into a ghost, and redo could not find it
  // again. `source` is preserved for the same reason: an AI-added element that is
  // undone and redone must not quietly become 'manual'.
  //
  // It can only ever CREATE: an id already on the page is refused, so this can't be
  // used to overwrite an existing element. Everything else still goes through
  // normalizeElements, so the geometry/sanitising guardrails are unchanged.
  //
  // `source`: an element the AI placed (a staged proposal the user applied, a chart
  // The Stable Hand added) keeps 'ai-agent' when the client says so; anything else is
  // 'manual', and nothing added here can claim 'extracted'. Forcing every add to
  // 'manual' made one applied suggestion switch Adjust off for the whole page, since
  // Adjust leaves hand-placed layouts alone (C51 / B5).
  //
  // `zIndex`: a body that names none goes ON TOP of the page. It used to default to 0,
  // the bottom of a generated page's stack, where a new photo or caption is drawn under
  // the panels and pictures it overlaps. A body that names one keeps it (undo restores
  // and deliberate layering).
  const raw = (req.body?.element && typeof req.body.element === 'object' ? req.body.element : {}) as Record<string, unknown>;
  const restoreId = req.body?.restore === true && typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 64) : null;
  if (restoreId && els.some((e) => e.id === restoreId)) {
    res.status(409).json({ error: 'That element is already on the page.', page: project(page) });
    return;
  }
  const onTop = restoreId ? undefined : zIndexForAdd(raw.zIndex, els);
  const [created] = normalizeElements(
    [{ ...raw, id: restoreId ?? undefined, source: addedElementSource(raw.source, !!restoreId), ...(onTop !== undefined ? { zIndex: onTop } : {}) }],
    pageDims(page),
  );
  if (!created) {
    res.status(400).json({ error: 'Invalid element' });
    return;
  }
  const now = new Date().toISOString();
  const ok = await db
    .collection(COL.pages)
    .updateOneIf(page._id, { rev }, { elements: [...els, created], rev: rev + 1, updatedAt: now });
  if (!ok) {
    const fresh = await pageById(page._id);
    res.status(409).json({ error: 'This page changed since you loaded it.', page: fresh ? project(fresh) : null });
    return;
  }
  res.status(201).json({ element: created, rev: rev + 1 });
});

// patch one element — the hot path (atomic CAS on page rev)
router.patch('/issues/:id/pages/:pageId/elements/:elementId', async (req, res) => {
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const rev = requireRev(req, res);
  if (rev === null) return;
  const { page } = ctx;
  if ((page.rev ?? 0) !== rev) {
    res.status(409).json({ error: 'This page changed since you loaded it.', page: project(page) });
    return;
  }
  const els: MagazineElement[] = Array.isArray(page.elements) ? page.elements : [];
  const idx = els.findIndex((e) => e.id === req.params.elementId);
  if (idx === -1) {
    res.status(404).json({ error: 'Element not found' });
    return;
  }
  const partial = (req.body?.patch && typeof req.body.patch === 'object' ? req.body.patch : {}) as Record<string, unknown>;
  if (isLockedAgainst(els[idx]!, partial)) {
    res.status(403).json({ error: 'That element is locked. Unlock it first.' });
    return;
  }
  const updated = normalizeElementPatch(els[idx]!, partial, pageDims(page));
  if (!updated) {
    res.status(400).json({ error: 'Invalid element patch' });
    return;
  }
  const next = els.slice();
  next[idx] = updated;
  const now = new Date().toISOString();
  const ok = await db.collection(COL.pages).updateOneIf(page._id, { rev }, { elements: next, rev: rev + 1, updatedAt: now });
  if (!ok) {
    const fresh = await pageById(page._id);
    res.status(409).json({ error: 'This page changed since you loaded it.', page: fresh ? project(fresh) : null });
    return;
  }
  res.json({ element: updated, rev: rev + 1 });
});

// delete one element (atomic CAS on page rev)
router.delete('/issues/:id/pages/:pageId/elements/:elementId', async (req, res) => {
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const rev = requireRev(req, res);
  if (rev === null) return;
  const { page } = ctx;
  if ((page.rev ?? 0) !== rev) {
    res.status(409).json({ error: 'This page changed since you loaded it.', page: project(page) });
    return;
  }
  const els: MagazineElement[] = Array.isArray(page.elements) ? page.elements : [];
  const victim = els.find((e) => e.id === req.params.elementId);
  if (!victim) {
    res.status(404).json({ error: 'Element not found' });
    return;
  }
  if (isLockedAgainst(victim)) {
    res.status(403).json({ error: 'That element is locked. Unlock it first.' });
    return;
  }
  const next = els.filter((e) => e.id !== req.params.elementId);
  const now = new Date().toISOString();
  const ok = await db.collection(COL.pages).updateOneIf(page._id, { rev }, { elements: next, rev: rev + 1, updatedAt: now });
  if (!ok) {
    const fresh = await pageById(page._id);
    res.status(409).json({ error: 'This page changed since you loaded it.', page: fresh ? project(fresh) : null });
    return;
  }
  res.json({ ok: true, rev: rev + 1 });
});

/**
 * The page-background allow-list for one stored page, as a predicate: the magazine's
 * library is read once, then agentPanelPure.backgroundUrlAllowed decides each url. Used
 * by the background PATCH and by the agent route for a staged background the client
 * sends back (which the server's Chromium would otherwise render from any address).
 */
async function backgroundAllowList(page: Doc): Promise<(url: string) => boolean> {
  const library = ((await db.collection(COL.media).find({ magazineId: page.magazineId })) as Doc[])
    .filter((m) => isPlaceableMedia(m as { kind?: string; url?: string }) && typeof m.url === 'string')
    .map((m) => String(m.url));
  const onPage = (Array.isArray(page.elements) ? (page.elements as { type?: string; image?: { url?: unknown } }[]) : [])
    .filter((e) => e?.type === 'image' && typeof e.image?.url === 'string')
    .map((e) => String(e.image!.url));
  const current = page.background && typeof page.background === 'object' ? (page.background as { type?: string; value?: string }) : null;
  return (url: string) =>
    backgroundUrlAllowed(url, {
      magazineId: String(page.magazineId),
      current,
      libraryUrls: library,
      pageImageUrls: onPage,
      keyOf: (u) => storage.keyFromUrl(u),
    }) !== null;
}

// set one page's BACKGROUND (atomic CAS on page rev) — the paper behind every element.
//
// The panel could always change it; neither assistant could, so "make pages 7 to 16
// blank" left the beige ground on every page the user had emptied ("the background is
// a separate setting that I can't change"). The Studio stages a 'set-background'
// change and the web applies it here, through the same edit gate and rev guard as
// every element write.
//
// Body: { rev, background: { type: 'color', value: '#rrggbb' } | { type: 'image', value:
// <a picture of THIS magazine> } | { type: 'none' } } → { page }. 'none' is plain white.
router.patch('/issues/:id/pages/:pageId/background', async (req, res) => {
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const rev = requireRev(req, res);
  if (rev === null) return;
  const { page } = ctx;
  if ((page.rev ?? 0) !== rev) {
    res.status(409).json({ error: 'This page changed since you loaded it.', page: project(page) });
    return;
  }
  const ask = parseBackgroundAsk(req.body?.background);
  if (!ask) {
    res.status(400).json({
      error: 'A background is { type: "color", value: "#rrggbb" }, { type: "image", value: a picture url from this magazine } or { type: "none" }.',
    });
    return;
  }
  if (ask.type === 'image') {
    // THE MAGAZINE IS THE ALLOW-LIST. A page background is drawn by the PDF export on
    // the server, so it must be a public picture this magazine already holds — never an
    // arbitrary url. One rule shared with the Studio (agentPanelPure.backgroundUrlAllowed):
    // the page's current picture, a library picture, a picture already on this page, or
    // one of this magazine's own page-background rasters. The last is what makes UNDO
    // work on an imported or copied PDF page: its artwork is the worker's raster, never a
    // media row, so putting it back after "clear the background" used to be refused.
    const allowed = await backgroundAllowList(page);
    if (!allowed(ask.value ?? '')) {
      res.status(400).json({ error: 'That picture is not in this magazine’s media library.' });
      return;
    }
  }
  const background = storedBackground(ask);
  const now = new Date().toISOString();
  const ok = await db.collection(COL.pages).updateOneIf(page._id, { rev }, { background, rev: rev + 1, updatedAt: now });
  if (!ok) {
    const fresh = await pageById(page._id);
    res.status(409).json({ error: 'This page changed since you loaded it.', page: fresh ? project(fresh) : null });
    return;
  }
  const fresh = await pageById(page._id);
  res.json({ page: project(fresh ?? { ...page, background, rev: rev + 1, updatedAt: now }) });
});

// AI editing agent for one page — the model calls tools that STAGE proposals
// (never writes); returns { reply, proposals }. The client applies each proposal
// through the element CRUD above (rev-guarded), so the same guardrails apply.
router.post('/issues/:id/pages/:pageId/agent', rateLimit('mag2-agent', 20, 60_000), async (req, res) => {
  if (!isAgentConfigured()) {
    res.status(503).json({ error: 'AI is not configured on this server.' });
    return;
  }
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const { page } = ctx;
  const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
  if (messages.length === 0) {
    res.status(400).json({ error: 'A message is required' });
    return;
  }
  const selectedElementId = typeof req.body?.selectedElementId === 'string' ? req.body.selectedElementId : undefined;
  const sourceText = typeof req.body?.sourceText === 'string' ? req.body.sourceText.slice(0, 60_000) : undefined;
  // Images the user attached this turn (already persisted to the media library by
  // the client). Prompt context only — the placement tools re-validate every url
  // against the media library, so a bogus url here can never reach a page.
  // Each keeps the pixel size the browser measured and whether it looked like a designed
  // picture (a chart, a logo), so the assistant can place it whole in a box of its own
  // shape. Hints only: a size that is not two plausible whole numbers is dropped.
  const attachedImages: AttachedImage[] = (Array.isArray(req.body?.attachedImages) ? req.body.attachedImages : [])
    .filter((a: unknown): a is { url: string; name?: string; width?: unknown; height?: unknown; graphic?: unknown } => !!a && typeof (a as { url?: unknown }).url === 'string')
    .slice(0, 6)
    .map((a: { url: string; name?: string; width?: unknown; height?: unknown; graphic?: unknown }) => {
      const size = plausibleSize(a.width, a.height);
      return {
        url: a.url.slice(0, 2000),
        name: typeof a.name === 'string' ? a.name.slice(0, 200) : 'image',
        ...(size ? { width: size.width, height: size.height } : {}),
        ...(a.graphic === true ? { graphic: true } : {}),
      };
    });
  // Documents the user attached this turn (already uploaded to the magazine's library
  // by the client). Each id is checked against THIS magazine's documents; one that does
  // not resolve is dropped, not trusted. They are stored on the user's chat row and
  // tagged into the model's view of the turn, so on a later turn "the PDF" still names
  // a document the assistant can read (C12/C27).
  const attachedDocs: AttachedDoc[] = [];
  for (const d of parseAttachedDocs(req.body?.attachedDocs)) {
    const found = await magazineDocument(String(page.magazineId), d.id);
    if (found) attachedDocs.push({ id: found.docId, name: found.name });
  }
  // Changes an earlier turn staged and the user has not applied yet. The agent replays
  // them onto its working copy so this turn builds on them, and returns them with its
  // own — the client's tray used to be REPLACED by each turn's list, losing them (C05).
  // pendingFromWire puts back what the shared parser does not keep yet: a staged
  // background change, a reorder's destination page and a change's group. A staged
  // background PICTURE must pass the same allow-list as the background PATCH: the turn
  // renders the working page in the server's Chromium (check_page, look_at_page), so an
  // unchecked url here would be a server-side fetch of any address the client named.
  const rawPending: unknown = req.body?.pendingProposals;
  const pendingParsed = parsePendingProposals(rawPending, { normalizeReading: normalizeLayoutReading });
  const allowBackground = pendingParsed.some((p) => p.kind === 'set-background') || (Array.isArray(rawPending) && rawPending.some((p) => (p as { kind?: unknown })?.kind === 'set-background'))
    ? await backgroundAllowList(page)
    : () => false;
  const pendingProposals = pendingFromWire(pendingParsed, rawPending, { allowImage: allowBackground });
  // ── The thread this turn belongs to ──
  //
  // HISTORY COMES FROM THE THREAD, NOT FROM THE CLIENT. The client used to post its
  // whole in-memory transcript and the server sent that to the model, which is how
  // turns about page 7 — written by somebody else — ended up in the prompt when you
  // asked about page 2 (review finding M3). Now the client sends one new message and
  // a threadId, and the server reads that thread's own history back.
  //
  // A missing or unusable threadId CREATES a thread rather than failing: a stale tab
  // must degrade into a fresh chat, never into an error.
  const wanted = typeof req.body?.threadId === 'string' ? req.body.threadId.trim() : '';
  const uid = req.account!.id;
  let thread: Doc | null = null;
  if (wanted && wanted !== LEGACY_THREAD_ID) {
    const found = await db.collection(COL.threads).findById(wanted);
    const here = found && String(found.magazineId) === String(page.magazineId);
    // NAMING A THREAD YOU MAY NOT WRITE TO IS REFUSED, NOT REDIRECTED. Degrading to
    // a fresh thread is right for a threadId that no longer exists (a stale tab);
    // it is wrong here, because the turn would be persisted somewhere other than
    // where the caller asked to put it and the reply would look like it landed.
    //
    // Writing needs the CREATOR. The magazine owner can read a contributor's thread
    // but must not speak into it — the assistant is a 1:1 conversation, and a second
    // voice would surface in the creator's next prompt as if they had said it.
    if (here && !canWriteThread(found, uid)) {
      res.status(403).json({
        error: 'This chat belongs to someone else. Start your own chat, or send the page back for changes.',
        reason: 'thread-not-yours',
      });
      return;
    }
    if (here) thread = found;
  } else if (wanted === LEGACY_THREAD_ID) {
    // The legacy log has no author, so there is nobody to continue as. A new thread
    // is the honest landing place, and the client's composer is disabled there anyway.
    thread = null;
  }
  const newUserText = (() => {
    const last = [...messages].reverse().find((m: { role?: string; content?: unknown }) => m?.role === 'user');
    return last && typeof last.content === 'string' ? last.content : '';
  })();
  if (!thread) {
    const now = new Date().toISOString();
    const id = await db.collection(COL.threads).insertOne({
      magazineId: page.magazineId,
      userId: uid,
      userName: req.account!.name || req.account!.email || 'Someone',
      title: titleFromMessage(newUserText),
      startedOnPageId: page._id,
      startedOnPageIndex: Number(page.index) || 0,
      lastMessageAt: now,
      messageCount: 0,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    thread = (await db.collection(COL.threads).findById(id)) ?? { _id: id, userId: uid, messageCount: 0 };
  }
  const threadId = String(thread._id);

  // This thread's own history, oldest→newest, capped the same way the agent caps it.
  // Turns from a DIFFERENT page are labelled, because a thread follows a train of
  // thought across pages ("keep the voice we used on page 2") and without the label
  // the model cannot tell what "it" referred to two turns ago.
  const priorRows = (await db.collection(COL.chat).aggregate([
    { $match: { threadId, deletedAt: null } },
    { $sort: { createdAt: -1 } },
    { $limit: 30 },
  ])) as Doc[];
  const thisPageIndex = Number(page.index) || 0;
  const priorOldestFirst = priorRows.reverse();
  // A user turn that attached documents carries "[attached document “X.pdf” (docId …)]",
  // so "it" and "the PDF" on a later turn still resolve to a document id. And when the
  // last turn staged changes here that are no longer waiting, history says so (C05).
  const history = withStagedOutcome(
    priorOldestFirst.map((m) => historyEntry(m, thisPageIndex)),
    priorOldestFirst,
    { pageId: String(page._id), pendingCount: pendingProposals.length },
  );

  // ── The document this turn is about, when it attached none ──
  //
  // A document's text used to ride along ONLY with the message it was attached to, so
  // "now add the race results from the PDF" on the next turn had nothing to work from
  // (C27). When this turn sent no text but names a document ("the PDF", "the report",
  // "the figures"), the text of the document attached most recently in THIS thread is
  // read back from the library — a chat attachment keeps the text the browser
  // extracted on its media row. A turn that never mentions a document does not pay for
  // one; the Studio's read_document tool covers everything else.
  let turnSourceText = sourceText;
  if (!turnSourceText) {
    const named = attachedDocs[0] ?? (refersToDocument(newUserText) ? latestAttachedDoc(priorOldestFirst) : null);
    if (named) {
      const text = (await mediaDocumentText(String(page.magazineId), named.id)).trim();
      if (text) turnSourceText = text.slice(0, 60_000);
    }
  }

  // ── What the assistant knows about the WHOLE magazine ──
  //
  // It used to receive this page's elements and "page N of T" — nothing else.
  // Every cross-page ask ("what's on page 5?", "keep it consistent with the
  // cover") was unanswerable, which read as "the AI can't see my magazine".
  // Now it gets the issue's identity plus one line per page (the same digest
  // the add-pages planner reads), and a read-only get_page tool — SCOPED to
  // the pages this caller may see, so a page-scoped collaborator's assistant
  // is exactly as blind as the collaborator's own screen.
  const allPages = await pagesFor(page.magazineId);
  const myVisiblePages = visiblePages(ctx.issue, uid, allPages).sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
  const issueTheme = ((ctx.issue as { genTheme?: { title?: string; subtitle?: string } }).genTheme ?? {});
  const pageLines = myVisiblePages.map((p) => {
    const line = pagesAlreadyIn([p as { elements?: unknown }])[0] ?? '';
    return `Page ${(Number(p.index) || 0) + 1}: ${line || '(no headline yet)'}`;
  });

  // The new message as the model sees it: the user's words plus the tag of any document
  // attached with them, so the docId is in front of the model on THIS turn as well
  // (read_document, add_content_pages from a document). The thread stores the words
  // and the attachments separately, so the transcript shows what the user typed.
  const docTag = attachedDocsTag(attachedDocs);
  const turnText = docTag ? `${newUserText}${newUserText ? ' ' : ''}${docTag}` : newUserText;

  // The pictures whose own pixel size the library records (uploads since sizes were
  // kept, drawn charts), so the assistant can make a box exactly a picture's shape —
  // "resize each image box to its own ratio" used to be guessed. Only the fields that
  // matter are read: document rows carry their whole text.
  const imageSizes = await mediaImageSizes(String(page.magazineId));

  // Each attached document REGISTERED as one of the magazine's readable documents: a
  // PDF attached in the chat is also queued to be read page by page, so a later message
  // can read it by page and a scan gets read at all. The assistant then confirms it is
  // saved — it used to answer "I can't store or attach files myself" about a file that
  // was already stored (2026-11-15). Done here, after the thread checks above (which
  // can refuse the turn), so a refused turn registers nothing; never a reason to fail it.
  const attachedDocStates: AttachedDocState[] = [];
  for (const d of attachedDocs) {
    let state = { readable: false, reading: false };
    try {
      state = await registerAttachedDocument(String(page.magazineId), d.id, uid);
    } catch (err) {
      console.warn('[magazineV2] registering an attached document failed:', err instanceof Error ? err.message : err);
    }
    attachedDocStates.push({ docId: d.id, name: d.name, readable: state.readable, reading: state.reading });
  }

  try {
    const agentOpts: Parameters<typeof runPageAgent>[0] = {
      messages: [...history, { role: 'user' as const, content: turnText }],
      page: {
        width: Number(page.width) || PAGE_W,
        height: Number(page.height) || PAGE_H,
        elements: Array.isArray(page.elements) ? (page.elements as MagazineElement[]) : [],
        index: Number(page.index) || 0,
        // The page's own ground — the look renders it, and the check judges text
        // contrast against it.
        background: previewBackground(page.background),
        // A copied scan's words are part of its background picture (C33): the agent
        // says so instead of claiming the page has no text or editing nothing.
        ...(page.notice === 'scanned' || page.notice === 'no-text' ? { notice: page.notice as string } : {}),
      },
      // The issue's palette and fonts, so a chart (or new text) is drawn in the
      // magazine's own look.
      theme: (ctx.issue as { genTheme?: unknown }).genTheme,
      pendingProposals,
      magazineId: page.magazineId,
      selectedElementId,
      sourceText: turnSourceText,
      attachedImages: attachedImages.length > 0 ? attachedImages : undefined,
      attachedDocs: attachedDocStates,
      imageSizes,
      pageCount: allPages.length,
      issue: {
        title: String(ctx.issue.title || issueTheme.title || 'Untitled Magazine'),
        subtitle: issueTheme.subtitle ? String(issueTheme.subtitle) : undefined,
        pageLines,
      },
      readablePageIds: myVisiblePages.map((p) => String(p._id)),
      // Only the owner may add/remove/reorder pages, so only the owner is offered
      // the tools that stage those changes. Without this the model happily proposes
      // "add a page" to a contributor, the apply hits an owner-only endpoint, and the
      // client's keep-going `catch` swallows the 403 — "Applied the assistant's
      // changes", nothing changed.
      canEditStructure: isOwner(roleOnMagazine(ctx.issue, req.account!.id)),
    };
    // The reply carries `check` (the page check's NEW errors after the turn's changes,
    // only when there are any), `pendingMerged` / `pendingDropped` (the waiting changes
    // it was sent, replayed) and `staged` (what waits for Apply, counted from the
    // proposals) straight through the spread below.
    const turn = await runPageAgent(agentOpts);
    // Persist both turns INTO THIS THREAD (page-tagged) so the conversation
    // survives reloads. Best-effort: a persistence hiccup must not fail a reply the
    // user already received.
    let wrote = 0;
    try {
      const t0 = Date.now();
      if (newUserText.trim()) {
        await db.collection(COL.chat).insertOne({
          threadId,
          userId: uid,
          magazineId: page.magazineId,
          pageId: page._id,
          pageIndex: thisPageIndex,
          role: 'user',
          content: newUserText.slice(0, 8000),
          // Images AND documents: a document row keeps its docId, which is what lets a
          // later turn's history name it and the transcript's chip survive a reload.
          ...(attachedImages.length > 0 || attachedDocs.length > 0
            ? {
                attachments: [
                  ...attachedImages.map((a: { url: string; name: string }) => ({ name: a.name, isImage: true, url: a.url })),
                  ...attachedDocs.map((d) => ({ name: d.name, isImage: false, docId: d.id })),
                ],
              }
            : {}),
          deletedAt: null,
          createdAt: new Date(t0).toISOString(),
        });
        wrote++;
      }
      await db.collection(COL.chat).insertOne({
        threadId,
        userId: uid,
        magazineId: page.magazineId,
        pageId: page._id,
        pageIndex: thisPageIndex,
        role: 'assistant',
        content: String(turn.reply ?? '').slice(0, 20000),
        // How many changes this turn left waiting for Apply — so the NEXT turn can tell
        // the model they were applied or discarded once the client stops sending them
        // back (withStagedOutcome). Not shown in the transcript.
        staged: Array.isArray(turn.proposals) ? turn.proposals.length : 0,
        deletedAt: null,
        createdAt: new Date(t0 + 1).toISOString(), // +1ms so it sorts AFTER the user turn
      });
      wrote++;
      // Keep the list's sort key and count current. Title too, but ONLY while the
      // thread is still unnamed: re-deriving it from every message would rename a
      // chat under the user each turn, and a title they typed must never be lost.
      const prior = typeof thread.messageCount === 'number' ? thread.messageCount : 0;
      const update: Record<string, unknown> = {
        lastMessageAt: new Date(t0 + 1).toISOString(),
        messageCount: prior + wrote,
        updatedAt: new Date(t0 + 1).toISOString(),
      };
      if (prior === 0 && (!thread.title || thread.title === 'New chat') && newUserText.trim()) {
        update.title = titleFromMessage(newUserText);
      }
      await db.collection(COL.threads).updateOne(threadId, update);
    } catch (persistErr) {
      console.warn('[magazineV2] chat persist failed (reply still delivered):', persistErr instanceof Error ? persistErr.message : persistErr);
    }
    // `threadId` goes back so a client that started without one adopts the thread
    // the server just created, instead of making a new one on every turn.
    res.json({ ...turn, threadId });
  } catch (err) {
    console.error('[magazineV2] agent error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'The assistant hit a snag. Please try again.' });
  }
});

// ── Chat threads ────────────────────────────────────────────────────────────
//
// One conversation per thread, owned by whoever started it. Read = the creator or
// the magazine owner; write = the creator only. See lib/magazineV2/threads.ts —
// the two access functions live there so these routes cannot disagree with the
// agent route about who may do what.
//
// `GET /issues/:id/chat` USED TO LIVE HERE and is gone. It returned every message
// in the magazine to anyone with access — including messages about pages a
// page-scoped collaborator cannot open. Keeping it as a deprecated alias would
// have kept that hole open indefinitely; the client ships in the same deploy.

/** One message on the wire. */
const chatMessage = (m: Doc) => ({
  id: String(m._id),
  role: m.role === 'assistant' ? 'assistant' : 'user',
  content: String(m.content ?? ''),
  pageIndex: typeof m.pageIndex === 'number' ? m.pageIndex : null,
  attachments: Array.isArray(m.attachments) ? m.attachments : undefined,
  createdAt: String(m.createdAt ?? ''),
});

/** Membership + owner flag, or null once a 404 has been sent. */
async function loadChatCtx(req: Request, res: Response): Promise<{ issue: Doc; uid: string; owner: boolean } | null> {
  const uid = req.account!.id;
  const issue = await loadIssue(String(req.params.id));
  const role = issue ? roleOnMagazine(issue, uid) : null;
  if (!issue || !role) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  return { issue, uid, owner: isOwner(role) };
}

/**
 * Load a thread the caller may READ, or 404.
 *
 * `write: true` narrows it to the creator. The refusal is a 404 in both cases:
 * a 403 on someone else's thread would confirm it exists, and the id is guessable.
 */
async function loadThread(
  req: Request,
  res: Response,
  opts: { write?: boolean } = {},
): Promise<{ issue: Doc; uid: string; owner: boolean; thread: Doc } | null> {
  const ctx = await loadChatCtx(req, res);
  if (!ctx) return null;
  const thread = await db.collection(COL.threads).findById(String(req.params.threadId));
  const belongs = thread && String(thread.magazineId) === String(ctx.issue._id);
  const allowed = belongs && (opts.write ? canWriteThread(thread, ctx.uid) : canReadThread(thread, ctx.uid, ctx.owner));
  if (!allowed) {
    res.status(404).json({ error: 'Chat not found' });
    return null;
  }
  return { ...ctx, thread: thread! };
}

// The thread list. A collaborator gets their own; the owner gets everyone's, each
// row carrying who started it so the panel can group them.
router.get('/issues/:id/threads', async (req, res) => {
  const ctx = await loadChatCtx(req, res);
  if (!ctx) return;
  const match: Record<string, unknown> = { magazineId: ctx.issue._id, deletedAt: null };
  if (!ctx.owner) match.userId = ctx.uid;
  const rows = (await db.collection(COL.threads).aggregate([
    { $match: match },
    { $sort: { lastMessageAt: -1 } },
    { $limit: 200 },
  ])) as Doc[];
  const threads = rows.map((t) => threadSummary(t, ctx.uid));

  // Messages written before threads existed have no userId, so they can be shown
  // but never attributed. One synthesised read-only row, owner-only, assembled at
  // read time — no migration writes anything. Counted in the same round trip.
  if (ctx.owner) {
    const legacy = (await db.collection(COL.chat).aggregate([
      { $match: { magazineId: ctx.issue._id, threadId: null, deletedAt: null } },
      { $group: { _id: null, count: { $sum: 1 }, last: { $max: '$createdAt' } } },
    ])) as Doc[];
    const row = legacy[0];
    if (row && Number(row.count) > 0) threads.push(legacyThreadSummary(Number(row.count), String(row.last ?? '')));
  }
  res.json({ threads });
});

// NOTE: there is no POST /threads. A chat is created by its FIRST TURN (see the
// agent route above), because an empty conversation nobody has spoken in is not
// worth a document — and an endpoint the client never calls is the same species of
// dead surface as a permission that gates nothing.
// Rename. Creator only — the owner can read a thread but not retitle it.
router.patch('/issues/:id/threads/:threadId', async (req, res) => {
  const ctx = await loadThread(req, res, { write: true });
  if (!ctx) return;
  const title = cleanTitle(req.body?.title);
  if (!title) {
    res.status(400).json({ error: 'A title is required.' });
    return;
  }
  await db.collection(COL.threads).updateOne(ctx.thread._id, { title, updatedAt: new Date().toISOString() });
  const fresh = await db.collection(COL.threads).findById(ctx.thread._id);
  res.json({ thread: threadSummary(fresh ?? ctx.thread, ctx.uid) });
});

// Delete a chat and everything in it. Creator only.
router.delete('/issues/:id/threads/:threadId', async (req, res) => {
  const ctx = await loadThread(req, res, { write: true });
  if (!ctx) return;
  const now = new Date().toISOString();
  await db.collection(COL.threads).deleteOne(ctx.thread._id);
  // Soft-delete the messages too, in ONE write. The db wrapper has no updateMany,
  // and a per-message loop would be N round trips on a long conversation — so this
  // is the raw driver, matching the `deletedAt` convention `find()` filters on.
  const raw = await rawCollection(COL.chat);
  await raw.updateMany({ threadId: String(ctx.thread._id), deletedAt: null }, { $set: { deletedAt: now } });
  res.json({ ok: true });
});

// One thread's transcript, oldest→newest. `before` (an ISO cursor) fetches the
// batch OLDER than it, so the panel pages history upward.
router.get('/issues/:id/threads/:threadId/messages', async (req, res) => {
  const threadId = String(req.params.threadId);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const match: Record<string, unknown> = { deletedAt: null };

  if (threadId === LEGACY_THREAD_ID) {
    // The pre-threads flat log. Owner only, because nothing in it can be
    // attributed — showing it to a collaborator would be handing them everyone's
    // old conversation, which is the leak this whole change exists to close.
    const ctx = await loadChatCtx(req, res);
    if (!ctx) return;
    if (!ctx.owner) {
      res.status(404).json({ error: 'Chat not found' });
      return;
    }
    match.magazineId = ctx.issue._id;
    match.threadId = null;
  } else {
    const ctx = await loadThread(req, res);
    if (!ctx) return;
    match.threadId = String(ctx.thread._id);
  }

  if (typeof req.query.before === 'string' && req.query.before) match.createdAt = { $lt: req.query.before };
  // Newest `limit` (+1 to detect more), then hand back oldest→newest for display.
  const rows = (await db.collection(COL.chat).aggregate([
    { $match: match },
    { $sort: { createdAt: -1 } },
    { $limit: limit + 1 },
  ])) as Doc[];
  const hasMore = rows.length > limit;
  const batch = rows.slice(0, limit).reverse();
  res.json({
    messages: batch.map(chatMessage),
    hasMore,
    oldestCreatedAt: batch[0]?.createdAt ?? null,
  });
});

// Per-page Fill / Adjust — a single-shot text pass. The server computes which
// text boxes qualify (empty and/or "crowded" = autoFit shrank below 85% of the
// designed size), asks the model to rewrite ONLY those, and returns { edits }.
// It never writes the DB; the client applies each edit through the element CRUD
// (undoable). Text only — geometry/images/QR untouched.
/**
 * Put this page into a layout read from a reference image (P2 of
 * docs/MAGAZINE-V2-LAYOUT-FROM-REFERENCE.md).
 *
 * Takes the READING the client already has (from POST /layout-reference) so a second
 * pass over the same picture costs nothing — and re-normalises it here, because
 * anything arriving from a client is untrusted no matter where it came from
 * originally. Pass `assetId` instead to read the image again.
 *
 * This REPLACES the page's elements, which the studio's undo stack does not cover, so
 * it is rev-guarded like every other page write: a stale rev means someone (or the
 * assistant) changed the page since it was loaded, and the reflow would be working
 * from content that has moved on.
 */
/**
 * What `applyReadingToPage` needs to put a rearranged page's running head and folio
 * back. Everything here is already on the two documents — a page stores its `index`,
 * and the issue stores the theme — which is why the reference path can restore chrome
 * without knowing the page's template kind (a page document has never recorded one).
 *
 * `refurnish` reads the section label off the page's own previous running head, so this
 * deliberately carries no `sectionTitle`.
 */
function furnitureContextFor(issue: Doc, page: Doc): RefurnishContext | undefined {
  const gt = (issue as unknown as { genTheme?: { title?: string; palette?: GenPalette; fonts?: GenFonts } }).genTheme;
  if (!gt?.palette || !gt?.fonts) return undefined; // no theme → no chrome to re-derive
  const index = Number(page.index);
  if (!Number.isInteger(index) || index < 0) return undefined;
  return {
    magazineTitle: String(gt.title || issue.title || ''),
    pageNumber: index + 1,
    palette: gt.palette,
    fonts: gt.fonts,
  };
}

router.post('/issues/:id/pages/:pageId/apply-layout', rateLimit('mag2-agent', 20, 60_000), async (req, res) => {
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const { issue, page } = ctx;
  const rev = requireRev(req, res);
  if (rev === null) return;
  if ((page.rev ?? 0) !== rev) {
    res.status(409).json({ error: 'This page changed since you loaded it.', page: project(page) });
    return;
  }

  // Either the reading the client is holding, or one read fresh from an asset.
  let reading = normalizeLayoutReading(req.body?.reading);
  if (!reading) {
    const assetId = typeof req.body?.assetId === 'string' ? req.body.assetId.trim() : '';
    if (!assetId) {
      res.status(400).json({ error: 'A layout `reading` or an `assetId` is required.' });
      return;
    }
    const asset = (await db.collection(COL.media).findById(assetId)) as Doc | null;
    if (!asset || asset.magazineId !== issue._id || asset.kind === 'doc' || !asset.url) {
      res.status(404).json({ error: 'That image is not in this magazine.' });
      return;
    }
    const out = await readLayoutImage(String(asset.url));
    if (!out.reading) {
      res.status(422).json({ error: out.error || 'Could not read a layout from that image.' });
      return;
    }
    reading = out.reading;
  }

  const genTheme = ((issue as unknown as { genTheme?: { title?: string; subtitle?: string; prompt?: string; palette?: Record<string, string>; fonts?: Record<string, string> } }).genTheme) ?? null;
  const pageShape = {
    width: Number(page.width) || undefined,
    height: Number(page.height) || undefined,
    background: page.background as { type?: string; value?: string } | undefined,
    elements: Array.isArray(page.elements) ? (page.elements as MagazineElement[]) : [],
  };

  // ── RECREATE, NOT REARRANGE ──
  // "Use this layout" CLEANS the page first and rebuilds it to MATCH the
  // reference (user direction 2026-08-17): same design, every text slot written
  // fresh — each draft guided by what the vision read in that region of the
  // image — with nothing of the old arrangement or copy carried over. The reflow
  // therefore runs against a BLANK page: no old text can claim a slot, and
  // nothing "stays out" (leftOver is zero by construction). The page's own
  // photos remain the image pool — they are this story's assets, and the
  // reference's photos are not ours to take — topped up from the media library
  // when the reference wants more. Best-effort: if drafting is unavailable or
  // fails, still-empty slots are pruned exactly as before, warnings and all.
  // The page's CHROME rides along — reflow ignores furniture by id, so it can
  // never claim a slot — because refurnish takes the running head's wording from
  // it, and the FOLIO must keep its id or renumberFolios can never find it again.
  const blank = {
    width: pageShape.width,
    height: pageShape.height,
    elements: pageShape.elements.filter((e) => FURNITURE_IDS.includes(e.id)),
  };
  /**
   * HOW FAITHFULLY, and it is the caller's call, because the two modes lose different
   * things (see `readingToExact`).
   *
   * 'exact' puts every region on the box it was read from: the reference's cross-axis
   * positions survive — a cover line in its right half stays in the right half — and an
   * unfillable slot leaves a hole rather than re-partitioning the page around it.
   * 'adapt' re-composes through the frame tree, which is what a reference of a
   * different shape, or a page carrying far more copy than the reference had, actually
   * needs.
   *
   * The default stays 'adapt': it is what a caller that says nothing has always been
   * getting, and it is the safer answer when nobody has said which job this is.
   *
   * READ HERE, ABOVE THE FILL, not beside the apply. `unfilledSlots` plans what copy to
   * draft and it has to plan against the geometry the page will actually be built with
   * — planning in adapt and building in exact drafts for slots that will not exist.
   */
  const fit: LayoutFit = req.body?.fit === 'exact' ? 'exact' : 'adapt';
  let extraFill: ExtraContent | undefined;
  const missing = unfilledSlots(reading, blank, fit);
  if (missing && (missing.texts.length > 0 || missing.images > 0)) {
    const extraImages: { url: string; assetId?: string; alt?: string }[] = [];
    if (missing.images > 0) {
      const seen = new Set<string>();
      const take = (url: string, assetId?: string, alt?: string) => {
        if (!url || seen.has(url) || extraImages.length >= missing.images) return;
        seen.add(url);
        extraImages.push({ url, ...(assetId ? { assetId } : {}), alt: alt ?? '' });
      };
      // The page's own photos first — the most relevant pictures for this story.
      for (const e of pageShape.elements) {
        if (e.type === 'image' && e.image?.url) {
          take(String(e.image.url), e.image.assetId ? String(e.image.assetId) : undefined, e.image.alt ? String(e.image.alt) : '');
        }
      }
      if (pageShape.background?.type === 'image' && pageShape.background.value) take(String(pageShape.background.value));
      if (extraImages.length < missing.images) {
        // Top up from the magazine's own library, BEST CANDIDATE FOR THIS PAGE FIRST.
        // This used to read the collection in storage order, so rebuilding page 3
        // could take page 12's photograph while page 3's own sat further down the
        // array. rankMediaForPage puts this page's own extracted assets first, then
        // everything else newest-first (uploads carry no pageIndex, so recency is the
        // only signal they have), and drops what may never be placed — a reference or
        // a doc — so neither can be reintroduced here. See media.ts.
        // forPhotoSlots: a drawn chart, a picture lifted out of an attached PDF (a logo,
        // a form header) or an AI illustration is placed only when someone asks for it
        // — never dropped into an empty photo slot because it is the newest row.
        const media = (await db.collection(COL.media).find({ magazineId: issue._id })) as Doc[];
        for (const m of rankMediaForPage(media as unknown as RankableMediaRow[], Number(page.index) || 0, { forPhotoSlots: true })) {
          take(String(m.url), String(m._id), typeof m.alt === 'string' ? m.alt : '');
        }
      }
    }
    let extraTexts: { role: string; text: string }[] = [];
    if (missing.texts.length > 0 && isAgentConfigured()) {
      // The page's current story goes in as its SUBJECT, so the fresh copy stays on what
      // this page was about rather than drifting to the magazine's brief at large. Not as
      // `existingText`: that list is "already on the page, do not repeat", and the page
      // is being cleared — passing it there would steer the drafts AWAY from the story.
      // The words themselves are still replaced (the rebuild is a recreate; see above).
      const story = pageStoryLine(pageShape.elements);
      const brief = genTheme?.prompt ? String(genTheme.prompt) : '';
      const subject = [story ? `This page's own story (stay on it): ${story}` : '', brief].filter(Boolean).join(' | ');
      extraTexts = await draftReferenceFill({
        title: String(issue.title || genTheme?.title || 'Untitled Magazine'),
        subtitle: genTheme?.subtitle ? String(genTheme.subtitle) : undefined,
        subject: subject || undefined,
        existingText: [],
        slots: missing.texts,
      });
    }
    if (extraTexts.length > 0 || extraImages.length > 0) extraFill = { texts: extraTexts, images: extraImages };
  }

  /**
   * THE STYLE COMES FROM THE PAGE AS IT STANDS, NOT FROM THE BLANK.
   *
   * `blank` above is the reflow's skeleton — it is deliberately stripped so no old copy
   * can claim a slot. It is NOT a description of how the page looks, and deriving the
   * look from it is what made every imported page come back as black type on white in
   * two default faces: `themeForPage` tallies the ink most words are set in and the face
   * of the largest line, and on a blanked page it tallies nothing.
   *
   * A page carries its own answer — `processPage` records real fontFamily/fontSize/color
   * per element from MuPDF — so `pageShape` (the page the user can actually see) is the
   * honest input, with the magazine's `genTheme` still winning where it exists.
   */
  const style = themeForPage(genTheme, pageShape);
  // Take the reference's own type unless the client says not to. Opt-OUT rather than
  // opt-in: adopting the reference's sizes, ink and weights is what "make this page
  // look like that one" plainly means, and a reading only carries type the model could
  // actually see — so a reference it could not read leaves the page's own alone
  // anyway. The escape hatch exists for the user who wants the arrangement and their
  // own typography.
  const adoptType = req.body?.adoptType !== false;
  // `fit` was read above the fill block — it decides what gets drafted as well as how
  // the page is built, and the two must agree.
  const applied = applyReadingToPage(reading, blank, style, furnitureContextFor(issue, page), extraFill, adoptType, fit);
  if (!applied.page) {
    // 422: the request and the server are both fine — this layout and this page
    // cannot be put together, and the sentence says which.
    res.status(422).json({ error: applied.why });
    return;
  }

  const now = new Date().toISOString();
  const ok = await db.collection(COL.pages).updateOneIf(page._id, { rev }, {
    elements: applied.page.elements,
    background: applied.page.background,
    rev: rev + 1,
    updatedAt: now,
  });
  if (!ok) {
    const fresh = await pageById(page._id);
    res.status(409).json({ error: 'This page changed since you loaded it.', page: fresh ? project(fresh) : null });
    return;
  }
  await db.collection(COL.magazines).updateOne(issue._id, { updatedAt: now });
  const fresh = await pageById(page._id);
  res.json({
    page: fresh ? project(fresh) : null,
    leftOver: applied.page.leftOver,
    // MEASURED, not claimed (P3). The client shows this sentence instead of asserting
    // that the layout matched.
    fidelity: {
      score: applied.page.fidelity.score,
      verdict: applied.page.fidelity.verdict,
      summary: applied.page.fidelity.summary,
      missing: applied.page.fidelity.missing,
    },
    // Copy that had to be cut to stay readable. This used to be a 422 with an internal
    // element id in it; the page is built now and the shortfall is stated in characters.
    tight: applied.page.tight,
    tightSummary: tightSummary(applied.page.tight),
    // What reference-fill contributed, so the client can say "wrote fresh copy
    // for N boxes" instead of the user wondering where the words came from.
    filled: { texts: extraFill?.texts?.length ?? 0, images: extraFill?.images?.length ?? 0 },
    warning: aspectMismatch(reading, pageDims(page).width, pageDims(page).height),
  });
});

/**
 * What copy hygiene needs to know about a page. A page document never recorded its kind,
 * so the issue's stored plan supplies it — but plan indices go stale once pages are
 * added or reordered, and the one kind that matters here (a CONTENTS page, where page
 * numbers are the content) is also recognisable from the page itself. The section label
 * is read off the page's own running head first for the same reason.
 */
function copyContextFor(issue: Doc, page: Doc, els: MagazineElement[]): Omit<CopyContext, 'headline'> {
  const plan = Array.isArray((issue as unknown as { genPlanPages?: unknown }).genPlanPages)
    ? (issue as unknown as { genPlanPages: { kind?: string; sectionTitle?: string }[] }).genPlanPages
    : [];
  const planned = plan[Number(page.index)];
  const plain = (e: MagazineElement) => (e.text?.content ?? '').replace(/<[^>]+>/g, ' ').trim();
  const looksContents = els.some((e) => e.type === 'text' && e.text && e.text.role !== 'body' && /\bcontents\b|\bin this issue\b/i.test(plain(e)));
  const head = els.find((e) => e.id === 'furniture-head-label');
  const total = Math.max(Number(issue.pagesTotal) || 0, plan.length);
  return {
    ...(looksContents || planned?.kind === 'contents' ? { pageKind: 'contents' } : planned?.kind ? { pageKind: planned.kind } : {}),
    ...(total > 0 ? { totalPages: total } : {}),
    ...((head && plain(head)) || planned?.sectionTitle ? { sectionTitle: (head && plain(head)) || planned!.sectionTitle } : {}),
  };
}

/** One sentence for the toast: what the re-balance did, and what it could not fix. */
function layoutSummary(r: RelayoutResult): string {
  const parts: string[] = [];
  if (r.moves.length > 0) parts.push(`re-balanced ${r.moves.length} box${r.moves.length === 1 ? '' : 'es'}`);
  const photos = r.droppedPhotos.length;
  if (photos > 0) parts.push(`removed ${photos} photo${photos === 1 ? '' : 's'} too thin to read as a picture`);
  parts.push(...r.notes);
  if (r.scrims.length > 0) parts.push('lightened the wash over the photo');
  let out = parts.length ? `Layout: ${parts.join(', ')}.` : '';
  const bands = r.after.deadBands.reduce((n, b) => n + (b.y1 - b.y0), 0);
  if (bands > 0) out += ` This page is still short of content (${bands}px of empty bands) — Fill it, or add a photo.`;
  return out.trim();
}

router.post('/issues/:id/pages/:pageId/format', rateLimit('mag2-agent', 20, 60_000), async (req, res) => {
  if (!isAgentConfigured()) {
    res.status(503).json({ error: 'AI is not configured on this server.' });
    return;
  }
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const { issue, page } = ctx;
  const mode: 'fill' | 'adjust' = req.body?.mode === 'fill' ? 'fill' : 'adjust';
  const els: MagazineElement[] = Array.isArray(page.elements) ? page.elements : [];
  const isCrowded = (e: MagazineElement) =>
    e.type === 'text' && !!e.text && typeof e.text.maxFontSize === 'number' && e.text.fontSize <= e.text.maxFontSize * 0.85;
  const isEmpty = (e: MagazineElement) => e.type === 'text' && !!e.text && e.text.content.replace(/<[^>]+>/g, '').trim() === '';
  const candidates = els
    .filter((e) => e.type === 'text' && !!e.text && (mode === 'fill' ? isEmpty(e) || isCrowded(e) : isCrowded(e)))
    .map((e) => ({ id: e.id, role: e.text!.role, content: e.text!.content, maxChars: charGuideFor(e.text!.role) }));
  try {
    // The model only ever sees the crowded / empty boxes; with none, there is no call.
    const out = candidates.length > 0
      ? await formatPageText({ mode, title: String(issue.title ?? ''), candidates })
      : { edits: [] as { elementId: string; content: string }[], note: '' };
    // DETERMINISTIC, and run on every pass whether or not the model was asked anything:
    //  1. copy hygiene over the page's GENERATED copy — strips printed plumbing ("PAGE 2 —",
    //     a page number repeated down a list, a line that re-states the headline) from
    //     copy the generator wrote; text copied from a PDF or typed by a person is the
    //     client's own and is left as it is (copyHygiene.ts, C32);
    //  2. a re-balance of the page's geometry against that final copy — text boxes hug
    //     their type, the space they wasted goes to the photographs or is anchored by the
    //     layout's intent, sliver photos are re-flowed or dropped (relayoutPage.ts).
    // Both are PROPOSALS: like the text edits, the client applies them through the
    // rev-guarded element writes as one undoable step. Nothing here writes the page.
    const edits = pageCopyEdits(els, out.edits, copyContextFor(issue, page, els));
    const byId = new Map(edits.map((e) => [e.elementId, e.content]));
    const edited = els.map((e) => (byId.has(e.id) && e.text ? { ...e, text: { ...e.text, content: byId.get(e.id)! } } : e));
    // `reason` says why a page that needed it was NOT re-balanced (it is left exactly as
    // it is): hand-placed boxes, a drop cap taken apart, or a re-balance that would have
    // changed the design. Drop-cap pages come back with `texts` (the re-split copy).
    const adjusted = adjustPageLayout(edited, pageDims(page));
    const relaid = adjusted.result;
    const layout = relaid && (relaid.moves.length > 0 || relaid.removes.length > 0 || relaid.scrims.length > 0 || relaid.texts.length > 0)
      ? { moves: relaid.moves, removes: relaid.removes, scrims: relaid.scrims, texts: relaid.texts, summary: layoutSummary(relaid) }
      : null;
    if (edits.length === 0 && !layout) {
      res.json({ edits: [], note: adjusted.reason || (mode === 'fill' ? 'No empty or crowded text to fill.' : 'No crowded text to adjust.') });
      return;
    }
    // With text edits to apply, the refusal sentence ("…so Adjust left its layout exactly
    // as it is") read as if nothing had happened while the words did change. Say both.
    const keptLayout = !layout && adjusted.reason ? `Updated ${edits.length} text box${edits.length === 1 ? '' : 'es'}; the layout itself was left as it is.` : '';
    res.json({ edits, note: out.note || layout?.summary || keptLayout, ...(layout ? { layout } : {}) });
  } catch (err) {
    console.error('[magazineV2] format error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'The text pass hit a snag. Please try again.' });
  }
});

/**
 * COPY ONE PAGE OF AN ATTACHED PDF ONTO THIS PAGE — verbatim.
 *
 * The sibling of `apply-layout`, and the distinction between them is the whole
 * point of having two:
 *
 *   apply-layout  takes a reference's ARRANGEMENT and writes this magazine's own
 *                 copy into it. It deliberately never reuses the reference's words
 *                 (see referenceFill) — that rule is what stops us reprinting
 *                 somebody else's magazine.
 *   this route    takes the PAGE. Its real text, at its measured size, in its own
 *                 colours, over its own artwork. A digitisation, not a design copy.
 *
 * Asking one endpoint to do both was never viable: they disagree about the single
 * most important question, which is whether the words come across.
 *
 * 202 + a job, not a synchronous rebuild. The work is rasterize → erase the
 * original glyphs → reconstruct the text → classify the graphics, which is exactly
 * the load that makes PDF import a job. The client polls the page the same way it
 * polls a retry.
 */
router.post('/issues/:id/pages/:pageId/copy-document-page', rateLimit('mag2-generate', 20, 60_000), async (req, res) => {
  // The page-write gate, not an owner check: replacing every element on a page is a
  // write, so a collaborator assigned to it may do this and a submitted/approved page
  // is refused — the same answer they would get for typing into it.
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const { issue, page } = ctx;
  if (isBusy(issue)) {
    res.status(409).json({ error: 'That magazine is still being built — try again once it finishes.' });
    return;
  }
  const docId = typeof req.body?.docId === 'string' ? req.body.docId.trim() : '';
  if (!docId) {
    res.status(400).json({ error: 'A docId (the PDF to copy from) is required.' });
    return;
  }
  // THE MAGAZINE IS THE ALLOW-LIST. `docId` arrives from a request body, and this
  // lookup — across both document stores — is what stops it being a way to read any
  // PDF in the system. Same check the agent's layout tool makes.
  const source = await magazineDocument(String(issue._id), docId);
  if (!source) {
    res.status(404).json({ error: 'That document is not in this magazine.' });
    return;
  }
  if (!canCopyLayout(source)) {
    res.status(415).json({ error: 'I can only copy a page from a PDF — a Word or text file has no page to copy.' });
    return;
  }
  const raw = Number(req.body?.sourcePage);
  const sourcePage = Number.isInteger(raw) && raw > 0 ? raw : 1;
  // Checked HERE as well as in the worker, because a number the user typed deserves an
  // answer now rather than a job that fails a minute later. `pages` is 0 when nothing
  // has counted them (a chat attachment), and 0 must not be read as "empty" — see
  // magazineDocs.ts — so an unknown count simply skips the check.
  if (source.pages > 0 && sourcePage > source.pages) {
    res.status(400).json({
      error: `“${source.name}” has ${source.pages} page${source.pages === 1 ? '' : 's'}, so there is no page ${sourcePage} to copy.`,
    });
    return;
  }
  const now = new Date().toISOString();
  // Pending AND a new rev: an edit made from the editor's copy while the job runs is
  // refused (and reconciled) instead of saved and then silently replaced, and the
  // operator's "has it changed?" check sees the change (C25).
  if (!(await markPagePending(page))) {
    const fresh = await pageById(page._id);
    res.status(409).json({ error: 'This page changed since you loaded it.', page: fresh ? project(fresh) : null });
    return;
  }
  await enqueueJob('copyDocumentPage', {
    issueId: String(issue._id),
    pageId: String(page._id),
    docId: source.docId,
    sourcePage,
  });
  await db.collection(COL.magazines).updateOne(String(issue._id), { updatedAt: now });
  // `rev` is the page's rev while it is pending; the worker moves it again when the copy
  // lands, so a poller can treat "no longer pending" as done.
  res.status(202).json({
    ok: true,
    from: { name: source.name, sourcePage, pageCount: source.pages },
    rev: (typeof page.rev === 'number' && Number.isFinite(page.rev) ? page.rev : 0) + 1,
  });
});

// ── Seeing a page: the check and the look ────────────────────────────────────
//
// The AI that edits a page used to have no way to see it, so it said so — "I can't see
// the page" — and guessed at fixes. Two ways to see a STORED page, for The Stable Hand
// after an apply and for anything else that needs a second pair of eyes:
//
//   the CHECK  deterministic: cut-off or overflowing text, text past the edge, overlaps,
//              hidden or empty pictures, tiny or low-contrast type (pageCheck.ts) —
//              measured on a render of the page when the shared Chromium can, else
//              estimated from the element data. Always returned.
//   the LOOK   one vision call on a render (pageLook.ts): what a reader would notice that
//              no rule measures. May be unavailable (switched off, renderer busy, time
//              short) — then `seen: false` with the reason, and the check still stands,
//              so the caller is never blind.

/** A stored page as the renderer takes it. */
function storedPreviewPage(page: Doc): PreviewPage {
  const dims = pageDims(page);
  return {
    width: dims.width,
    height: dims.height,
    background: previewBackground(page.background),
    elements: Array.isArray(page.elements) ? (page.elements as MagazineElement[]) : [],
  };
}

/** The page check for a stored page: Chromium-measured when the renderer answers in
 *  time (real fonts, real wrapping), else the estimate. Never throws. */
async function checkStoredPage(preview: PreviewPage, pageNumber: number): Promise<PageCheck> {
  const ground = { width: preview.width, height: preview.height, background: preview.background };
  const measured = await measurePagePreview(preview, { timeoutMs: 6_000, queueMs: 3_000 }).catch(() => null);
  return measured
    ? checkPageFromMeasurements(measured, preview.elements, ground, { pageNumber, measuredBy: 'chromium' })
    : checkPage(preview.elements, ground, { pageNumber });
}

// The read gate is GET /pages/:pageId's (canViewPage): a collaborator can still have
// their own submitted page looked at. It renders what is STORED, so it sees the result
// of an apply, not the editor's unsaved state.
router.post('/issues/:id/pages/:pageId/look', rateLimit('mag2-look', 10, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const issue = await loadIssue(String(req.params.id));
  if (!issue || !roleOnMagazine(issue, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const page = await pageById(String(req.params.pageId));
  if (!page || page.magazineId !== issue._id || !canViewPage(issue, uid, page._id)) {
    res.status(404).json({ error: 'Page not found' });
    return;
  }
  const request = typeof req.body?.request === 'string' ? req.body.request.trim().slice(0, 1000) : '';
  const focus = typeof req.body?.focus === 'string' ? req.body.focus.trim().slice(0, 300) : '';
  const preview = storedPreviewPage(page);
  const pageNumber = (Number(page.index) || 0) + 1;
  const check = await checkStoredPage(preview, pageNumber);
  const look = await lookAtPage({
    page: preview,
    elements: preview.elements,
    ...(request ? { request } : {}),
    ...(focus ? { focus } : {}),
    pageNumber,
    check,
    timeoutMs: 40_000,
  });
  res.json({ seen: look.seen, findings: look.findings, ...(look.reason ? { reason: look.reason } : {}), check });
});

// ── Charts, drawn from the numbers ───────────────────────────────────────────
//
// A chart is DRAWN — deterministic SVG rasterised by the shared Chromium — never
// generated: the image model would invent the bars and the labels. The PNG is stored
// as a media asset (kind 'graphic', source 'chart', its spec kept for edits) and placed
// like any picture, fit 'contain' so nothing is cropped.
//
// The element is NOT saved here. The client adds it through the element CRUD (one
// undoable step, the same rev guard as any add), so a chart is undone like anything
// else. Three ways in:
//
//   { chart }                       a new chart: in the given `box`, else in the largest
//                                   free space (or an empty picture box) on the page.
//   { chart, replaceElementId }     a new chart in the place of an element on the page.
//   { editElementId, changes }      re-draw an existing chart with changed numbers
//                                   ("change 2023 to 14") from the spec stored with it.
//
// When the chart takes an existing element's place the response names it
// (`replaceElementId`) and, when that element is a picture, carries the `patch` that
// turns it into the chart in place; otherwise the client removes it and adds `element`.

/** The chart's frame on the page and the element it takes the place of, if any. */
type ChartPlacement = { box: { x: number; y: number; w: number; h: number }; zIndex: number; replaces?: MagazineElement };

router.post('/issues/:id/pages/:pageId/chart', rateLimit('mag2-chart', 20, 60_000), async (req, res) => {
  const ctx = await loadEditablePage(req, res);
  if (!ctx) return;
  const { issue, page } = ctx;
  const elements: MagazineElement[] = Array.isArray(page.elements) ? page.elements : [];
  const dims = pageDims(page);
  const background = previewBackground(page.background);
  const byId = (id: unknown) => (typeof id === 'string' && id ? elements.find((e) => e.id === id.slice(0, 64)) : undefined);

  // ── what to draw ──
  let spec: ChartSpec;
  let placement: ChartPlacement | null = null;
  const editId = typeof req.body?.editElementId === 'string' ? req.body.editElementId.trim() : '';
  if (editId) {
    const target = byId(editId);
    if (!target) {
      res.status(404).json({ error: 'That element is not on this page.' });
      return;
    }
    const assetId = target.type === 'image' ? String(target.image?.assetId ?? '') : '';
    const stored = assetId ? await loadChartAsset(assetId, String(issue._id)) : null;
    if (!stored) {
      res.status(400).json({ error: 'That picture is not a chart drawn from data, so it has no numbers to change. Add a new chart instead.' });
      return;
    }
    const changed = applyChartChanges(stored.spec, req.body?.changes);
    if (!changed.ok) {
      res.status(400).json({ error: changed.error });
      return;
    }
    spec = changed.spec;
    placement = { box: { x: target.x, y: target.y, w: target.w, h: target.h }, zIndex: target.zIndex, replaces: target };
  } else {
    const checked = validateChartSpec(req.body?.chart);
    if (!checked.ok) {
      res.status(400).json({ error: checked.error });
      return;
    }
    spec = checked.spec;
  }

  // ── where it goes ──
  if (!placement && req.body?.replaceElementId !== undefined) {
    const target = byId(req.body.replaceElementId);
    if (!target) {
      res.status(404).json({ error: 'The element to replace is not on this page.' });
      return;
    }
    // Keeps the replaced element's layer: it was visible where it stood.
    placement = { box: { x: target.x, y: target.y, w: target.w, h: target.h }, zIndex: target.zIndex, replaces: target };
  }
  if (!placement && req.body?.box !== undefined) {
    const box = clampBoxToPage(req.body.box, dims);
    if (!box) {
      res.status(400).json({ error: 'The box must be { x, y, w, h } in page pixels.' });
      return;
    }
    placement = { box, zIndex: Math.min(9999, topZ(elements) + 1) };
  }
  if (!placement) {
    const slot = chartSlot(elements, dims, preferredChartAspect(spec));
    if (!slot) {
      res.status(409).json({
        error: 'There is no free space on this page for a chart. Name an element for it to replace, or give it a box.',
        reason: 'no-space',
      });
      return;
    }
    const empty = slot.emptySlotId ? byId(slot.emptySlotId) : undefined;
    placement = { box: slot.box, zIndex: Math.min(9999, topZ(elements) + 1), ...(empty ? { replaces: empty } : {}) };
  }
  if (placement.replaces?.locked === true) {
    res.status(403).json({ error: 'That element is locked. Unlock it first.' });
    return;
  }
  const { box } = placement;
  if (box.w < 60 || box.h < 40) {
    res.status(400).json({ error: 'That space is too small to draw a readable chart in — it needs at least 60 × 40 px (ideally 400 × 260 or more).' });
    return;
  }

  // ── draw and store ──
  const theme = chartTheme((issue as { genTheme?: unknown }).genTheme, elements, { background });
  const out = await renderAndStoreChart(spec, theme, { w: box.w, h: box.h }, { magazineId: String(issue._id), pageIndex: Number(page.index) || 0 });
  if (!out.ok) {
    const down = !previewRendererAvailable() || !storage.isConfigured();
    res.status(down ? 503 : 502).json({ error: out.error });
    return;
  }
  const image = { url: out.url, assetId: out.assetId, alt: out.alt, fit: 'contain' as const };
  const element: Partial<MagazineElement> = {
    type: 'image',
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    rotation: 0,
    zIndex: placement.zIndex,
    source: 'ai-agent',
    image,
  };
  const replaces = placement.replaces;
  res.status(201).json({
    asset: { id: out.assetId, url: out.url, alt: out.alt },
    element,
    dataEcho: out.dataEcho,
    // The spec as stored (validated, trimmed), so a caller can confirm the numbers.
    chart: spec,
    ...(replaces
      ? {
          replaceElementId: replaces.id,
          ...(replaces.type === 'image' ? { patch: { image, ...(placement.zIndex !== replaces.zIndex ? { zIndex: placement.zIndex } : {}) } } : {}),
        }
      : {}),
  });
});

// ── Replace a word or a name across the magazine ─────────────────────────────
//
// "Change NZTROF to NOG everywhere." Deterministic, never a model: only the matched
// words of each text box change (textReplace.replaceInHtml), every other byte of the
// client's copy stays as it was, and each changed box goes through the same write
// pipeline as a typed edit (refit from its ceiling; copied PDF text becomes flowing
// text once its words change).
//
// SCOPE IS EDIT ACCESS: only pages the caller may edit right now. A page-scoped
// collaborator's other pages are never searched (or counted); a page that is submitted
// or approved is counted under `blocked`, not changed. Locked boxes are never edited;
// their matches are counted (`skippedLocked`) so nobody is surprised later. A box the
// longer text would push past the stored-text limit is left whole and counted
// (`skippedTooLong`) — writing it would cut the end of the client's copy off.
//
// `dryRun: true` counts per page and writes nothing — the confirm card shows that
// before the real call. A real call writes each page with a compare-and-set on its rev,
// re-planning once from the fresh page if someone edited it in between.
router.post('/issues/:id/replace-text', rateLimit('mag2-replace', 20, 60_000), async (req, res) => {
  const uid = req.account!.id;
  const issue = await loadIssue(String(req.params.id));
  if (!issue || !roleOnMagazine(issue, uid)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const body = parseReplaceTextBody(req.body);
  if (!body.ok) {
    res.status(400).json({ error: body.error });
    return;
  }
  // Pages being inserted by a running build would be missed, so wait for it.
  if (isBusy(issue)) {
    res.status(409).json({ error: 'That magazine is still being built — try again once it finishes.' });
    return;
  }
  const opts = { matchCase: body.matchCase, wholeWord: body.wholeWord };
  const pages = await pagesFor(String(issue._id));
  const rows: ReplacePageReport[] = [];
  const blocked: { pageId: string; pageNumber: number; count: number; reason: string }[] = [];
  const conflicts: { pageId: string; pageNumber: number }[] = [];
  const written: { pageId: string; rev: number; elementIds: string[] }[] = [];
  const now = new Date().toISOString();

  for (const p of pages) {
    const pageId = String(p._id);
    const pageNumber = (Number(p.index) || 0) + 1;
    const block = pageEditBlock(issue, uid, pageId, p);
    if (block === 'not-assigned') continue; // not this caller's page: never searched
    let plan = planPageReplace(Array.isArray(p.elements) ? p.elements : [], pageDims(p), body.find, body.replace, opts);
    const found = (pl: typeof plan) => pl.count + pl.skippedLocked + pl.skippedTooLong;
    // A page a background job is rebuilding (a retry, a copied PDF page) is about to have
    // every element replaced: an edit now would be lost, and would race the job's write.
    const rebuilding = p.status === 'pending' ? 'page-rebuilding' : null;
    if (block || rebuilding) {
      if (found(plan) > 0) blocked.push({ pageId, pageNumber, count: found(plan), reason: (block ?? rebuilding)! });
      continue;
    }
    if (body.dryRun || !plan.elements) {
      rows.push({ pageId, pageNumber, count: plan.count, skippedLocked: plan.skippedLocked, skippedTooLong: plan.skippedTooLong });
      continue;
    }
    // Compare-and-set on the rev the plan was made from; once more from the fresh page.
    let current: Doc = p;
    let landed: number | null = null;
    let nowRebuilding = false;
    for (let attempt = 0; attempt < 2 && plan.elements; attempt++) {
      const cur = typeof current.rev === 'number' && Number.isFinite(current.rev) ? current.rev : null;
      const ok = await db.collection(COL.pages).updateOneIf(pageId, { rev: cur }, { elements: plan.elements, rev: (cur ?? 0) + 1, updatedAt: now });
      if (ok) {
        landed = (cur ?? 0) + 1;
        break;
      }
      const fresh = await pageById(pageId);
      // The fresh page gets the SAME gates as the first read. A retry or a page copy
      // started between the read and the write marks the page pending (and bumps its
      // rev, which is why the write missed): writing it now would be overwritten by the
      // job's own write a moment later, so the replacement would be lost while this
      // route reported it as made. It is reported as rebuilding instead.
      if (!fresh || pageEditBlock(issue, uid, pageId, fresh)) break;
      if (fresh.status === 'pending') {
        nowRebuilding = true;
        const again = planPageReplace(Array.isArray(fresh.elements) ? fresh.elements : [], pageDims(fresh), body.find, body.replace, opts);
        blocked.push({ pageId, pageNumber, count: Math.max(found(again), found(plan)), reason: 'page-rebuilding' });
        break;
      }
      current = fresh;
      plan = planPageReplace(Array.isArray(fresh.elements) ? fresh.elements : [], pageDims(fresh), body.find, body.replace, opts);
    }
    if (nowRebuilding) continue; // counted under `blocked`, never as replaced or as a conflict
    if (landed !== null) {
      rows.push({ pageId, pageNumber, count: plan.count, skippedLocked: plan.skippedLocked, skippedTooLong: plan.skippedTooLong });
      written.push({ pageId, rev: landed, elementIds: plan.changedIds });
    } else if (plan.elements) {
      // Edited twice under us: left as it is, and said so.
      conflicts.push({ pageId, pageNumber });
      rows.push({ pageId, pageNumber, count: 0, skippedLocked: plan.skippedLocked, skippedTooLong: plan.skippedTooLong });
    } else {
      // The fresh page no longer had anything to change.
      rows.push({ pageId, pageNumber, count: 0, skippedLocked: plan.skippedLocked, skippedTooLong: plan.skippedTooLong });
    }
  }
  if (written.length > 0) await db.collection(COL.magazines).updateOne(String(issue._id), { updatedAt: now });

  const report = replaceReport(rows);
  res.json({
    ...report,
    applied: !body.dryRun && written.length > 0,
    // For the client to refresh exactly what changed (the open page by its new rev).
    ...(written.length ? { written } : {}),
    ...(blocked.length ? { blocked } : {}),
    ...(conflicts.length ? { conflicts } : {}),
  });
});

export default router;
