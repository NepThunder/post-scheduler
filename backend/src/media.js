// Post media. The VM disk keeps a local copy as a serving cache —
// Facebook keeps fetching from the backend's /uploads URL exactly as
// before. The durable copies live in the Oracle bucket (primary) and the
// Neon S3 bucket (DR), so a lost VM loses no media. On startup, any local
// file that is missing is re-downloaded from the Oracle bucket.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const multer = require('multer');
const mediaStore = require('./db/mediaStore');

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// A video's thumbnail is a still frame pulled out of the file with
// ffmpeg, because the app cannot reliably decode a frame from a remote
// video URL (Coil's VideoFrameDecoder + MediaMetadataRetriever is flaky
// over HTTPS). The poster is a small JPEG next to the video, uploaded
// to both buckets like the video itself, and the DTO carries its URL so
// clients just load a normal image. The website's <video> element shows
// its own first frame, so it never needed this — the poster is for the app.
function makePoster(videoPath) {
  const posterPath = `${videoPath}-poster.jpg`;
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-y', '-i', videoPath, '-ss', '0.5', '-frames:v', '1', '-q:v', '4', posterPath], { timeout: 60 * 1000 }, (err) => {
      if (err) {
        console.error('[media] poster failed:', videoPath, err.message);
        resolve(null);
      } else {
        resolve(posterPath);
      }
    });
  });
}

// If a media entry is a video, generate its poster and store the poster
// alongside it (local file + both buckets). Called after the video is
// saved, for both post media and staged temp media.
async function attachPoster(entry, objectNamePrefix) {
  const mime = entry.path ? detectMime(entry.path) : null;
  const type = (mime && mime !== 'application/octet-stream') ? mime : entry.mimetype;
  if (!type || !type.startsWith('video/')) return;
  const posterPath = await makePoster(entry.path);
  if (!posterPath) return;
  entry.posterPath = posterPath;
  const posterObjectName = `${objectNamePrefix}-poster`;
  entry.posterObjectName = posterObjectName;
  try {
    await mediaStore.uploadToOracle(posterObjectName, posterPath, 'image/jpeg');
  } catch (e) {
    console.error('[media] Oracle poster upload failed:', e.message);
  }
  if (mediaStore.neonConfigured()) {
    try {
      await mediaStore.uploadToNeon(posterObjectName, posterPath, 'image/jpeg');
    } catch (e) {
      console.error('[media] Neon poster upload failed:', e.message);
    }
  }
}

function posterUrl(entry) {
  if (!entry.posterPath) return null;
  const base = publicBaseUrl();
  return `${base}/uploads/${path.basename(entry.posterPath)}`;
}

function deletePoster(entry) {
  if (entry.posterPath) {
    try { fs.unlinkSync(entry.posterPath); } catch { /* already gone */ }
  }
  if (entry.posterObjectName) {
    mediaStore.deleteFromOracle(entry.posterObjectName).catch((e) => {
      console.error('[media] Oracle poster delete failed:', e.message);
    });
    if (mediaStore.neonConfigured()) {
      mediaStore.deleteFromNeon(entry.posterObjectName).catch((e) => {
        console.error('[media] Neon poster delete failed:', e.message);
      });
    }
  }
}

const ALLOWED_UPLOAD_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  // HEIC/HEIF are accepted only to be converted to JPEG at upload (see
  // convertHeicToJpegIfNeeded) — Facebook's Page Photos API does not
  // accept them, and neither app nor website can preview them reliably.
  'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence',
  'video/mp4', 'video/quicktime', 'video/webm',
]);

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 200 * 1024 * 1024 },
  // Only photos and videos are accepted. Anything else is rejected
  // before it is written — the backend stores media on disk and in two
  // buckets, and runs ffmpeg on videos, so arbitrary files must not
  // reach either. The client's real MIME type is checked (not the
  // filename); a mismatch is caught again by detectMime on read.
  fileFilter: (req, file, cb) => {
    if (ALLOWED_UPLOAD_MIMES.has(file.mimetype)) return cb(null, true);
    console.error(`[media] rejected upload with unsupported mimetype: ${file.mimetype || '(none)'}`);
    const err = new Error('unsupported media type — only JPEG, PNG, GIF, WebP, HEIC/HEIF photos and MP4/MOV/WebM videos are accepted'); err.statusCode = 400; cb(err);
  },
});

