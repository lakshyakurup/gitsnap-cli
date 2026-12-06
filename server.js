const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();
const PORT = process.env.PORT || 4000;

app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const DB_DIR = isServerless ? '/tmp' : path.join(__dirname, '.data');
const DB_FILE = path.join(DB_DIR, 'snapshots.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

let memoryStore = [];
let useMemory = false;
const startedAt = Date.now();
const requestLog = [];

function ensureDb() {
  if (useMemory) return;
  try {
    if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
    if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify([]));
  } catch (err) {
    console.warn('File store unavailable, using memory:', err.message);
    useMemory = true;
    memoryStore = [];
  }
}

function readSnapshots() {
  ensureDb();
  if (useMemory) return memoryStore;
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    useMemory = true;
    return memoryStore;
  }
}

function writeSnapshots(data) {
  if (useMemory) {
    memoryStore = data;
    return;
  }
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.warn('Write failed, switching to memory:', err.message);
    useMemory = true;
    memoryStore = data;
  }
}

function track(req) {
  requestLog.unshift({
    at: new Date().toISOString(),
    method: req.method,
    path: req.path,
    ip: req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown',
  });
  if (requestLog.length > 100) requestLog.length = 100;
}

const SECRET_PATTERNS = [
  /([A-Z0-9_]*(?:SECRET|KEY|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|API[_-]?KEY)[A-Z0-9_]*\s*[=:]\s*)(['"]?)([^\s'"\\]+)(\2)/gi,
  /(bearer\s+)[a-zA-Z0-9\-\._~\+\/]+=*/gi,
  /\b(sk-[a-zA-Z0-9]{20,})\b/g,
  /\b(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{16,}\b/g,
  /\b(sk-ant-[a-zA-Z0-9\-]{20,})\b/g,
  /\b(xox[baprs]-[a-zA-Z0-9-]{10,})\b/g,
  /\b(ghp_[a-zA-Z0-9]{30,})\b/g,
  /\b(gho_[a-zA-Z0-9]{30,})\b/g,
  /\b(github_pat_[a-zA-Z0-9_]{20,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(AIza[0-9A-Za-z\-_]{30,})\b/g,
  /\beyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*\b/g,
  /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/g,
  /(postgres(?:ql)?:\/\/[^\s'"]+)/gi,
  /(mysql:\/\/[^\s'"]+)/gi,
  /(mongodb(?:\+srv)?:\/\/[^\s'"]+)/gi,
  /(redis:\/\/[^\s'"]+)/gi,
];

function sanitizeText(text) {
  if (!text || typeof text !== 'string') return '';
  let s = text;
  for (const pattern of SECRET_PATTERNS) {
    s = s.replace(pattern, (match, g0) => {
      if (g0 && typeof g0 === 'string' && (g0.includes('=') || g0.includes(':'))) {
        return g0 + '[REDACTED]';
      }
      return '[REDACTED]';
    });
  }
  s = s.replace(/[a-zA-Z0-9+/_=-]{32,}/g, (value) => {
    const frequencies = new Map();
    for (const c of value) frequencies.set(c, (frequencies.get(c) || 0) + 1);
    let entropy = 0;
    for (const count of frequencies.values()) {
      const p = count / value.length;
      entropy -= p * Math.log2(p);
    }
    return entropy >= 4.2 ? '[REDACTED]' : value;
  });
  return s;
}

function formatMarkdown(snapshot) {
  let md = `## Git Context Snapshot\n**Branch:** ${snapshot.branch || 'unknown'}\n\n`;
  if (snapshot.status) md += `### Status\n\`\`\`\n${snapshot.status}\n\`\`\`\n\n`;
  if (snapshot.recentFiles) md += `### Recent Files\n\`\`\`\n${snapshot.recentFiles}\n\`\`\`\n\n`;
  if (snapshot.diff) md += `### Diff\n\`\`\`diff\n${snapshot.diff}\n\`\`\`\n\n`;
  if (snapshot.commitLog) md += `### Commits\n\`\`\`\n${snapshot.commitLog}\n\`\`\`\n`;
  return md;
}

app.get('/health', (req, res) => {
  track(req);
  res.json({
    status: 'ok',
    service: 'gitsnap-cli',
    version: '1.1.0',
    storage: useMemory ? 'memory' : 'file',
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    snapshots: readSnapshots().length,
    region: process.env.VERCEL_REGION || 'local',
  });
});

app.get('/api/snapshots', (req, res) => {
  track(req);
  const data = readSnapshots();
  res.json({ count: data.length, snapshots: data });
});

app.post('/api/snapshots', (req, res) => {
  track(req);
  const body = req.body || {};
  const data = readSnapshots();
  const snap = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    branch: body.branch || 'unknown',
    status: body.status || '',
    diff: body.diff || '',
    commitLog: body.commitLog || '',
    recentFiles: body.recentFiles || '',
    generatedAt: new Date().toISOString(),
    source: body.source || 'api',
  };
  for (const key of ['status', 'diff', 'commitLog', 'recentFiles']) {
    if (typeof snap[key] === 'string') snap[key] = sanitizeText(snap[key]);
  }
  data.unshift(snap);
  if (data.length > 200) data.length = 200;
  writeSnapshots(data);
  res.status(201).json(snap);
});

app.get('/api/snapshots/:id', (req, res) => {
  track(req);
  const found = readSnapshots().find((s) => s.id === req.params.id);
  if (!found) return res.status(404).json({ error: 'Snapshot not found' });
  res.json(found);
});

app.post('/api/sanitize', (req, res) => {
  track(req);
  const text = typeof req.body?.text === 'string' ? req.body.text : '';
  const cleaned = sanitizeText(text);
  const after = (cleaned.match(/\[REDACTED\]/g) || []).length;
  res.json({
    originalLength: text.length,
    cleanedLength: cleaned.length,
    redactions: after,
    cleaned,
  });
});

app.post('/api/format', (req, res) => {
  track(req);
  const body = req.body || {};
  const snapshot = {
    branch: body.branch || 'main',
    status: sanitizeText(body.status || ''),
    diff: sanitizeText(body.diff || ''),
    commitLog: sanitizeText(body.commitLog || ''),
    recentFiles: sanitizeText(body.recentFiles || ''),
  };
  res.json({ markdown: formatMarkdown(snapshot), json: snapshot });
});

app.get('/api/meta', (req, res) => {
  track(req);
  res.json({
    name: 'gitsnap-cli',
    version: '1.1.0',
    description: 'Safe, fast, AI-ready Git context snapshots',
    endpoints: [
      { method: 'GET', path: '/health', desc: 'Service health' },
      { method: 'GET', path: '/api/snapshots', desc: 'List stored snapshots' },
      { method: 'POST', path: '/api/snapshots', desc: 'Store a snapshot' },
      { method: 'GET', path: '/api/snapshots/:id', desc: 'Get one snapshot' },
      { method: 'POST', path: '/api/sanitize', desc: 'Live secret redaction demo' },
      { method: 'POST', path: '/api/format', desc: 'Format context as Markdown/JSON' },
      { method: 'GET', path: '/api/meta', desc: 'This metadata' },
      { method: 'GET', path: '/api/debug', desc: 'Runtime debug info' },
      { method: 'POST', path: '/api/demo/sample', desc: 'Sample leak + sanitized output' },
    ],
    flags: [
      { flag: '--diff / -d', default: 'off', desc: 'Include unstaged git diff' },
      { flag: '--copy / -c', default: 'off', desc: 'Copy output to clipboard' },
      { flag: '--commits / -n', default: '3', desc: 'Recent commits (1-50)' },
      { flag: '--files / -f', default: '0', desc: 'Recent file paths (0-50)' },
      { flag: '--json / -j', default: 'off', desc: 'JSON instead of Markdown' },
      { flag: '--upload / -u', default: 'off', desc: 'POST to local API' },
      { flag: '--no-secret-mask', default: 'off', desc: 'Disable masking (dangerous)' },
      { flag: '--api-url', default: 'http://localhost:4000/api', desc: 'Upload base URL' },
    ],
    modules: [
      { file: 'index.js', role: 'CLI entry point' },
      { file: 'cli.js', role: 'Flag parser, workflow, upload, clipboard' },
      { file: 'gitService.js', role: 'Git command integration' },
      { file: 'sanitizer.js', role: 'Secret / high-entropy redaction' },
      { file: 'markdownFormatter.js', role: 'AI-ready Markdown output' },
      { file: 'server.js', role: 'Express API + product site backend' },
      { file: 'public/index.html', role: 'Product website UI' },
    ],
  });
});

app.get('/api/debug', (req, res) => {
  track(req);
  res.json({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    vercel: Boolean(process.env.VERCEL),
    region: process.env.VERCEL_REGION || null,
    storage: useMemory ? 'memory' : 'file',
    dbFile: useMemory ? null : DB_FILE,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    snapshotCount: readSnapshots().length,
    recentRequests: requestLog.slice(0, 20),
    env: {
      NODE_ENV: process.env.NODE_ENV || null,
      VERCEL_ENV: process.env.VERCEL_ENV || null,
    },
  });
});

app.post('/api/demo/sample', (req, res) => {
  track(req);
  const sample = {
    branch: 'feature/auth-refactor',
    status: ' M src/auth.js\n?? src/utils/token.js',
    recentFiles: 'src/auth.js\nsrc/utils/token.js\nREADME.md',
    diff: `diff --git a/src/auth.js b/src/auth.js\n@@ -10,6 +10,9 @@\n+const API_KEY = "sk-proj-EXAMPLE_SECRET_DO_NOT_USE";\n+const token = "ghp_abcdefghijklmnopqrstuvwxyz123456";\n function login() {\n-  return true;\n+  return refresh();\n }`,
    commitLog: 'a1b2c3d - Example Author: Fix token expiry\ne4f5a6b - Example Author: Add refresh logic',
  };
  const cleaned = {
    branch: sample.branch,
    status: sanitizeText(sample.status),
    recentFiles: sanitizeText(sample.recentFiles),
    diff: sanitizeText(sample.diff),
    commitLog: sanitizeText(sample.commitLog),
  };
  res.json({ raw: sample, sanitized: cleaned, markdown: formatMarkdown(cleaned) });
});

// Product website
app.get('/', (req, res) => {
  track(req);
  const indexPath = path.join(PUBLIC_DIR, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(indexPath);
  }
  res.type('html').send('<h1>Gitsnap</h1><p>public/index.html missing</p>');
});

app.use(express.static(PUBLIC_DIR));

if (require.main === module) {
  ensureDb();
  app.listen(PORT, () => console.log(`🚀 Gitsnap API on :${PORT}`));
}

module.exports = app;
