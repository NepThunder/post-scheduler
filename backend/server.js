require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const store = require('./src/store');
const media = require('./src/media');
const publisher = require('./src/publisher');
const facebook = require('./src/facebook');

const app = express();
// Caddy reverse-proxies from localhost: trust X-Forwarded-For only from
// loopback so the rate limiter keys on the real client IP, while direct
// port callers cannot spoof the header.
app.set('trust proxy', 'loopback');
// Security headers on every response. CSP is off: this is an API and a
// media server, not a browser page, and a default CSP could interfere
// with /uploads. The other headers (nosniff, frameguard, etc.) apply.
app.use(helmet({ contentSecurityPolicy: false }));
// Rate limit /api/*: the backend is publicly reachable and the API key
// is the only gate, so a caller (or a retry loop) must not be able to
// hammer it without limit and burn the Facebook BUC budget. Generous
// for the single user (300 req / 15 min per IP); excess gets a 429.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'too many requests — slow down' },
});
app.use('/api', apiLimiter);
app.use(express.json({ limit: '1mb' }));
// Serve media with its real Content-Type. The stored files have no
// extension, so express.static would serve everything as
// application/octet-stream — and the app's image loader then cannot tell
// a video from a photo, so video thumbnails never render. Detect the
// type from the file's first bytes instead.
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders(res, filePath) {
    const type = media.detectMime(filePath);
    if (type) res.setHeader('Content-Type', type);
  },
}));

// API key auth: every /api/* call must send X-Api-Key matching the
// API_KEY env var. /uploads stays public (Facebook fetches media from it
// with no key) and /health + / stay public for monitoring. Fail closed:
// if API_KEY is not set, every /api/* call gets a 500 instead of being
// let through unauthenticated — a missing env var must never silently
// open the backend. The key is compared by SHA-256 hash so the
// timing-safe compare never leaks the key's length.
const API_KEY = process.env.API_KEY || null;
const API_KEY_HASH = API_KEY ? crypto.createHash('sha256').update(API_KEY).digest() : null;
// Facebook posts allow up to 63,206 characters; the backend matches that
// limit instead of imposing its own shorter one.
const MAX_CAPTION_CHARS = 63206;
app.use('/api', (req, res, next) => {
  if (!API_KEY_HASH) return res.status(500).json({ error: 'server misconfigured: API_KEY is not set' });
  const supplied = req.headers['x-api-key'];
  if (typeof supplied === 'string' && supplied.length > 0) {
    const suppliedHash = crypto.createHash('sha256').update(supplied).digest();
    if (crypto.timingSafeEqual(suppliedHash, API_KEY_HASH)) return next();
  }
  return res.status(401).json({ error: 'API key required' });
});

// Async routes: Express 4 does not forward a rejected promise to the
// error handler — an uncaught rejection crashes the process. Wrap every
// async route so a throw becomes a JSON error instead of a crash.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PORT = Number(process.env.PORT || 3000);
const TYPES = new Set(['post', 'reel', 'story']);
const STATUSES = new Set(['draft', 'scheduled', 'publishing', 'published', 'failed']);

function toDto(p) {
  return {
    id: p.id, type: p.type, caption: p.caption, hashtags: p.hashtags || null,
    scheduledAt: p.scheduledAt || null, status: p.status,
    failureReason: p.failureReason || null, facebookPostId: p.facebookPostId || null,
    pageId: p.pageId || null,
    aiGenerated: p.aiGenerated === true,
    firstComment: p.firstComment || null,
    thumbnail: p.thumbnailFile ? {
      url: `${(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/uploads/${path.basename(p.thumbnailFile.path)}`,
      mimetype: p.thumbnailFile.mimetype, filename: p.thumbnailFile.filename,
    } : null,
    media: media.mediaFor(p).map((f) => ({
      url: f.url, mimetype: f.mimetype, filename: f.filename,
      ...(f.posterUrl ? { posterUrl: f.posterUrl } : {}),
    })),
  };
}

function toPageDto(p) {
  return { id: p.id, name: p.name, connectedAt: p.connectedAt || null, pictureUrl: p.pictureUrl || null };
}

app.get('/health', (req, res) => res.json({
  ok: true, queuePaused: store.isQueuePaused(),
}));

