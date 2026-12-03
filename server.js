const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const dns = require('dns');
const selfsigned = require('selfsigned');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');
const { WebSocketServer } = require('ws');

// Prefer IPv4 for outbound SMTP connections
dns.setDefaultResultOrder('ipv4first');

// Load .env if present (no external dotenv dependency required)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (k && !process.env[k]) process.env[k] = v;
    }
  }
}

const USE_HTTP =
  process.env.USE_HTTP === '1' ||
  Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME);
const PORT = Number(process.env.PORT || (USE_HTTP ? 8080 : 8445));
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');

const PUBLIC_DIR = path.join(__dirname, 'public');
const BG_DIR = path.join(PUBLIC_DIR, 'backgrounds');
const VENDOR_SEG_DIR = path.join(__dirname, 'node_modules', '@mediapipe', 'selfie_segmentation');
const CERT_DIR = path.join(__dirname, 'certs');
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const LEADS_FILE = path.join(__dirname, 'leads.jsonl');

[PUBLIC_DIR, BG_DIR, CERT_DIR, SESSIONS_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      console.warn(`Could not create ${dir}:`, err.message);
    }
  }
});

const BACKGROUNDS = [
  {
    id: 'alpine-peaks',
    name: 'Alpine Golden Peaks',
    subtitle: 'Mountain Sunset & Warm Lights',
    url: '/backgrounds/bg1.jpg',
  },
  {
    id: 'sealink-sunset',
    name: 'Sea Link Sunset',
    subtitle: 'Coastal Bridge & Ocean Glow',
    url: '/backgrounds/bg2.jpg',
  },
];

// Optional Email Configuration (Brevo HTTP API or SMTP via Nodemailer)
const EMAIL_API_KEY = (process.env.EMAIL_API_KEY || '').trim();
const EMAIL_API_URL = (process.env.EMAIL_API_URL || 'https://api.brevo.com/v3/smtp/email').trim();
const MAIL_FROM_ADDRESS = (process.env.MAIL_FROM_ADDRESS || '').trim();
const MAIL_FROM_NAME = (process.env.MAIL_FROM_NAME || 'AI Photo Booth').trim();
const useEmailApi = Boolean(EMAIL_API_KEY && MAIL_FROM_ADDRESS);
const useSmtp = Boolean(!useEmailApi && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

let smtpTransporter = null;
if (useSmtp) {
  smtpTransporter = nodemailer.createTransport({
    pool: true,
    maxConnections: 1,
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    family: 4,
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 20000,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

async function dispatchEmailIfConfigured({ toEmail, backgroundName, photoPath, shareUrl }) {
  if (!useEmailApi && !useSmtp) {
    return { configured: false, sent: false };
  }

  const photoBuffer = fs.readFileSync(photoPath);
  const base64Data = photoBuffer.toString('base64');
  const filename = `booth-photo-${Date.now()}.jpg`;
  const subject = `Your Photo Booth Memory (${backgroundName})`;
  const textBody =
    `Thank you for visiting the Photo Booth!\n\n` +
    `Your photo with "${backgroundName}" is attached.\n` +
    `You can also view, download, or print it here: ${shareUrl}\n`;
  const htmlBody = `
    <div style="font-family: Arial, sans-serif; color: #18181b; line-height: 1.6;">
      <h2 style="color: #ff6900; margin-bottom: 8px;">AI Photo Booth</h2>
      <p>Thank you for stepping into the booth!</p>
      <p>Your photo captured with the <strong>${escapeHtml(backgroundName)}</strong> backdrop is attached below.</p>
      <p><a href="${escapeHtml(shareUrl)}" style="display:inline-block;padding:10px 18px;background:#ff6900;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;">Download or Print Photo</a></p>
    </div>
  `;

  if (useEmailApi) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const resp = await fetch(EMAIL_API_URL, {
        method: 'POST',
        headers: {
          'api-key': EMAIL_API_KEY,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: MAIL_FROM_NAME, email: MAIL_FROM_ADDRESS },
          to: [{ email: toEmail }],
          subject,
          textContent: textBody,
          htmlContent: htmlBody,
          attachment: [{ name: filename, content: base64Data }],
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`Brevo API ${resp.status}: ${errText.slice(0, 200)}`);
      }
      return { configured: true, sent: true, transport: 'brevo' };
    } finally {
      clearTimeout(timer);
    }
  }

  await smtpTransporter.sendMail({
    from: process.env.MAIL_FROM || `${MAIL_FROM_NAME} <${process.env.SMTP_USER}>`,
    to: toEmail,
    subject,
    text: textBody,
    html: htmlBody,
    attachments: [{ filename, content: photoBuffer, contentType: 'image/jpeg' }],
  });
  return { configured: true, sent: true, transport: 'smtp' };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getLocalIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

function getOrCreateCert() {
  const keyPath = path.join(CERT_DIR, 'key.pem');
  const certPath = path.join(CERT_DIR, 'cert.pem');

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
    };
  }

  const ips = getLocalIPs();
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];

  const pems = selfsigned.generate([{ name: 'commonName', value: 'AI-Photo-Booth-Demo' }], {
    days: 365,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames }],
  });

  try {
    fs.writeFileSync(keyPath, pems.private, 'utf8');
    fs.writeFileSync(certPath, pems.cert, 'utf8');
  } catch (err) {
    console.warn('Using in-memory SSL cert:', err.message);
  }
  return { key: pems.private, cert: pems.cert };
}

