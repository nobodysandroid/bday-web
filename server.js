import express from 'express';
import helmet from 'helmet';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE;
const SESSION_SECRET = process.env.SESSION_SECRET;
const DATA_DIR = process.env.DATA_DIR || '/var/data';
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DATA_FILE = path.join(DATA_DIR, 'memories.json');

if (!ADMIN_PASSCODE || !SESSION_SECRET) {
  console.error('Missing required environment variables: ADMIN_PASSCODE and SESSION_SECRET');
  process.exit(1);
}

await fs.mkdir(UPLOAD_DIR, { recursive: true });
try { await fs.access(DATA_FILE); }
catch { await fs.writeFile(DATA_FILE, '[]', 'utf8'); }

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const ext = (path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin').slice(0, 12);
      cb(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/') && !file.mimetype.startsWith('video/')) return cb(new Error('Only image and video files are allowed.'));
    cb(null, true);
  }
});

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(express.json({ limit: '1mb' }));
app.use('/media', express.static(UPLOAD_DIR, { immutable: true, maxAge: '1y' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many attempts. Please wait 15 minutes.' } });
const safeEqual = (a, b) => { const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b)); return aa.length === bb.length && crypto.timingSafeEqual(aa, bb); };
const sign = value => crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
function makeSession() { const payload = `${Date.now() + 12 * 60 * 60 * 1000}`; return `${payload}.${sign(payload)}`; }
function isAdmin(req) {
  const token = req.headers.cookie?.split(';').map(x => x.trim()).find(x => x.startsWith('puru_admin='))?.slice('puru_admin='.length);
  if (!token) return false;
  try { const [expires, signature] = decodeURIComponent(token).split('.'); return !!expires && !!signature && Number(expires) > Date.now() && safeEqual(signature, sign(expires)); }
  catch { return false; }
}
const requireAdmin = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'Please unlock the Author’s Desk first.' });
const cookieOptions = `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${12 * 60 * 60}`;
const clearCookie = 'Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
const bool = v => v === true || v === 'true';