app.get('/', (req, res) => res.json({ name: 'facebook-post-planner-backend', version: '1.0.0' }));

app.get('/api/queue', (req, res) => res.json(
  store.allPosts().filter((p) => p.status === 'scheduled')
    .sort((a, b) => Date.parse(a.scheduledAt || 0) - Date.parse(b.scheduledAt || 0)).map(toDto),
));

// Every post, all statuses. The app syncs this (not just /api/queue) so
// it learns when a scheduled post publishes or fails: /api/queue only
// returns scheduled posts, so a published one drops out of it and the
// app kept showing it as scheduled forever.
app.get('/api/posts', (req, res) => res.json(
  store.allPosts()
    .sort((a, b) => Date.parse(a.scheduledAt || 0) - Date.parse(b.scheduledAt || 0)).map(toDto),
));

app.get('/api/drafts', (req, res) => res.json(
  store.allPosts().filter((p) => p.status === 'draft').map(toDto),
));

app.post('/api/posts', (req, res) => {
  const { type, caption, hashtags, scheduledAt, status, publishNow, pageId, tempMediaIds, aiGenerated, thumbnailTempId, firstComment } = req.body || {};
  if (!TYPES.has(type)) return res.status(400).json({ error: 'type must be post, reel or story' });
  // Caption may be empty (stories have none; a reel or post can be media-only).
  // The clients still require text OR media before they send anything.
  if (typeof caption !== 'string' || caption.length > MAX_CAPTION_CHARS) {
    return res.status(400).json({ error: `caption must be a string, max ${MAX_CAPTION_CHARS} chars` });
  }
  if (scheduledAt && Number.isNaN(Date.parse(scheduledAt))) {
    return res.status(400).json({ error: 'scheduledAt must be ISO-8601' });
  }
  if (hashtags !== undefined && hashtags !== null && (typeof hashtags !== 'string' || hashtags.length > 1000)) {
    return res.status(400).json({ error: 'hashtags must be a string, max 1000 chars' });
  }
  if (pageId !== undefined && pageId !== null && !/^\d+$/.test(String(pageId))) {
    return res.status(400).json({ error: 'pageId must be numeric' });
  }
  // Same 2-minute rule as PATCH: a post created as scheduled needs a
  // time at least 2 minutes ahead, otherwise the next tick would publish
  // it immediately. publishNow and drafts are exempt.
  const createStatus = publishNow ? 'publishing' : (['draft', 'scheduled'].includes(status) ? status : (scheduledAt ? 'scheduled' : 'draft'));
  if (createStatus === 'scheduled' && Date.parse(scheduledAt) < Date.now() + 2 * 60 * 1000) {
    return res.status(400).json({ error: 'Pick a time at least 2 minutes ahead.' });
  }
  if (aiGenerated !== undefined && typeof aiGenerated !== 'boolean') {
    return res.status(400).json({ error: 'aiGenerated must be a boolean' });
  }
  if (firstComment !== undefined && firstComment !== null && (typeof firstComment !== 'string' || firstComment.length > MAX_CAPTION_CHARS)) {
    return res.status(400).json({ error: `firstComment must be a string, max ${MAX_CAPTION_CHARS} chars` });
  }
  const post = {
    id: crypto.randomUUID(), type, caption: caption.trim(),
    aiGenerated: aiGenerated === true,
    firstComment: type === 'story' ? null : ((firstComment || '').trim() || null),
    thumbnailFile: type === 'reel' ? store.claimThumbnail(thumbnailTempId) : null,
    hashtags: hashtags || null, scheduledAt: scheduledAt || null,
    status: createStatus === 'scheduled' && !scheduledAt ? 'draft' : createStatus,
    failureReason: null, facebookPostId: null,
    // Files already uploaded in the background are claimed into the post.
    mediaFiles: store.claimTempMedia(tempMediaIds),
    pageId: pageId || null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  store.upsertPost(post);
  if (publishNow) {
    // Publish in the background and answer immediately. Holding this
    // request open for a whole reel upload (plus first-comment retries)
    // outlived the app's read timeout: it saw "connection abort", marked
    // the post FAILED, and a retry published a duplicate. Clients poll
    // the post status instead.
    publisher.publishOne(post).catch((e) => console.error('[publish] background publish failed', post.id, e.message));
    res.status(201).json(toDto(post));
  } else {
    res.status(201).json(toDto(post));
  }
});

app.get('/api/posts/:id', (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post) return res.status(404).json({ error: 'not found' });
  res.json(toDto(post));
});