function publicBaseUrl() {
  return (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
}

// Detect a file's real type from its first bytes. Uploads arrive with
// the wrong mimetype when the client sends application/octet-stream
// (the app did that for every file until 2026-11-22), and the stored
// files have no extension, so neither the stored mimetype nor the
// filename can be trusted — the content is the only reliable signal.
// Used for the DTO and for the /uploads Content-Type, so the app and
// the website can tell a photo from a video and show a thumbnail.
function detectMime(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
    if (buf.toString('ascii', 4, 8) === 'ftyp') {
      // HEIC/HEIF, AVIF and MP4/MOV all share the ftyp box — the brand
      // at bytes 8-12 is what tells them apart. Treating every ftyp as
      // video/mp4 mislabels a HEIC photo as a video.
      const brand = buf.toString('ascii', 8, 12);
      if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'].includes(brand)) return 'image/heic';
      if (['mif1', 'mif2', 'msf1', 'mihf'].includes(brand)) return 'image/heif';
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
      if (brand === 'qt  ') return 'video/quicktime';
      return 'video/mp4';
    }
  } catch { /* file gone — fall through */ }
  return null;
}

const HEIC_MIMES = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);

// Convert a HEIC/HEIF photo to JPEG in place, before it is stored.
// Facebook's Page Photos API accepts JPEG/BMP/PNG/GIF/TIFF only, so a
// HEIC handed to it fails at publish time; converting at upload also
// makes the app/website preview work. Uses libheif's heif-convert
// (Ubuntu package libheif-examples) rather than ffmpeg, whose HEIF
// handling can return a single tile of a tiled phone photo instead of
// the whole image. Quality 95 keeps the re-encode visually lossless;
// Facebook recompresses on publish regardless. Returns the effective
// mimetype. On failure the uploaded file is removed and an error is
// thrown — storing an unconvertible HEIC would only fail later, at
// publish time, with the media already in both buckets.
async function convertHeicToJpegIfNeeded(filePath, mimetype) {
  const detected = detectMime(filePath);
  if (!HEIC_MIMES.has(mimetype) && !HEIC_MIMES.has(detected)) return mimetype;
  const tmp = `${filePath}.converted.jpg`;
  const fail = (message) => {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    try { fs.unlinkSync(filePath); } catch { /* already gone */ }
    const err = new Error(message);
    err.statusCode = 400;
    throw err;
  };
  let size;
  try { size = fs.statSync(filePath).size; } catch { size = 0; }
  await new Promise((resolve, reject) => {
    execFile('heif-convert', ['-q', '95', '--quiet', filePath, tmp],
      { timeout: 120 * 1000 }, (err) => (err ? reject(err) : resolve()));
  }).catch((err) => {
    console.error('[media] HEIC conversion failed:', err.message);
    fail(err.code === 'ENOENT'
      ? 'HEIC photos are not supported on this server yet (heif-convert is missing)'
      : 'could not convert this HEIC photo to JPEG — try exporting it as JPEG and uploading again');
  });
  let newSize = 0;
  try { newSize = fs.statSync(tmp).size; } catch { /* handled below */ }
  if (!newSize || detectMime(tmp) !== 'image/jpeg') {
    fail('could not convert this HEIC photo to JPEG — try exporting it as JPEG and uploading again');
  }
  try { fs.renameSync(tmp, filePath); } catch { fail('could not store the converted JPEG photo'); }
  console.log(`[media] converted HEIC photo ${path.basename(filePath)}: ${size} bytes -> ${newSize} bytes JPEG`);
  return 'image/jpeg';
}

// Facebook rejects any photo over 10 MB through the Graph API (error 100
// "Invalid parameter") — a phone photo straight off the camera is routinely
// 11+ MB at 8192x6144, and the scheduled post just fails with no usable
// detail. Downscale an oversized photo to 2048px on the longest edge (the
// largest size Facebook displays in the feed) before it is stored, so a
// too-big photo can never reach the publish step. Runs on the file multer
// just saved, before the bucket uploads, so the local copy and both durable
// copies are the downscaled version. Photos already within the limits are
// left untouched — no re-encode, no quality loss.
const FB_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const FB_PHOTO_SAFE_BYTES = Math.floor(FB_PHOTO_MAX_BYTES * 0.95);
const FB_PHOTO_MAX_EDGE = 2048;

function photoDimensions(filePath) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', filePath], { timeout: 30 * 1000 }, (err, out) => {
      if (err) return resolve(null);
      const m = /(\d+),(\d+)/.exec(out);
      resolve(m ? { width: Number(m[1]), height: Number(m[2]) } : null);
    });
  });
}