let writeQueue = Promise.resolve();
async function getItems() { return JSON.parse(await fs.readFile(DATA_FILE, 'utf8')); }
async function saveItems(items) {
  writeQueue = writeQueue.then(async () => {
    const temp = `${DATA_FILE}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(items, null, 2), 'utf8');
    await fs.rename(temp, DATA_FILE);
  });
  return writeQueue;
}
function cleanFields(body = {}) {
  return {
    destination: String(body.destination || 'story').slice(0, 40), film: String(body.film || '').slice(0, 40),
    title: String(body.title || '').slice(0, 160), caption: String(body.caption || '').slice(0, 12000),
    date: String(body.date || '').slice(0, 20), featured: bool(body.featured), thumbnail: bool(body.thumbnail), slideshow: bool(body.slideshow)
  };
}

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.get('/api/content', async (_req, res) => {
  try { res.json({ items: await getItems() }); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Could not load saved memories.' }); }
});
app.get('/api/admin/session', (req, res) => res.json({ authenticated: isAdmin(req) }));
app.post('/api/admin/login', loginLimiter, (req, res) => {
  if (!safeEqual(req.body?.passcode || '', ADMIN_PASSCODE)) return res.status(401).json({ error: 'That passphrase is not quite right.' });
  res.setHeader('Set-Cookie', `puru_admin=${encodeURIComponent(makeSession())}; ${cookieOptions}`); res.json({ ok: true });
});
app.post('/api/admin/logout', (_req, res) => { res.setHeader('Set-Cookie', `puru_admin=; ${clearCookie}`); res.json({ ok: true }); });
app.post('/api/admin/items', requireAdmin, async (req, res) => {
  try { const items = await getItems(); const item = { id: crypto.randomUUID(), ...cleanFields(req.body), type: 'text', url: '', mime: '', positionX: 50, positionY: 50 }; items.push(item); await saveItems(items); res.status(201).json({ item }); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Could not save this moment.' }); }
});
app.post('/api/admin/upload', requireAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose a photo or video first.' });
    const fields = cleanFields(req.body); const type = req.file.mimetype.startsWith('video/') ? 'video' : 'image';
    const item = { id: crypto.randomUUID(), ...fields, type, mime: req.file.mimetype, url: `/media/${req.file.filename}`, storagePath: req.file.filename, positionX: 50, positionY: 50 };
    const items = await getItems(); items.push(item); await saveItems(items); res.status(201).json({ item });
  } catch (err) { if (req.file?.path) await fs.unlink(req.file.path).catch(() => {}); console.error(err); res.status(500).json({ error: 'Upload failed. Please try again.' }); }
});
app.patch('/api/admin/items/:id', requireAdmin, async (req, res) => {
  try {
    const items = await getItems(); const item = items.find(x => x.id === req.params.id);
    if (!item) return res.status(404).json({ error: 'Moment not found.' });
    const patch = req.body || {};
    for (const key of ['caption', 'title', 'date']) if (key in patch) item[key] = String(patch[key] ?? '').slice(0, key === 'caption' ? 12000 : key === 'title' ? 160 : 20);
    for (const key of ['featured', 'thumbnail', 'slideshow']) if (key in patch) item[key] = bool(patch[key]);
    for (const key of ['positionX', 'positionY']) if (key in patch && Number.isFinite(Number(patch[key]))) item[key] = Math.max(0, Math.min(100, Number(patch[key])));
    await saveItems(items); res.json({ item });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not update this moment.' }); }
});
app.delete('/api/admin/items/:id', requireAdmin, async (req, res) => {
  try {
    const items = await getItems(); const index = items.findIndex(x => x.id === req.params.id);
    if (index < 0) return res.status(404).json({ error: 'Moment not found.' });
    const [item] = items.splice(index, 1); await saveItems(items);
    if (item.storagePath) await fs.unlink(path.join(UPLOAD_DIR, path.basename(item.storagePath))).catch(err => console.warn('Could not remove uploaded file:', err.message));
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not delete this moment.' }); }
});
// ==========================================
// PURU WEBSITE - SECURE BULK MIGRATION
// ==========================================

app.post('/api/admin/import-item', requireAdmin, upload.single('file'), async (req, res) => {
  let uploadedPath = null;

  try {
    const item = JSON.parse(req.body.item || '{}');

    if (!item.id || typeof item.id !== 'string') {
      return res.status(400).json({ error: 'Invalid item ID.' });
    }

    const allowedFields = [
      'id', 'destination', 'film', 'title', 'caption', 'date',
      'type', 'mime', 'featured', 'thumbnail', 'slideshow',
      'positionX', 'positionY', 'fit', 'createdAt'
    ];

    const clean = {};

    for (const key of allowedFields) {
      if (item[key] !== undefined) clean[key] = item[key];
    }

    clean.destination = String(clean.destination || 'story').slice(0, 40);
    clean.film = String(clean.film || '').slice(0, 40);
    clean.title = String(clean.title || '').slice(0, 160);
    clean.caption = String(clean.caption || '').slice(0, 12000);
    clean.date = String(clean.date || '').slice(0, 40);
    clean.featured = bool(clean.featured);
    clean.thumbnail = bool(clean.thumbnail);
    clean.slideshow = bool(clean.slideshow);

    clean.positionX = Math.max(0, Math.min(100, Number(clean.positionX ?? 50)));
    clean.positionY = Math.max(0, Math.min(100, Number(clean.positionY ?? 50)));

    const items = await getItems();

    // Never overwrite an existing memory.
    if (items.some(existing => existing.id === clean.id)) {
      if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
      return res.json({ ok: true, skipped: true, reason: 'Already exists' });
    }

    if (req.file) {
      uploadedPath = req.file.path;
      clean.type = req.file.mimetype.startsWith('video/') ? 'video' : 'image';
      clean.mime = req.file.mimetype;
      clean.url = `/media/${req.file.filename}`;
      clean.storagePath = req.file.filename;
    } else {
      clean.type = clean.type || 'text';
      clean.mime = clean.mime || '';
      clean.url = '';
    }

    items.push(clean);
    await saveItems(items);

    res.status(201).json({ ok: true, item: clean });
  } catch (err) {
    if (uploadedPath) await fs.unlink(uploadedPath).catch(() => {});
    console.error('Migration import error:', err);
    res.status(400).json({ error: 'Could not import this memory.' });
  }
});
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, _req, res, _next) => {
  console.error(err);
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Files must be 50 MB or smaller.' });
  res.status(400).json({ error: err.message || 'Something went wrong.' });
});
app.listen(PORT, () => console.log(`Puru Birthday World listening on ${PORT}; data directory: ${DATA_DIR}`));