app.delete('/api/posts/:id', (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post) return res.status(404).json({ error: 'not found' });
  media.deleteMedia(post);
  store.deletePost(req.params.id);
  res.json({ ok: true });
});

app.post('/api/posts/:id/media', media.upload.single('file'), asyncHandler(async (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post) return res.status(404).json({ error: 'not found' });
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  const entry = await media.addMedia(post, req.file);
  post.mediaFiles = [...(post.mediaFiles || []), entry];
  post.updatedAt = new Date().toISOString();
  store.upsertPost(post);
  res.json(toDto(post));
}));

// Replace the media of a post (used when editing: clear the old photos so
// the client can upload replacements). Deletes the files from disk.
app.delete('/api/posts/:id/media', (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post) return res.status(404).json({ error: 'not found' });
  if (post.status === 'published' || post.status === 'publishing') {
    return res.status(400).json({ error: 'a published post cannot be edited' });
  }
  media.deleteMedia(post);
  post.mediaFiles = [];
  post.updatedAt = new Date().toISOString();
  store.upsertPost(post);
  res.json(toDto(post));
});

// ---- Temp media staging (background upload) ----
// A picked photo is uploaded before the post exists, so saving never
// waits on an upload. It waits here until the post is saved (POST/PATCH
// with tempMediaIds claims it), the user removes it, or it expires.
app.post('/api/media/temp', media.upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  const entry = await media.addTempMedia(req.file);
  store.addTempMedia(entry);
  const pUrl = media.posterUrl(entry);
  res.status(201).json({
    id: entry.id, filename: entry.filename, mimetype: entry.mimetype,
    url: media.tempMediaUrl(entry),
    ...(pUrl ? { posterUrl: pUrl } : {}),
  });
}));

// Remove a staged file the user took off before saving. A missing id is
// not an error — the client may retry.
app.delete('/api/media/temp/:id', (req, res) => {
  const entry = store.getTempMedia(req.params.id);
  if (!entry) return res.json({ ok: true });
  media.deleteTempMedia(entry);
  store.removeTempMedia(req.params.id);
  res.json({ ok: true });
});