function ffmpegResize(src, dst, toJpeg) {
  const args = ['-y', '-i', src, '-map_metadata', '-1', '-vf', `scale=${FB_PHOTO_MAX_EDGE}:${FB_PHOTO_MAX_EDGE}:force_original_aspect_ratio=decrease`];
  if (toJpeg) args.push('-q:v', '2');
  args.push(dst);
  return new Promise((resolve) => {
    execFile('ffmpeg', args, { timeout: 120 * 1000 }, (err) => resolve(!err));
  });
}

// Resize a photo that would exceed Facebook's limits, in place. Returns
// the photo's effective mimetype — unchanged unless the fallback converted
// it to JPEG. A failure at any step leaves the original file untouched.
async function downscalePhotoIfNeeded(filePath, mimetype) {
  const mime = (mimetype && mimetype !== 'application/octet-stream') ? mimetype : detectMime(filePath);
  if (!mime || !mime.startsWith('image/')) return mimetype;
  let size;
  try { size = fs.statSync(filePath).size; } catch { return mimetype; }
  const dims = await photoDimensions(filePath);
  const maxEdge = dims ? Math.max(dims.width, dims.height) : 0;
  if (size <= FB_PHOTO_SAFE_BYTES && maxEdge <= FB_PHOTO_MAX_EDGE) return mimetype;
  // ffmpeg picks the output format from the filename extension, and the
  // stored files have none — give the temp file the right extension.
  const outExt = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'jpg';
  let tmp = `${filePath}.downscaled.${outExt}`;
  if (!await ffmpegResize(filePath, tmp, mime === 'image/jpeg')) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    return mimetype;
  }
  let newMime = mime;
  let newSize;
  try { newSize = fs.statSync(tmp).size; } catch { return mimetype; }
  // A dense PNG can still exceed the limit at 2048px — fall back to JPEG,
  // which Facebook displays photos as anyway.
  if (newSize > FB_PHOTO_SAFE_BYTES && mime !== 'image/jpeg') {
    const jpgTmp = `${filePath}.downscaled.jpg`;
    if (await ffmpegResize(filePath, jpgTmp, true)) {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
      tmp = jpgTmp;
      newMime = 'image/jpeg';
      try { newSize = fs.statSync(tmp).size; } catch { return mimetype; }
    } else {
      try { fs.unlinkSync(jpgTmp); } catch { /* already gone */ }
    }
  }
  try { fs.renameSync(tmp, filePath); } catch { try { fs.unlinkSync(tmp); } catch { /* already gone */ } return mimetype; }
  console.log(`[media] downscaled photo ${path.basename(filePath)}: ${size} bytes${dims ? `, ${dims.width}x${dims.height}` : ''} -> ${newSize} bytes, max edge ${FB_PHOTO_MAX_EDGE}`);
  return newMime;
}

function mediaFor(post) {
  const base = publicBaseUrl();
  return (post.mediaFiles || []).map((f) => {
    const mimetype = (f.mimetype && f.mimetype !== 'application/octet-stream')
      ? f.mimetype
      : (f.path ? detectMime(f.path) : null) || f.mimetype;
    const out = {
      ...f,
      mimetype,
      // Facebook must be able to fetch the file, so the URL is absolute once
      // PUBLIC_BASE_URL is set (the VM's public address). Without it the
      // relative path still works through the website's /uploads proxy.
      url: f.url || `${base}/uploads/${path.basename(f.path)}`,
    };
    const pUrl = posterUrl(f);
    if (pUrl) out.posterUrl = pUrl;
    return out;
  });
}

function objectNameFor(postId) {
  return `${postId}/${crypto.randomUUID()}`;
}

// Temp (staging) media: a picked file, uploaded before the post exists.
// Same durable copies as a post's media (Oracle + Neon + local disk),
// under a temp/ key so it is never confused with a post's file.
function tempObjectName() {
  return `temp/${crypto.randomUUID()}`;
}


// CPU work (HEIC conversion, downscale, EXIF strip, poster) is capped at
// 2 concurrent jobs — the VM has 1 GB RAM and parallel 200 MB uploads
// must not each spawn ffmpeg/libheif at once.
let cpuActive = 0;
const cpuQueue = [];
function withCpuSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = async () => {
      cpuActive++;
      try { resolve(await fn()); } catch (e) { reject(e); } finally {
        cpuActive--;
        const next = cpuQueue.shift();
        if (next) next();
      }
    };
    if (cpuActive < 2) run(); else cpuQueue.push(run);
  });
}

