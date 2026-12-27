const fs = require('fs');
const GRAPH = 'https://graph.facebook.com/v27.0';
const store = require('./store');

function envConfigured() {
  return Boolean(process.env.FB_PAGE_TOKEN && process.env.FB_PAGE_ID);
}

// Resolve the Page + token for a post: the post's connected Page first,
// then the env-configured Page.
function pageFor(post) {
  if (post && post.pageId) {
    const page = store.getPage(post.pageId);
    if (page && page.accessToken) return { id: page.id, token: page.accessToken };
  }
  if (envConfigured()) return { id: process.env.FB_PAGE_ID, token: process.env.FB_PAGE_TOKEN };
  return null;
}

function configured() {
  return store.allPages().length > 0 || envConfigured();
}

// Graph call. GET puts params in the query string; POST sends them as a
// form-encoded body (what the Graph API expects for publishing). The old
// code did fetch(url) for everything, so every publish went out as a GET.
async function graph(path, { params = {}, method = 'GET', token } = {}) {
  const url = new URL(GRAPH + path);
  let body = null;
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  } else {
    body = new URLSearchParams(params);
  }
  // The access token goes in the Authorization header, not the URL
  // query string — a query-string token lands in server logs, and in
  // the browser case in history. (The video-upload calls below use
  // `Authorization: OAuth` for the upload endpoint, which is its own
  // documented scheme.)
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  // No timeout means a hung Facebook connection sticks the publisher on
  // one post forever (the video-story poll only checks its deadline after
  // a fetch returns). 30s is generous for a Graph call.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30 * 1000);
  let res;
  try {
    res = await fetch(url, {
      method,
      ...(body ? { body } : {}),
      headers,
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Facebook API timed out (30s)');
    throw e;
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Attach the HTTP status and Facebook's error code to the thrown
    // error, so the publisher can tell a transient failure (timeout,
    // 5xx, rate-limit) from a permanent one (validation, bad token)
    // and only retry the transient ones.
    const err = new Error(data?.error?.message || `Facebook API ${res.status}`);
    err.status = res.status;
    if (typeof data?.error?.code === 'number') err.code = data.error.code;
    if (typeof data?.error?.error_subcode === 'number') err.subcode = data.error.error_subcode;
    throw err;
  }
  return data;
}

// Verify a Facebook user token for the web proxy: the token must belong
// to a user who manages one of the Pages connected to this backend. The
// Netlify Function calls this before proxying any /api/* request, so the
// proxy is not an open relay — a caller needs a real Facebook login that
// manages the connected Page, not just any token. Returns the matching
// Page id, or null.
//
// Bootstrap: when the backend holds NO connected Pages at all (fresh
// install, or the page store was lost), the strict check can never pass —
// every request, including the one that connects the first Page, is
// rejected, and the scheduler is deadlocked with no way back in through
// the UI. In that state only, accept any login that manages at least one
// Page, so the first Page can be connected. As soon as one Page is
// connected, the strict check below applies again.
async function verifyUserToken(userToken) {
  if (!userToken || typeof userToken !== 'string') return null;
  const managed = new Set();
  try {
    let after = null;
    for (let page = 0; page < 10; page++) {
      const accounts = await graph('/me/accounts', {
        params: { fields: 'id', limit: 100, ...(after ? { after } : {}) }, token: userToken,
      });
      for (const p of accounts?.data || []) managed.add(p.id);
      after = accounts?.paging?.cursors?.after;
      if (!after || !(accounts?.data || []).length) break;
    }
  } catch { return null; }
  if (managed.size === 0) return null;
  const connected = store.allPages().map((p) => p.id);
  if (connected.length === 0) {
    // Bootstrap is gated when FB_BOOTSTRAP_USER_IDS is set (comma-separated
    // app-scoped Facebook user ids): only those logins may connect the
    // first Page. Unset keeps the legacy any-Page-manager behaviour so a
    // fresh install is never deadlocked, but log it loudly.
    const allow = (process.env.FB_BOOTSTRAP_USER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (allow.length > 0) {
      try {
        const me = await graph('/me', { params: { fields: 'id' }, token: userToken });
        if (!allow.includes(String(me.id))) return null;
      } catch { return null; }
    } else {
      console.warn('[auth] bootstrap verify accepted a Page manager with no FB_BOOTSTRAP_USER_IDS gate set');
    }
    return [...managed][0];
  }
  for (const id of connected) {
    if (managed.has(id)) return id;
  }
  return null;
}

// Revoke a Page access token at Facebook: DELETE /{page-id}/permissions
// with the Page token removes every permission the Page granted to the
// app, which invalidates the token so it can never publish again. Used
// when a Page is disconnected. Best-effort — the caller still removes the
// Page locally even if this fails (e.g. the token already expired).
async function revokePageToken(pageId, token) {
  await graph(`/${pageId}/permissions`, { method: 'DELETE', token });
}

// A Page's profile picture URL, via the Page token. One Graph call, no
// rate-limit concern (it is the picture field on the Page, not an insights
// metric). Returns null when the picture cannot be read.
async function pagePictureUrl(pageId, token) {
  try {
    const d = await graph(`/${pageId}`, { params: { fields: 'picture.type(large)' }, token });
    const url = d.picture?.data?.url;
    return (typeof url === 'string' && url) ? url : null;
  } catch { return null; }
}

// AI-generated disclosure. Reels and video stories accept is_ai_generated
// in the finish call; feed posts/photos/videos only via the v27.0 edit
// endpoint after publishing. Best-effort: a label failure never fails or
// duplicates the publish, it is logged for a manual fix.
async function applyAiLabel(facebookPostId, page) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await graph(`/${facebookPostId}`, {
        method: 'POST', params: { is_ai_generated: 'true' }, token: page.token,
      });
      return;
    } catch (e) {
      if (attempt === 3) console.error('[facebook] AI label failed for', facebookPostId, e.message);
      else await new Promise((r) => setTimeout(r, attempt * 5000));
    }
  }
}