// Edit a scheduled post or draft: caption, hashtags, time/date, type and
// Page. A post that already went out (published/publishing) cannot be edited.
app.patch('/api/posts/:id', (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post) return res.status(404).json({ error: 'not found' });
  if (post.status === 'published' || post.status === 'publishing') {
    return res.status(400).json({ error: 'a published post cannot be edited' });
  }
  const { type, caption, hashtags, scheduledAt, status, pageId, tempMediaIds, keepMedia, aiGenerated, thumbnailTempId, clearThumbnail, firstComment } = req.body || {};
  if (type !== undefined && !TYPES.has(type)) {
    return res.status(400).json({ error: 'type must be post, reel or story' });
  }
  if (caption !== undefined && (typeof caption !== 'string' || caption.length > MAX_CAPTION_CHARS)) {
    return res.status(400).json({ error: `caption must be a string, max ${MAX_CAPTION_CHARS} chars` });
  }
  if (scheduledAt !== undefined && scheduledAt !== null && Number.isNaN(Date.parse(scheduledAt))) {
    return res.status(400).json({ error: 'scheduledAt must be ISO-8601' });
  }
  if (hashtags !== undefined && hashtags !== null && (typeof hashtags !== 'string' || hashtags.length > 1000)) {
    return res.status(400).json({ error: 'hashtags must be a string, max 1000 chars' });
  }
  if (pageId !== undefined && pageId !== null && !/^\d+$/.test(String(pageId))) {
    return res.status(400).json({ error: 'pageId must be numeric' });
  }
  if (status !== undefined && !['draft', 'scheduled'].includes(status)) {
    return res.status(400).json({ error: 'status must be draft or scheduled' });
  }
  // Work out the new status/time FIRST and validate them before touching
  // the post — the store hands out a reference to the live post, so a
  // rejected PATCH that already mutated it would corrupt it even though
  // it returns 400 (the draft would vanish and reappear as scheduled).
  const nextStatus = status !== undefined ? status : post.status;
  const nextScheduledAt = scheduledAt !== undefined ? (scheduledAt || null) : post.scheduledAt;
  // A scheduled post needs a time; a draft may KEEP a planned time (the
  // user picked it when creating the draft) — it just doesn't publish
  // until the status becomes scheduled. A past time can't be scheduled.
  const effectiveStatus = nextStatus === 'scheduled' && !nextScheduledAt ? 'draft' : nextStatus;
  if (effectiveStatus === 'scheduled' && Date.parse(nextScheduledAt) < Date.now() + 2 * 60 * 1000) {
    return res.status(400).json({ error: 'Pick a time at least 2 minutes ahead.' });
  }
  if (aiGenerated !== undefined && typeof aiGenerated !== 'boolean') {
    return res.status(400).json({ error: 'aiGenerated must be a boolean' });
  }
  if (firstComment !== undefined && firstComment !== null && (typeof firstComment !== 'string' || firstComment.length > MAX_CAPTION_CHARS)) {
    return res.status(400).json({ error: `firstComment must be a string, max ${MAX_CAPTION_CHARS} chars` });
  }
  if (type !== undefined) post.type = type;
  if (firstComment !== undefined) post.firstComment = post.type === 'story' ? null : ((firstComment || '').trim() || null);
  if (aiGenerated !== undefined) post.aiGenerated = aiGenerated;
  if (clearThumbnail === true && post.thumbnailFile) {
    media.deleteMedia({ mediaFiles: [], thumbnailFile: post.thumbnailFile });
    post.thumbnailFile = null;
  }
  if (thumbnailTempId) {
    const thumb = store.claimThumbnail(thumbnailTempId);
    if (thumb) {
      if (post.thumbnailFile) media.deleteMedia({ mediaFiles: [], thumbnailFile: post.thumbnailFile });
      post.thumbnailFile = thumb;
    }
  }
  if (caption !== undefined) post.caption = caption.trim();
  if (hashtags !== undefined) post.hashtags = hashtags || null;
  if (scheduledAt !== undefined) post.scheduledAt = scheduledAt || null;
  if (pageId !== undefined) post.pageId = pageId || null;
  if (status !== undefined) post.status = status;
  if (post.status === 'scheduled' && !post.scheduledAt) post.status = 'draft';
  // Removing individual photos while editing: keepMedia lists the existing
  // files to keep (by URL basename — the client's media URL ends in the
  // file's basename, which matches the stored path's basename). Files not
  // listed are deleted from disk and both buckets. Staged files are then
  // appended to the kept ones. Without keepMedia, staged files replace
  // everything (the old "pick new ones to replace them" flow).
  if (Array.isArray(keepMedia)) {
    const keep = new Set(keepMedia.map((u) => String(u).split('/').pop()));
    const removed = (post.mediaFiles || []).filter((f) => !keep.has(path.basename(f.path)));
    const kept = (post.mediaFiles || []).filter((f) => keep.has(path.basename(f.path)));
    if (removed.length) media.deleteMedia({ mediaFiles: removed });
    post.mediaFiles = kept;
    if (Array.isArray(tempMediaIds) && tempMediaIds.length > 0) {
      post.mediaFiles = [...kept, ...store.claimTempMedia(tempMediaIds)];
    }
  } else if (Array.isArray(tempMediaIds) && tempMediaIds.length > 0) {
    // Files uploaded in the background while editing replace the old ones:
    // delete the old files, then claim the staged ones into the post.
    media.deleteMedia(post);
    post.mediaFiles = store.claimTempMedia(tempMediaIds);
  }
  post.failureReason = null;
  post.failureReason = null;
  post.updatedAt = new Date().toISOString();
  store.upsertPost(post);
  res.json(toDto(post));
});