function clientError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

// The declared MIME type got the file past the filter; verify the actual
// content matches before it is stored or parsed further. HEIC mislabelled
// as JPEG is already converted by the time this runs.
function validateContent(filePath, mimetype) {
  const detected = detectMime(filePath);
  const videoFamily = ['video/mp4', 'video/quicktime'];
  const ok = detected === mimetype
    || (videoFamily.includes(detected) && videoFamily.includes(mimetype));
  if (!ok) {
    try { fs.unlinkSync(filePath); } catch { /* already gone */ }
    throw clientError('file content does not match its declared media type');
  }
  return detected;
}

const MAX_IMAGE_PIXELS = 100 * 1000 * 1000;
async function rejectOversizedImage(filePath, mimetype) {
  if (!mimetype.startsWith('image/')) return;
  const dims = await photoDimensions(filePath);
  if (dims && dims.width * dims.height > MAX_IMAGE_PIXELS) {
    try { fs.unlinkSync(filePath); } catch { /* already gone */ }
    throw clientError('image dimensions are too large');
  }
}

// Strip EXIF/metadata (GPS, device serials) before storage: /uploads is
// public to anyone with the URL until publish, and Facebook strips EXIF
// anyway. ffmpeg auto-rotates from the orientation tag, then
// -map_metadata -1 drops the rest. GIF is skipped (animation).
async function stripMetadata(filePath, mimetype) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimetype)) return;
  const ext = mimetype === 'image/png' ? 'png' : mimetype === 'image/webp' ? 'webp' : 'jpg';
  const tmp = `${filePath}.stripped.${ext}`;
  const args = ['-y', '-i', filePath, '-map_metadata', '-1'];
  if (mimetype !== 'image/png') args.push('-q:v', '2');
  args.push(tmp);
  const ok = await new Promise((resolve) => {
    execFile('ffmpeg', args, { timeout: 120 * 1000 }, (err) => resolve(!err));
  });
  if (!ok) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    return; // keep original rather than lose the upload
  }
  try { fs.renameSync(tmp, filePath); } catch {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

// Shared upload preparation: HEIC -> JPEG, content verification,
// dimension cap, Facebook-limit downscale, metadata strip.
async function prepareUpload(file) {
  return withCpuSlot(async () => {
    let mimetype = await convertHeicToJpegIfNeeded(file.path, file.mimetype);
    mimetype = validateContent(file.path, mimetype);
    await rejectOversizedImage(file.path, mimetype);
    mimetype = await downscalePhotoIfNeeded(file.path, mimetype);
    await stripMetadata(file.path, mimetype);
    return mimetype;
  });
}

async function addTempMedia(file) {
  const objectName = tempObjectName();
  const entry = {
    id: crypto.randomUUID(),
    path: file.path, filename: file.originalname, mimetype: file.mimetype,
    objectName, createdAt: new Date().toISOString(),
  };
  // HEIC becomes JPEG first (Facebook cannot publish HEIC), then a photo
  // over Facebook's 10 MB limit is shrunk — both before storing, so the
  // local copy and both buckets hold the publishable version.
  entry.mimetype = await prepareUpload(file);
  if (entry.mimetype === 'image/jpeg' && /\.hei[cf]$/i.test(entry.filename || '')) {
    entry.filename = entry.filename.replace(/\.hei[cf]$/i, '.jpg');
  }
  try {
    await mediaStore.uploadToOracle(objectName, file.path, entry.mimetype);
  } catch (e) {
    console.error('[media] Oracle bucket upload failed:', e.message);
  }
  if (mediaStore.neonConfigured()) {
    try {
      await mediaStore.uploadToNeon(objectName, file.path, entry.mimetype);
    } catch (e) {
      console.error('[media] Neon S3 upload failed:', e.message);
    }
  }
  await withCpuSlot(() => attachPoster(entry, objectName));
  return entry;
}

// Delete one staged file from local disk + both buckets.
function deleteTempMedia(entry) {
  try { fs.unlinkSync(entry.path); } catch { /* already gone */ }
  deletePoster(entry);
  if (entry.objectName) {
    mediaStore.deleteFromOracle(entry.objectName).catch((e) => {
      console.error('[media] Oracle bucket delete failed:', e.message);
    });
    if (mediaStore.neonConfigured()) {
      mediaStore.deleteFromNeon(entry.objectName).catch((e) => {
        console.error('[media] Neon S3 delete failed:', e.message);
      });
    }
  }
}

// Temp-media URL for the client preview (the staged file is served
// from /uploads, same as a post's media).
function tempMediaUrl(entry) {
  const base = publicBaseUrl();
  return `${base}/uploads/${path.basename(entry.path)}`;
}

// After multer saves a temp file, copy it to the Oracle bucket (primary)
// and the Neon S3 bucket (DR), then return the mediaFiles entry. The local
// file stays as the serving cache. Bucket uploads are best-effort: a
// failed upload is logged and the local file still serves the post.
async function addMedia(post, file) {
  const objectName = objectNameFor(post.id);
  const entry = {
    path: file.path, filename: file.originalname, mimetype: file.mimetype,
    objectName,
  };
  // HEIC becomes JPEG first (Facebook cannot publish HEIC), then a photo
  // over Facebook's 10 MB limit is shrunk — both before storing, so the
  // local copy and both buckets hold the publishable version.
  entry.mimetype = await prepareUpload(file);
  if (entry.mimetype === 'image/jpeg' && /\.hei[cf]$/i.test(entry.filename || '')) {
    entry.filename = entry.filename.replace(/\.hei[cf]$/i, '.jpg');
  }
  try {
    await mediaStore.uploadToOracle(objectName, file.path, entry.mimetype);
  } catch (e) {
    console.error('[media] Oracle bucket upload failed:', e.message);
  }
  if (mediaStore.neonConfigured()) {
    try {
      await mediaStore.uploadToNeon(objectName, file.path, entry.mimetype);
    } catch (e) {
      console.error('[media] Neon S3 upload failed:', e.message);
    }
  }
  await withCpuSlot(() => attachPoster(entry, objectName));
  return entry;
}

function deleteMedia(post) {
  if (post.thumbnailFile) {
    const t = post.thumbnailFile;
    try { fs.unlinkSync(t.path); } catch { /* already gone */ }
    if (t.objectName) {
      mediaStore.deleteFromOracle(t.objectName).catch((e) => {
        console.error('[media] Oracle thumbnail delete failed:', e.message);
      });
      if (mediaStore.neonConfigured()) {
        mediaStore.deleteFromNeon(t.objectName).catch((e) => {
          console.error('[media] Neon thumbnail delete failed:', e.message);
        });
      }
    }
  }
  for (const f of post.mediaFiles || []) {
    try { fs.unlinkSync(f.path); } catch { /* already gone */ }
    deletePoster(f);
    if (f.objectName) {
      mediaStore.deleteFromOracle(f.objectName).catch((e) => {
        console.error('[media] Oracle bucket delete failed:', e.message);
      });
      if (mediaStore.neonConfigured()) {
        mediaStore.deleteFromNeon(f.objectName).catch((e) => {
          console.error('[media] Neon S3 delete failed:', e.message);
        });
      }
    }
  }
}

// Re-download any local file that is missing (e.g. after the VM was
// rebuilt) from the Oracle bucket, so /uploads keeps serving it.
async function ensureLocalFiles(post) {
  const entries = [...(post.mediaFiles || []), ...(post.thumbnailFile ? [post.thumbnailFile] : [])];
  for (const f of entries) {
    if (!f.objectName) continue;
    try {
      fs.accessSync(f.path, fs.constants.F_OK);
    } catch {
      try {
        fs.mkdirSync(path.dirname(f.path), { recursive: true });
        await mediaStore.downloadFromOracle(f.objectName, f.path);
        console.log('[media] restored local file from Oracle bucket:', f.objectName);
      } catch (e) {
        console.error('[media] restore from Oracle bucket failed:', f.objectName, e.message);
      }
    }
    if (f.posterObjectName && f.posterPath) {
      try {
        fs.accessSync(f.posterPath, fs.constants.F_OK);
      } catch {
        try {
          fs.mkdirSync(path.dirname(f.posterPath), { recursive: true });
          await mediaStore.downloadFromOracle(f.posterObjectName, f.posterPath);
          console.log('[media] restored local poster from Oracle bucket:', f.posterObjectName);
        } catch (e) {
          console.error('[media] poster restore failed:', f.posterObjectName, e.message);
        }
      }
    }
  }
}

module.exports = { upload, mediaFor, addMedia, deleteMedia, ensureLocalFiles, addTempMedia, deleteTempMedia, tempMediaUrl, detectMime, attachPoster, posterUrl };