// Custom reel cover: POST /{video-id}/thumbnails with the image bytes as
// multipart `source` and is_preferred=true. Facebook may still be
// processing the video right after finish, so retry a few times.
// Best-effort like the AI label.
async function applyReelThumbnail(videoId, thumbnailFile, page) {
  let bytes;
  try {
    bytes = thumbnailFile.path
      ? fs.readFileSync(thumbnailFile.path)
      : Buffer.from(await (await fetch(thumbnailFile.url, { signal: AbortSignal.timeout(30 * 1000) })).arrayBuffer());
  } catch (e) {
    console.error('[facebook] reel thumbnail unreadable:', e.message);
    return;
  }
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const form = new FormData();
      form.append('source', new Blob([bytes], { type: thumbnailFile.mimetype || 'image/jpeg' }), 'thumbnail.jpg');
      form.append('is_preferred', 'true');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 60 * 1000);
      let res;
      try {
        res = await fetch(`${GRAPH}/${videoId}/thumbnails`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${page.token}` },
          body: form,
          signal: ctrl.signal,
        });
      } finally { clearTimeout(timer); }
      if (res.ok) return;
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.error?.message || `thumbnail upload ${res.status}`);
    } catch (e) {
      if (attempt === 4) console.error('[facebook] reel thumbnail failed for', videoId, e.message);
      else await new Promise((r) => setTimeout(r, attempt * 10000));
    }
  }
}


// Post the first comment right after publishing. Best-effort with
// retries (Facebook may need a moment before the post accepts
// comments); a failure is logged and never fails or duplicates the post.
async function postFirstComment(targetId, page, text) {
  if (!targetId || !text) return;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await graph(`/${targetId}/comments`, {
        params: { message: text }, method: 'POST', token: page.token,
      });
      return;
    } catch (e) {
      // A permission error (#200) will not fix itself in seconds — the
      // Page token lacks pages_manage_engagement. Fail fast instead of
      // adding ~30s of retries to every publish.
      if (/\(#200\)|sufficient permissions/.test(e.message)) {
        console.error('[facebook] first comment failed for', targetId, e.message);
        return;
      }
      if (attempt === 4) console.error('[facebook] first comment failed for', targetId, e.message);
      else await new Promise((r) => setTimeout(r, attempt * 5000));
    }
  }
}

async function publishPost(post, mediaFiles) {
  const page = pageFor(post);
  if (!page) {
    return { ok: false, reason: 'No Facebook Page connected (connect a Page from the website, or set FB_PAGE_TOKEN and FB_PAGE_ID)' };
  }
  if (post.type === 'story') return publishStory(post, mediaFiles, page);
  const params = { message: post.caption };
  if (mediaFiles.length === 0) {
    const body = await graph(`/${page.id}/feed`, { params, method: 'POST', token: page.token });
    if (post.aiGenerated && body.id) await applyAiLabel(body.id, page);
    if (post.firstComment && body.id) await postFirstComment(body.id, page, post.firstComment);
    return { ok: true, facebookPostId: body.id };
  }
  if (post.type === 'reel') return publishReel(post, mediaFiles, page);
  if (mediaFiles[0].mimetype.startsWith('video/')) {
    const body = await graph(`/${page.id}/videos`, {
      params: { ...params, file_url: mediaFiles[0].url, description: post.caption },
      method: 'POST', token: page.token,
    });
    if (post.aiGenerated && body.id) await applyAiLabel(body.id, page);
    if (post.firstComment && body.id) await postFirstComment(body.id, page, post.firstComment);
    return { ok: true, facebookPostId: body.id };
  }
  const attached = [];
  for (const f of mediaFiles) {
    const body = await graph(`/${page.id}/photos`, {
      params: { url: f.url, published: 'false' }, method: 'POST', token: page.token,
    });
    attached.push({ media_fbid: body.id });
  }
  const body = await graph(`/${page.id}/feed`, {
    params: { ...params, attached_media: JSON.stringify(attached) },
    method: 'POST', token: page.token,
  });
  if (post.aiGenerated && body.id) await applyAiLabel(body.id, page);
  if (post.firstComment && body.id) await postFirstComment(body.id, page, post.firstComment);
  return { ok: true, facebookPostId: body.id };
}

async function publishStory(post, mediaFiles, page) {
  if (mediaFiles.length === 0) {
    return { ok: false, reason: 'Story needs one photo or video' };
  }
  if (mediaFiles[0].mimetype.startsWith('video/')) {
    return publishVideoStory(mediaFiles[0], page, post.aiGenerated === true);
  }
  if (!mediaFiles[0].mimetype.startsWith('image/')) {
    return { ok: false, reason: 'Story needs one photo or video' };
  }
  // Photo stories are a two-step flow: upload the photo unpublished to
  // get a photo_id, then publish that id to the photo_stories edge.
  // POST /{page-id}/stories with a photo_url is not a publish call —
  // Facebook rejects it as "does not support this operation" (100/33).
  const uploaded = await graph(`/${page.id}/photos`, {
    params: { url: mediaFiles[0].url, published: 'false' },
    method: 'POST', token: page.token,
  });
  const body = await graph(`/${page.id}/photo_stories`, {
    params: { photo_id: uploaded.id },
    method: 'POST', token: page.token,
  });
  return { ok: true, facebookPostId: body.id || body.post_id };
}

// Video stories need a three-phase upload: open a session, upload the
// file to the upload URL Facebook returns, then finish to publish it.
// The video bytes are uploaded directly (resumable protocol) — the
// file_url shortcut and the byte upload both get the file there, but the
// poll must wait for the UPLOAD to finish, not for processing: Facebook
// only starts processing/publishing once finish is called, so waiting
// for processing_phase here timed out forever ("not_started").
async function publishVideoStory(file, page, aiGenerated) {
  const start = await graph(`/${page.id}/video_stories`, {
    params: { upload_phase: 'start' }, method: 'POST', token: page.token,
  });
  const videoId = start.video_id;
  const uploadUrl = start.upload_url;
  if (!videoId || !uploadUrl) throw new Error('Facebook did not start a video story upload session');
  // Read the video bytes from our own public URL, then send them to
  // Facebook. A hung read or upload must not stick the story in
  // "publishing" forever, so both have timeouts.
  const fileRes = await fetch(file.url, { signal: AbortSignal.timeout(60 * 1000) });
  if (!fileRes.ok) throw new Error(`Could not read the story video (${fileRes.status})`);
  const bytes = Buffer.from(await fileRes.arrayBuffer());
  const uploadCtrl = new AbortController();
  const uploadTimer = setTimeout(() => uploadCtrl.abort(), 120 * 1000);
  let uploadRes;
  try {
    uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${page.token}`,
        offset: '0',
        file_size: String(bytes.length),
        'Content-Type': file.mimetype || 'video/mp4',
      },
      body: bytes,
      signal: uploadCtrl.signal,
      duplex: 'half',
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Video story upload timed out (120s)');
    throw e;
  } finally {
    clearTimeout(uploadTimer);
  }
  const uploadBody = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok) {
    throw new Error(uploadBody?.error?.message || uploadBody?.debug_info?.message || `Video story upload failed (${uploadRes.status})`);
  }
  // Wait until Facebook confirms the upload itself is complete, then
  // finish (publish). Processing only starts once finish is called, so
  // polling for processing_phase here would wait forever. Give the
  // upload up to 60 seconds to settle after the POST returned.
  const deadline = Date.now() + 60 * 1000;
  for (;;) {
    const status = await graph(`/${videoId}`, {
      params: { fields: 'status' }, token: page.token,
    });
    const phase = status?.status?.uploading_phase?.status;
    if (phase === 'complete') break;
    if (phase === 'error') throw new Error('Facebook failed to receive the story video');
    if (Date.now() > deadline) throw new Error('Timed out waiting for Facebook to receive the story video');
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  const finish = await graph(`/${page.id}/video_stories`, {
    params: {
      upload_phase: 'finish', video_id: videoId,
      ...(aiGenerated ? { is_ai_generated: 'true' } : {}),
    },
    method: 'POST', token: page.token,
  });
  return { ok: true, facebookPostId: finish.post_id };
}