function getBaseOrigin(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const host = req.headers.host || '';
  if (fwdProto && host) {
    return `${fwdProto}://${host}`;
  }
  const ips = getLocalIPs();
  const proto = USE_HTTP ? 'http' : 'https';
  // Prefer LAN IP so external phones scanning QR can reach the server
  if (ips.length > 0 && (!host || host.startsWith('localhost') || host.startsWith('127.0.0.1'))) {
    return `${proto}://${ips[0]}:${PORT}`;
  }
  if (host) {
    return `${proto}://${host}`;
  }
  return `${proto}://${ips[0] || 'localhost'}:${PORT}`;
}

function readJsonBody(req, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.tflite': 'application/octet-stream',
  '.binarypb': 'application/octet-stream',
  '.data': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const serverHandler = async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/api/info') {
    return sendJson(res, 200, {
      port: PORT,
      ips: getLocalIPs(),
      hasIdleVideo: fs.existsSync(path.join(PUBLIC_DIR, 'idle.mp4')),
      backgrounds: BACKGROUNDS,
      emailConfigured: useEmailApi || useSmtp,
    });
  }

  if (req.method === 'GET' && urlPath.startsWith('/api/session/')) {
    const sessionId = urlPath.slice('/api/session/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
    const sessionDir = path.join(SESSIONS_DIR, sessionId);
    const photoPath = path.join(sessionDir, 'photo.jpg');
    const metaPath = path.join(sessionDir, 'meta.json');

    if (!sessionId || !fs.existsSync(photoPath)) {
      return sendJson(res, 404, { error: 'Photo session not found' });
    }

    let meta = {};
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {}
    }

    return sendJson(res, 200, {
      sessionId,
      photoUrl: `/sessions/${sessionId}/photo.jpg`,
      downloadUrl: `/download/${sessionId}`,
      backgroundName: meta.backgroundName || 'Custom Backdrop',
      createdAt: meta.createdAt || null,
    });
  }

  if (req.method === 'POST' && urlPath === '/api/capture') {
    try {
      const body = await readJsonBody(req);
      const imageData = typeof body.imageData === 'string' ? body.imageData : '';
      const match = imageData.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i);
      if (!match) {
        return sendJson(res, 400, { error: 'Valid base64 imageData is required' });
      }

      const sessionId = `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const sessionDir = path.join(SESSIONS_DIR, sessionId);
      fs.mkdirSync(sessionDir, { recursive: true });

      const photoPath = path.join(sessionDir, 'photo.jpg');
      fs.writeFileSync(photoPath, Buffer.from(match[2], 'base64'));

      const bgId = String(body.backgroundId || 'alpine-peaks').slice(0, 64);
      const bgObj = BACKGROUNDS.find((b) => b.id === bgId);
      const backgroundName = String(body.backgroundName || bgObj?.name || 'Custom Backdrop').slice(0, 120);

      const meta = {
        sessionId,
        backgroundId: bgId,
        backgroundName,
        createdAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify(meta, null, 2));

      const photoUrl = `/sessions/${sessionId}/photo.jpg`;

      // Also notify the room's LED display(s)
      const roomKey = getClientRoomKey(req);
      broadcastToRoomDisplays(roomKey, {
        type: 'photo-captured',
        sessionId,
        photoUrl,
        backgroundId: bgId,
        backgroundName,
      });

      return sendJson(res, 200, {
        ok: true,
        sessionId,
        photoUrl,
        backgroundId: bgId,
        backgroundName,
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Capture failed' });
    }
  }

  if (req.method === 'POST' && urlPath === '/api/submit-email') {
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const sessionId = String(body.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const email = String(body.email || '').trim();

      if (!sessionId) {
        return sendJson(res, 400, { error: 'Missing photo sessionId' });
      }
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 400, { error: 'Please enter a valid email address' });
      }

      const sessionDir = path.join(SESSIONS_DIR, sessionId);
      const photoPath = path.join(sessionDir, 'photo.jpg');
      const metaPath = path.join(sessionDir, 'meta.json');

      if (!fs.existsSync(photoPath)) {
        return sendJson(res, 404, { error: 'Captured photo session not found' });
      }

      let meta = { sessionId, backgroundName: 'Custom Backdrop' };
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        } catch {}
      }

      const baseOrigin = getBaseOrigin(req);
      const shareUrl = `${baseOrigin}/share/${sessionId}`;

      meta.email = email;
      meta.emailSubmittedAt = new Date().toISOString();
      meta.shareUrl = shareUrl;
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

      try {
        fs.appendFileSync(
          LEADS_FILE,
          JSON.stringify({
            timestamp: meta.emailSubmittedAt,
            sessionId,
            email,
            backgroundName: meta.backgroundName,
            shareUrl,
          }) + '\n'
        );
      } catch (logErr) {
        console.warn('Could not append lead:', logErr.message);
      }

      const qrDataUrl = await QRCode.toDataURL(shareUrl, {
        width: 320,
        margin: 2,
        color: { dark: '#111111', light: '#ffffff' },
      });

      let emailResult = { configured: false, sent: false };
      try {
        emailResult = await dispatchEmailIfConfigured({
          toEmail: email,
          backgroundName: meta.backgroundName,
          photoPath,
          shareUrl,
        });
      } catch (mailErr) {
        console.error('[Email Error]', mailErr.message);
        emailResult = { configured: true, sent: false, error: mailErr.message };
      }

      return sendJson(res, 200, {
        ok: true,
        sessionId,
        shareUrl,
        qrDataUrl,
        emailSent: emailResult.sent,
        emailConfigured: emailResult.configured,
      });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Failed to generate QR' });
    }
  }

  // Direct download route for the captured photo
  if (req.method === 'GET' && urlPath.startsWith('/download/')) {
    const sessionId = urlPath.slice('/download/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
    const filePath = path.join(SESSIONS_DIR, sessionId, 'photo.jpg');
    if (sessionId && fs.existsSync(filePath)) {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Disposition': `attachment; filename="booth-photo-${sessionId}.jpg"`,
        'Content-Length': fs.statSync(filePath).size,
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Photo not found');
    return;
  }

  let filePath;
  let baseDir = PUBLIC_DIR;
  if (urlPath === '/' || urlPath === '/display') {
    filePath = path.join(PUBLIC_DIR, 'display.html');
  } else if (urlPath === '/phone') {
    filePath = path.join(PUBLIC_DIR, 'phone.html');
  } else if (urlPath.startsWith('/share/')) {
    filePath = path.join(PUBLIC_DIR, 'share.html');
  } else if (urlPath.startsWith('/sessions/')) {
    baseDir = SESSIONS_DIR;
    const safeRel = path.normalize(urlPath.slice('/sessions/'.length)).replace(/^(\.\.[/\\])+/, '');
    filePath = path.join(SESSIONS_DIR, safeRel);
  } else if (urlPath.startsWith('/vendor/mediapipe/selfie_segmentation/')) {
    baseDir = VENDOR_SEG_DIR;
    const safeRel = path
      .normalize(urlPath.slice('/vendor/mediapipe/selfie_segmentation/'.length))
      .replace(/^(\.\.[/\\])+/, '');
    filePath = path.join(VENDOR_SEG_DIR, safeRel);
  } else {
    const safeRel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
    filePath = path.join(PUBLIC_DIR, safeRel);
  }

  if (!filePath.startsWith(baseDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);

  if (req.headers.range && (ext === '.mp4' || ext === '.webm')) {
    const parts = req.headers.range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
  });
  fs.createReadStream(filePath).pipe(res);
};

const server = USE_HTTP
  ? http.createServer(serverHandler)
  : https.createServer(getOrCreateCert(), serverHandler);

const wss = new WebSocketServer({ server, maxPayload: 15 * 1024 * 1024 });

// Room-isolated clients: keyed by Wi-Fi IP (or ?room=xyz)
const rooms = new Map();

function getClientRoomKey(req) {
  try {
    const parsed = new URL(req.url || '/', 'http://localhost');
    const customRoom = parsed.searchParams.get('room');
    if (customRoom) {
      return `room:${customRoom.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    }
  } catch {}

  const fwd = req.headers['x-forwarded-for'];
  let ip =
    typeof fwd === 'string' && fwd.length > 0
      ? fwd.split(',')[0].trim()
      : req.socket.remoteAddress || 'unknown';

  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (
    ip === '::1' ||
    ip === '127.0.0.1' ||
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  ) {
    return 'local-lan';
  }
  return `ip:${ip}`;
}