app.post('/api/posts/:id/publish-now', asyncHandler(async (req, res) => {
  const post = store.getPost(req.params.id);
  if (!post) return res.status(404).json({ error: 'not found' });
  // Idempotent: a publish-now whose response was lost (connection abort)
  // is retried by the app — without this guard the retry publishes a
  // duplicate to Facebook. An already-published post just returns itself.
  if (post.status === 'published' && post.facebookPostId) {
    return res.json(toDto(post));
  }
  publisher.publishOne(post).catch((e) => console.error('[publish] background publish failed', post.id, e.message));
  res.json(toDto({ ...post, status: 'publishing' }));
}));

app.get('/api/queue/state', (req, res) => res.json({ paused: store.isQueuePaused() }));
app.post('/api/queue/pause', (req, res) => res.json({ paused: store.setQueuePaused(true) }));
app.post('/api/queue/resume', (req, res) => res.json({ paused: store.setQueuePaused(false) }));

app.get('/api/pages', asyncHandler(async (req, res) => {
  const pages = store.allPages();
  // Fill in a missing profile picture for pages connected before the
  // picture was stored (e.g. connected with the old app/website build).
  // One Graph call per page, once — after it is stored, no more fetches.
  for (const p of pages) {
    if (!p.pictureUrl && p.accessToken) {
      const url = await facebook.pagePictureUrl(p.id, p.accessToken);
      if (url) store.upsertPage({ ...p, pictureUrl: url });
    }
  }
  res.json(store.allPages().map(toPageDto));
}));