// Reels are NOT ordinary feed videos. Publishing a video to /{page-id}/videos
// makes a feed video — it never appears in the Reels tab. A real Reel uses
// the dedicated video_reels edge, in the same three-phase shape as a video
// story: start a session, upload the bytes to the returned upload URL, poll
// until the upload is complete, then finish with video_state=PUBLISHED and
// the caption as description. The finish call returns the Reel's post id.
// Reels are vertical (9:16), 3-90 seconds, at least 540x960, 24-60fps, and
// a Page can publish at most 30 via the API in 24 hours. The duration is
// checked here with ffprobe when it is available; a missing ffprobe never
// blocks the publish (Facebook enforces the rest and returns a clear error).
async function publishReel(post, mediaFiles, page) {
  const file = mediaFiles[0];
  if (!file || !file.mimetype.startsWith('video/')) {
    return { ok: false, reason: 'A Reel needs one video' };
  }
  try {
    const { execFile } = require('child_process');
    const probe = await new Promise((resolve) => {
      execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file.path], (err, stdout) => {
        resolve(err ? null : Number(stdout));
      });
    });
    if (probe !== null && Number.isFinite(probe) && (probe < 3 || probe > 90)) {
      return { ok: false, reason: `A Reel must be 3-90 seconds (this video is ${Math.round(probe)}s)` };
    }
  } catch { /* ffprobe missing or unreadable — Facebook enforces the limit */ }
  const start = await graph(`/${page.id}/video_reels`, {
    params: { upload_phase: 'start' }, method: 'POST', token: page.token,
  });
  const videoId = start.video_id;
  const uploadUrl = start.upload_url;
  if (!videoId || !uploadUrl) throw new Error('Facebook did not start a Reel upload session');
  let bytes;
  if (file.path) {
    bytes = fs.readFileSync(file.path);
  } else {
    const fileRes = await fetch(file.url, { signal: AbortSignal.timeout(60 * 1000) });
    if (!fileRes.ok) throw new Error(`Could not read the Reel video (${fileRes.status})`);
    bytes = Buffer.from(await fileRes.arrayBuffer());
  }
  const uploadCtrl = new AbortController();
  const uploadTimer = setTimeout(() => uploadCtrl.abort(), 120 * 1000);
  let uploadRes;
  try {
    uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${page.token}`,
        offset: '0',
        file_size: String(bytes.length),
        'Content-Type': file.mimetype || 'video/mp4',
      },
      body: bytes,
      signal: uploadCtrl.signal,
      duplex: 'half',
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Reel upload timed out (120s)');
    throw e;
  } finally {
    clearTimeout(uploadTimer);
  }
  const uploadBody = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok) {
    throw new Error(uploadBody?.error?.message || uploadBody?.debug_info?.message || `Reel upload failed (${uploadRes.status})`);
  }
  const deadline = Date.now() + 60 * 1000;
  for (;;) {
    const status = await graph(`/${videoId}`, {
      params: { fields: 'status' }, token: page.token,
    });
    const phase = status?.status?.uploading_phase?.status;
    if (phase === 'complete') break;
    if (phase === 'error') throw new Error('Facebook failed to receive the Reel video');
    if (Date.now() > deadline) throw new Error('Timed out waiting for Facebook to receive the Reel video');
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  const finish = await graph(`/${page.id}/video_reels`, {
    params: {
      upload_phase: 'finish',
      video_id: videoId,
      video_state: 'PUBLISHED',
      description: post.caption || '',
      ...(post.aiGenerated ? { is_ai_generated: 'true' } : {}),
    },
    method: 'POST', token: page.token,
  });
  if (post.thumbnailFile) await applyReelThumbnail(videoId, post.thumbnailFile, page);
  if (post.firstComment) await postFirstComment(videoId, page, post.firstComment);
  return { ok: true, facebookPostId: finish.post_id || finish.id };
}

// Exchange a short-lived Page token for a long-lived one (60 days). Needs
// FB_APP_ID + FB_APP_SECRET as backend env vars; without them the token is
// stored as-is and the caller is told it is short-lived.
async function exchangeLongLivedToken(shortToken) {
  const appId = process.env.FB_APP_ID;
  const appSecret = process.env.FB_APP_SECRET;
  if (!appId || !appSecret) return { token: shortToken, longLived: false };
  // POST form body, not a GET query string — the app secret and the
  // token must not land in URL logs.
  const data = await graph('/oauth/access_token', {
    method: 'POST',
    params: {
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: shortToken,
    },
  });
  return { token: data.access_token, longLived: true };
}

// Read one day's earnings value from an insights metric. The two
// monetization metrics report on different scales:
// - content_monetization_earnings: micro-units, the value is an object
//   { amount, currency } — amount / 1e6 = dollars.
// - monetization_approximate_earnings: a bare number, already in dollars.
function earningsAmount(value) {
  if (typeof value === 'number') return value;
  if (value && typeof value.amount === 'number') return value.amount / 1e6;
  if (value && typeof value.value === 'number') return value.value / 1e6;
  return 0;
}

// Total approx earnings for the current calendar month, nothing else.
// Just 2 Graph API calls (the two monetization metrics on the /insights
// edge) — no per-post reads, no shares/likes/comments. The total is NOT
// intertwined with the per-post data, so this costs almost no rate limit.
// These are insights METRICS (Graph v23.0) on the /insights edge — not
// Page fields. Reading them needs the read_insights permission on the Page
// token; without it the edge returns empty data instead of an error.
//
// pageId selects which Page the total is for. Without it the first
// connected Page is used. The app/website pass the currently selected
// Page, so switching Pages shows that Page's earnings instead of the
// first Page's.
async function insights(pageId) {
  if (!configured()) {
    return {
      monetized: false,
      monetizationCriteria: 'Not enrolled in Content Monetization. Check Meta Business Suite > Monetization > View Page eligibility. Earnings show here once the Page is enrolled.',
      totalEarningsUsd: null,
    };
  }
  const pages = store.allPages();
  const found = pageId ? pages.find((p) => p.id === pageId) : null;
  const first = found || pages[0];
  const page = first
    ? { id: first.id, token: first.accessToken }
    : { id: process.env.FB_PAGE_ID, token: process.env.FB_PAGE_TOKEN };

  let total = null;
  let monetized = false;
  const now = new Date();
  const since = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000);
  const until = Math.floor(Date.now() / 1000);
  // monetization_approximate_earnings is the aggregate total across
  // revenue sources, already including the content-monetization program's
  // earnings — so it is the monthly total on its own. Summing it with
  // content_monetization_earnings counted that revenue twice. Only the
  // aggregate is summed here.
  try {
    const res = await graph(`/${page.id}/insights`, {
      params: { metric: 'monetization_approximate_earnings', period: 'day', since, until },
      token: page.token,
    });
    const days = res.data?.[0]?.values || [];
    for (const d of days) {
      const amount = earningsAmount(d.value);
      total = (total ?? 0) + amount;
      if (amount > 0) monetized = true;
    }
  } catch { /* no earnings data — total stays null */ }
  // A non-enrolled Page returns daily buckets of 0, which used to read
  // as monetized=true with $0.00. Only a non-zero total counts as
  // monetized.
  if (monetized) total = total ?? 0;
  return {
    monetized,
    monetizationCriteria: monetized
      ? null
      : 'No Content Monetization earnings found this month. If the Page is enrolled, check that the Page token has the read_insights permission (re-connect the Page after adding it) and see Meta Business Suite > Monetization > View Page eligibility.',
    totalEarningsUsd: total,
  };
}

module.exports = { configured, publishPost, insights, exchangeLongLivedToken, pagePictureUrl, revokePageToken, verifyUserToken };