function getRoom(roomKey) {
  if (!rooms.has(roomKey)) {
    rooms.set(roomKey, { displays: new Set(), phones: new Set() });
  }
  return rooms.get(roomKey);
}

function broadcastToSet(set, messageObj) {
  const payload = JSON.stringify(messageObj);
  for (const client of set) {
    if (client.readyState === 1) {
      client.send(payload);
    }
  }
}

function broadcastToRoomDisplays(roomKey, messageObj) {
  const room = rooms.get(roomKey);
  if (room) broadcastToSet(room.displays, messageObj);
}

function sendStatus(roomKey) {
  const room = rooms.get(roomKey);
  if (!room) return;
  const status = {
    type: 'connection-status',
    phoneConnected: room.phones.size > 0,
    displayConnected: room.displays.size > 0,
  };
  broadcastToSet(room.displays, status);
  broadcastToSet(room.phones, status);
}

wss.on('connection', (ws, req) => {
  ws.role = null;
  ws.roomKey = getClientRoomKey(req);
  const room = getRoom(ws.roomKey);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'register') {
      if (msg.role === 'display') {
        ws.role = 'display';
        room.displays.add(ws);
      } else if (msg.role === 'phone') {
        ws.role = 'phone';
        room.phones.add(ws);
      }
      sendStatus(ws.roomKey);
      return;
    }

    if (ws.role === 'phone') {
      broadcastToSet(room.displays, msg);
    } else if (ws.role === 'display') {
      broadcastToSet(room.phones, msg);
    }
  });

  ws.on('close', () => {
    room.displays.delete(ws);
    room.phones.delete(ws);
    if (room.displays.size === 0 && room.phones.size === 0) {
      rooms.delete(ws.roomKey);
    } else {
      sendStatus(ws.roomKey);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLocalIPs();
  const proto = USE_HTTP ? 'http' : 'https';
  console.log('\n======================================================');
  console.log(`  AI Photo Booth Server (${proto.toUpperCase()})`);
  console.log('======================================================');
  console.log(`  LED Screen (Open on Laptop / Vertical LED Display):`);
  console.log(`    ${proto}://localhost:${PORT}`);
  console.log('');
  console.log(`  Phone Camera & Kiosk UI (Open on Phone over Wi-Fi):`);
  if (ips.length > 0) {
    ips.forEach((ip) => console.log(`    ${proto}://${ip}:${PORT}/phone`));
  } else {
    console.log(`    ${proto}://<YOUR-PC-IP>:${PORT}/phone`);
  }
  console.log('');
  console.log(`  Email Dispatch: ${useEmailApi ? 'Brevo API' : useSmtp ? 'SMTP' : 'Demo Mode (Logs to leads.jsonl + QR)'}`);
  console.log('======================================================\n');
});