app.post('/api/pages/connect', async (req, res) => {
  const { pageId, pageName, accessToken } = req.body || {};
  if (!pageId || !/^\d+$/.test(String(pageId))) return res.status(400).json({ error: 'pageId must be numeric' });
  if (pageName !== undefined && (typeof pageName !== 'string' || pageName.length > 200)) {
    return res.status(400).json({ error: 'pageName must be a string, max 200 chars' });
  }
  if (!accessToken || typeof accessToken !== 'string') return res.status(400).json({ error: 'accessToken is required' });
  try {
    // Short-lived Page tokens (~1-2h) are exchanged for long-lived ones
    // (60 days) when FB_APP_ID + FB_APP_SECRET are set as backend env vars.
    // Without them the token is stored as-is and reported as short-lived.
    const { token, longLived } = await facebook.exchangeLongLivedToken(accessToken);
    // The picture URL is fetched here when the client did not send one,
    // so a Page always gets its picture even if it was connected from an
    // older app/website build.
    // The picture URL is always fetched from Facebook, never taken from
    // the client — a stored arbitrary URL would be rendered by clients.
    const url = await facebook.pagePictureUrl(pageId, token);
    const page = store.upsertPage({
      id: pageId, name: pageName || pageId, accessToken: token,
      pictureUrl: url,
      longLived, connectedAt: new Date().toISOString(),
    });
    res.status(201).json({ ...toPageDto(page), longLived });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/pages/:id', async (req, res) => {
  // Destroy the Page access token at Facebook first, so it can never
  // publish again — just deleting our copy would leave a live token
  // behind. Best-effort: the Page is removed locally even if the revoke
  // fails (e.g. the token already expired).
  const page = store.getPage(req.params.id);
  if (page && page.accessToken) {
    try { await facebook.revokePageToken(page.id, page.accessToken); } catch (e) { console.error('[pages] revoke token failed:', e.message); }
  }
  store.deletePage(req.params.id);
  store.draftScheduledPostsForPage(req.params.id);
  res.json({ ok: true });
});

app.get('/api/insights', asyncHandler(async (req, res) => {
  res.json(await facebook.insights(req.query.pageId || null));
}));

// Caller verification for the Netlify Function proxy. The Function sends
// the browser's Facebook user token here (with the API key) before it
// proxies any /api/* request, so the proxy is not an open relay: only a
// caller whose token manages a connected Page gets through. This endpoint
// is itself behind the API-key check, so only the Function can call it.
app.post('/api/auth/verify', asyncHandler(async (req, res) => {
  const { userToken } = req.body || {};
  const pageId = await facebook.verifyUserToken(userToken);
  if (!pageId) return res.status(401).json({ error: 'not authorized' });
  return res.json({ ok: true, pageId });
}));

// Facebook user-data-deletion callback. When a user asks Facebook to
// delete their data, Facebook POSTs a signed_request here. The signature
// is HMAC-SHA256 of the payload with the App Secret, so only Facebook
// can call this. This is a single-user app, so a valid request deletes
// ALL stored data (Pages, posts, media) and returns the confirmation
// Facebook requires. Register this URL in the App Dashboard → Facebook
// Login → Settings → "User Data Deletion". Without FB_APP_SECRET set,
// the signature cannot be verified and the request is rejected.
app.post('/data-deletion', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
  const appSecret = process.env.FB_APP_SECRET || '';
  if (!appSecret) return res.status(500).json({ error: 'server misconfigured: FB_APP_SECRET is not set' });
  const signed = (req.body && req.body.signed_request) || '';
  const parts = typeof signed === 'string' ? signed.split('.') : [];
  if (parts.length !== 2) return res.status(400).json({ error: 'signed_request is required' });
  const [sigB64, payloadB64] = parts;
  const expected = crypto.createHmac('sha256', appSecret).update(payloadB64).digest();
  const actual = Buffer.from(sigB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return res.status(401).json({ error: 'invalid signed_request' });
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'invalid signed_request payload' });
  }
  if (payload.algorithm && String(payload.algorithm).toUpperCase() !== 'HMAC-SHA256') {
    return res.status(400).json({ error: 'unsupported signed_request algorithm' });
  }
  // Reject replayed requests: Facebook stamps issued_at (unix seconds).
  if (payload.issued_at && Math.abs(Date.now() / 1000 - Number(payload.issued_at)) > 3600) {
    return res.status(401).json({ error: 'stale signed_request' });
  }
  const userId = payload.user_id || 'unknown';
  // Only the owner's deletion request may wipe this single-user backend.
  // FB_OWNER_USER_ID is the owner's app-scoped Facebook user id; without
  // it set, fail closed rather than deleting everything for any caller
  // Facebook signs a request for.
  const ownerId = process.env.FB_OWNER_USER_ID || '';
  if (!ownerId || String(userId) !== ownerId) {
    console.error('[data-deletion] rejected request for user', userId, ownerId ? '(not the owner)' : '(FB_OWNER_USER_ID not set)');
    return res.status(403).json({ error: 'not authorized' });
  }
  // Delete everything: Pages (revoking their tokens first so they can
  // never publish again), posts + media, and temp staging.
  for (const p of store.allPages()) {
    if (p.accessToken) {
      facebook.revokePageToken(p.id, p.accessToken).catch(() => { /* best-effort */ });
    }
    store.deletePage(p.id);
  }
  for (const post of store.allPosts()) {
    media.deleteMedia(post);
    store.deletePost(post.id);
  }
  for (const t of store.allTempMedia()) store.removeTempMedia(t.id);
  const code = crypto.randomUUID();
  console.log('[data-deletion] deleted all data for Facebook user', userId, 'confirmation', code);
  return res.json({
    url: `https://postschedulerapp.duckdns.org/data-deletion-status?code=${code}`,
    confirmation_code: code,
  });
});

app.get('/data-deletion-status', (req, res) => res.json({
  ok: true, status: 'Deletion requests are processed immediately; stored Pages, posts and media are removed.',
}));

// Final error handler (must be last, after all routes): every error
// becomes JSON, never an HTML stack page. Multer and body-parser errors
// get a clear 413/400; anything else is a 500 without leaking a stack.
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'file is too large (max 200 MB)' });
  }
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'request body is too large' });
  }
  if (err && err instanceof SyntaxError) {
    return res.status(400).json({ error: 'request body is not valid JSON' });
  }
  if (err && err.statusCode === 400) {
    return res.status(400).json({ error: err.message });
  }
  console.error('[error]', req.method, req.path, err && err.message);
  return res.status(500).json({ error: 'internal error' });
});

