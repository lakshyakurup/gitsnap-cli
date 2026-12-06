const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();
const PORT = process.env.PORT || 4000;

app.use(express.json());

// Vercel (and other serverless) filesystems are read-only except /tmp.
// Prefer /tmp when available; fall back to in-memory if writes fail.
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const DB_DIR = isServerless ? '/tmp' : __dirname;
const DB_FILE = path.join(DB_DIR, 'snapshots.json');

let memoryStore = [];
let useMemory = false;

function ensureDb() {
  if (useMemory) return;
  try {
    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(DB_FILE, JSON.stringify([]));
    }
  } catch (err) {
    console.warn('File store unavailable, using in-memory snapshots:', err.message);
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
    console.warn('Write failed, switching to in-memory store:', err.message);
    useMemory = true;
    memoryStore = data;
  }
}

// Landing / health for the public site
app.get('/', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Gitsnap CLI</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #0b0f14; color: #e6edf3;
    }
    main {
      max-width: 36rem; padding: 2rem; text-align: center;
      border: 1px solid #21262d; border-radius: 12px; background: #11161d;
    }
    h1 { margin: 0 0 0.5rem; font-size: 1.75rem; }
    p { margin: 0.5rem 0; color: #9da7b3; line-height: 1.5; }
    a { color: #58a6ff; text-decoration: none; }
    a:hover { text-decoration: underline; }
    code { background: #161b22; padding: 0.15rem 0.4rem; border-radius: 4px; }
    .ok { color: #3fb950; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <h1>Gitsnap CLI</h1>
    <p class="ok">API is live</p>
    <p>Safe, fast, AI-ready Git context snapshots.</p>
    <p>
      <a href="https://github.com/lakshyakurup/gitsnap-cli">GitHub</a>
      · <a href="/health">/health</a>
      · <a href="/api/snapshots">/api/snapshots</a>
    </p>
    <p>Local CLI: <code>npm i -g gitsnap-cli</code> then <code>gitsnap --diff --copy</code></p>
  </main>
</body>
</html>`);
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'gitsnap-cli',
    storage: useMemory ? 'memory' : 'file',
  });
});

app.get('/api/snapshots', (req, res) => {
  res.json(readSnapshots());
});

app.post('/api/snapshots', (req, res) => {
  const data = readSnapshots();
  const snap = {
    id: Date.now().toString(),
    ...req.body,
    generatedAt: new Date().toISOString(),
  };
  data.push(snap);
  writeSnapshots(data);
  res.status(201).json(snap);
});

// Export for Vercel serverless; listen locally.
if (require.main === module) {
  ensureDb();
  app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
}

module.exports = app;