// Temp-media orphan sweep. A staged file the user never saved (picked a
// photo, then closed the tab) would otherwise sit on disk + both buckets
// forever. Anything staged longer than the window is reclaimed, and any
// file in the uploads dir that no post or staged entry references is
// reclaimed too — but only once it is older than the window, so a file
// that is mid-upload (seconds old) is never touched.
const TEMP_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const UPLOAD_DIR = path.join(__dirname, 'uploads');
function sweepTempMedia() {
  const cutoff = Date.now() - TEMP_TTL_MS;
  let reclaimed = 0;
  for (const t of store.allTempMedia()) {
    if (Date.parse(t.createdAt || 0) < cutoff) {
      media.deleteTempMedia(t);
      store.removeTempMedia(t.id);
      reclaimed++;
    }
  }
  // Unreferenced local files older than the window (store lost track).
  // Posters are separate files (<name>-poster.jpg, stored as
  // entry.posterPath) — they must be referenced too, or the sweep deletes
  // every video poster older than 2 hours while the DTO still advertises
  // its posterUrl.
  const referenced = new Set();
  for (const p of store.allPosts()) {
    if (p.thumbnailFile) referenced.add(path.basename(p.thumbnailFile.path || ''));
    for (const f of p.mediaFiles || []) {
      referenced.add(path.basename(f.path || ''));
      if (f.posterPath) referenced.add(path.basename(f.posterPath));
    }
  }
  for (const t of store.allTempMedia()) {
    referenced.add(path.basename(t.path || ''));
    if (t.posterPath) referenced.add(path.basename(t.posterPath));
  }
  try {
    for (const name of require('fs').readdirSync(UPLOAD_DIR)) {
      if (referenced.has(name)) continue;
      const full = path.join(UPLOAD_DIR, name);
      let stat;
      try { stat = require('fs').statSync(full); } catch { continue; }
      if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
      try { require('fs').unlinkSync(full); reclaimed++; } catch { /* already gone */ }
    }
  } catch { /* uploads dir missing */ }
  if (reclaimed > 0) console.log(`[media] temp sweep reclaimed ${reclaimed} file(s)`);
}

// Retention: finished posts (published / failed) older than 30 days are
// deleted from the JSON file + both databases, so the store never grows
// forever. Drafts and scheduled posts are never touched — they are the
// user's intent, not history. A post's age is measured from updatedAt
// (when it was published / failed), falling back to createdAt.
const POST_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
function pruneOldPosts() {
  const cutoff = Date.now() - POST_RETENTION_MS;
  const ids = [];
  for (const p of store.allPosts()) {
    if (p.status !== 'published' && p.status !== 'failed') continue;
    if (Date.parse(p.updatedAt || p.createdAt || 0) >= cutoff) continue;
    ids.push(p.id);
  }
  for (const id of ids) {
    const post = store.getPost(id);
    if (post) media.deleteMedia(post);
    store.deletePost(id);
  }
  if (ids.length > 0) console.log(`[store] retention pruned ${ids.length} post(s) older than 30 days`);
}

async function start() {
  await store.init();
  // A post stuck in "publishing" never recovers by itself: duePosts()
  // only picks "scheduled", PATCH rejects "publishing", and a crash or
  // restart mid-publish leaves it wedged. Reset any that survived a
  // restart to failed, so the user can retry or delete them.
  for (const p of store.allPosts()) {
    if (p.status === 'publishing') {
      store.upsertPost({
        ...p, status: 'failed',
        failureReason: 'interrupted by restart',
        updatedAt: new Date().toISOString(),
      });
      console.log(`[store] reset stuck publishing post ${p.id} to failed`);
    }
  }
  // Restore any local media file that is missing (e.g. after a VM rebuild)
  // from the Oracle bucket, so /uploads keeps serving it.
  for (const post of store.allPosts()) {
    await media.ensureLocalFiles(post);
  }
  // Reclaim staged files abandoned before a save, on startup and hourly.
  sweepTempMedia();
  setInterval(sweepTempMedia, 60 * 60 * 1000);
  // Drop finished posts older than 30 days, on startup and hourly.
  pruneOldPosts();
  setInterval(pruneOldPosts, 60 * 60 * 1000);
  app.listen(PORT, () => {
    console.log(`facebook-post-planner-backend listening on :${PORT}`);
    console.log(`facebook configured: ${facebook.configured()}`);
    publisher.start();
  });
}

start().catch((e) => {
  console.error('backend failed to start:', e);
  process.exit(1);
});

// Defence in depth: an unhandled rejection anywhere else (a DB write,
// a bucket call) must not take the whole process down silently.
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e && e.message ? e.message : e);
});
