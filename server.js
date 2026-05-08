const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, '..', 'data', 'configs.json');

app.use(cors());
app.use(bodyParser.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

function readConfigs() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return {}; }
}
function writeConfigs(cfgs) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(cfgs, null, 2));
}
function publicBase(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  return `${proto}://${req.get('host')}`.replace('http://', 'https://');
}
function cfgPrefix(configId) { return `cfg_${configId}__`; }
function encodeId(configId, value) { return `${cfgPrefix(configId)}${value}`; }
function decodeCfg(encoded) {
  const m = String(encoded || '').match(/^cfg_([a-f0-9-]+)__(.+)$/i);
  if (!m) return null;
  return { configId: m[1], innerId: m[2] };
}
function plexHeaders(token) {
  return {
    'X-Plex-Token': token,
    'X-Plex-Product': 'Private Plex Stremio Addon',
    'X-Plex-Version': '1.0',
    'X-Plex-Client-Identifier': 'private-plex-stremio-addon'
  };
}
async function plexGet(baseUrl, token, endpoint, params = {}) {
  const url = new URL(endpoint, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  for (const [k,v] of Object.entries(params)) url.searchParams.set(k, v);
  const r = await axios.get(url.toString(), { headers: { ...plexHeaders(token), Accept: 'application/json' }, timeout: 20000 });
  return r.data;
}
function normalizeConnection(uri) {
  return String(uri || '').replace(/\/$/, '');
}
async function firstWorkingConnection(token, resource) {
  const conns = resource.connections || resource.Connection || [];
  const candidates = conns.map(c => normalizeConnection(c.uri)).filter(Boolean);
  for (const uri of candidates) {
    try {
      await plexGet(uri, token, '/identity');
      return uri;
    } catch (e) {}
  }
  return candidates[0] || null;
}
async function getLibraries(baseUrl, token) {
  const data = await plexGet(baseUrl, token, '/library/sections');
  const dirs = data?.MediaContainer?.Directory || data?.MediaContainer?.directory || [];
  return dirs.map(d => ({ key: String(d.key), title: d.title, type: d.type }));
}
function typeFromPlex(libType) { return libType === 'show' ? 'series' : 'movie'; }
function stremioMetaFromPlex(item, configId, libType) {
  const plexId = item.ratingKey || item.key || item.guid;
  const id = encodeId(configId, `plexitem_${plexId}`);
  const poster = item.thumb ? `/image/${configId}?path=${encodeURIComponent(item.thumb)}` : undefined;
  const background = item.art ? `/image/${configId}?path=${encodeURIComponent(item.art)}` : poster;
  return {
    id,
    type: typeFromPlex(libType),
    name: item.title || 'Untitled',
    poster,
    background,
    description: item.summary || '',
    releaseInfo: item.year ? String(item.year) : undefined
  };
}
async function searchByGuidOrTitle(cfg, stremioId, type) {
  // Fallback global search by title is limited; direct Plex IDs from addon catalog are the main path.
  return null;
}
async function getPlexItem(cfg, innerId, type) {
  if (innerId.startsWith('plexitem_')) {
    const ratingKey = innerId.replace('plexitem_', '');
    const data = await plexGet(cfg.server.uri, cfg.token, `/library/metadata/${ratingKey}`);
    const item = data?.MediaContainer?.Metadata?.[0];
    return item || null;
  }
  return searchByGuidOrTitle(cfg, innerId, type);
}
function streamUrl(cfg, item) {
  const part = item?.Media?.[0]?.Part?.[0];
  if (!part?.key) return null;
  const url = new URL(part.key, cfg.server.uri.endsWith('/') ? cfg.server.uri : cfg.server.uri + '/');
  url.searchParams.set('X-Plex-Token', cfg.token);
  return url.toString();
}

app.get('/configure', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'configure.html')));

app.post('/api/discover', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Missing token' });
    const r = await axios.get('https://plex.tv/api/resources?includeHttps=1&includeRelay=1', {
      headers: { ...plexHeaders(token), Accept: 'application/json' }, timeout: 20000
    });
    const resources = r.data?.MediaContainer?.Device || [];
    const servers = [];
    for (const dev of resources.filter(d => d.provides && String(d.provides).includes('server'))) {
      const uri = await firstWorkingConnection(token, dev);
      if (uri) servers.push({ name: dev.name, clientIdentifier: dev.clientIdentifier, owned: dev.owned === '1' || dev.owned === true, uri });
    }
    res.json({ servers });
  } catch (e) {
    res.status(500).json({ error: 'Discovery failed', detail: e.message, status: e.response?.status, body: e.response?.data });
  }
});

app.post('/api/libraries', async (req, res) => {
  try {
    const { token, server } = req.body;
    if (!token || !server?.uri) return res.status(400).json({ error: 'Missing token/server' });
    const libraries = await getLibraries(server.uri, token);
    res.json({ libraries });
  } catch (e) {
    res.status(500).json({ error: 'Library load failed', detail: e.message, status: e.response?.status, body: e.response?.data });
  }
});

app.post('/api/config', async (req, res) => {
  try {
    const { token, server, libraries } = req.body;
    if (!token || !server?.uri || !libraries?.length) return res.status(400).json({ error: 'Missing token/server/libraries' });
    const configs = readConfigs();
    const id = uuidv4().replace(/-/g, '');
    configs[id] = { id, createdAt: new Date().toISOString(), token, server, libraries };
    writeConfigs(configs);
    res.json({ configId: id, manifestUrl: `${publicBase(req)}/manifest/${id}.json` });
  } catch (e) {
    res.status(500).json({ error: 'Config save failed', detail: e.message });
  }
});

app.get('/manifest/:configId.json', (req, res) => {
  const cfg = readConfigs()[req.params.configId];
  if (!cfg) return res.status(404).json({ error: 'Config not found' });
  const catalogs = cfg.libraries.map(lib => ({
    type: typeFromPlex(lib.type),
    id: encodeId(cfg.id, `lib_${lib.key}`),
    name: `Plex - ${lib.title}`,
    extra: [{ name: 'skip', isRequired: false }, { name: 'search', isRequired: false }]
  }));
  res.json({
    id: `private-plex-${cfg.id}`,
    version: '1.0.0',
    name: `Private Plex (${cfg.server.name || 'Server'})`,
    description: 'Private pre-authenticated Plex addon',
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    catalogs,
    idPrefixes: [`cfg_${cfg.id}__`, 'tt']
  });
});

app.get('/manifest.json', (req,res)=>res.status(400).json({ error:'Use /configure to generate a private manifest URL.' }));

app.get('/catalog/:type/:catalogId.json', async (req, res) => {
  const decoded = decodeCfg(req.params.catalogId);
  if (!decoded) return res.status(404).json({ error: 'Missing config in catalog id' });
  const cfg = readConfigs()[decoded.configId];
  if (!cfg) return res.status(404).json({ error: 'Config not found' });
  const libKey = decoded.innerId.replace('lib_', '');
  const lib = cfg.libraries.find(l => String(l.key) === String(libKey));
  if (!lib) return res.status(404).json({ error: 'Library not found' });
  try {
    const data = await plexGet(cfg.server.uri, cfg.token, `/library/sections/${lib.key}/all`, { sort: 'titleSort', limit: '100' });
    const items = data?.MediaContainer?.Metadata || [];
    const metas = items.map(item => stremioMetaFromPlex(item, cfg.id, lib.type));
    res.json({ metas });
  } catch (e) {
    res.status(500).json({ error: 'Catalog failed', detail: e.message, status: e.response?.status, body: e.response?.data });
  }
});

app.get('/meta/:type/:metaId.json', async (req, res) => {
  const decoded = decodeCfg(req.params.metaId);
  if (!decoded) return res.status(404).json({ error: 'Missing config in meta id' });
  const cfg = readConfigs()[decoded.configId];
  if (!cfg) return res.status(404).json({ error: 'Config not found' });
  try {
    const item = await getPlexItem(cfg, decoded.innerId, req.params.type);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const meta = stremioMetaFromPlex(item, cfg.id, item.type === 'show' ? 'show' : 'movie');
    if (req.params.type === 'series') {
      const children = await plexGet(cfg.server.uri, cfg.token, `/library/metadata/${item.ratingKey}/allLeaves`);
      const eps = children?.MediaContainer?.Metadata || [];
      meta.videos = eps.map(ep => ({
        id: encodeId(cfg.id, `plexitem_${ep.ratingKey}`),
        title: ep.title || `S${ep.parentIndex}E${ep.index}`,
        season: ep.parentIndex,
        episode: ep.index,
        released: ep.originallyAvailableAt
      }));
    }
    res.json({ meta });
  } catch (e) {
    res.status(500).json({ error: 'Meta failed', detail: e.message, status: e.response?.status, body: e.response?.data });
  }
});

app.get('/stream/:type/:streamId.json', async (req, res) => {
  const decoded = decodeCfg(req.params.streamId);
  if (!decoded) return res.json({ streams: [] });
  const cfg = readConfigs()[decoded.configId];
  if (!cfg) return res.json({ streams: [] });
  try {
    const item = await getPlexItem(cfg, decoded.innerId, req.params.type);
    if (!item) return res.json({ streams: [] });
    const url = streamUrl(cfg, item);
    if (!url) return res.json({ streams: [] });
    res.json({ streams: [{ title: `Plex - ${item.title || 'Play'}`, name: 'Plex', url }] });
  } catch (e) {
    res.json({ streams: [] });
  }
});

app.get('/image/:configId', async (req, res) => {
  const cfg = readConfigs()[req.params.configId];
  if (!cfg) return res.status(404).end();
  try {
    const imgPath = req.query.path;
    const url = new URL(imgPath, cfg.server.uri.endsWith('/') ? cfg.server.uri : cfg.server.uri + '/');
    url.searchParams.set('X-Plex-Token', cfg.token);
    const r = await axios.get(url.toString(), { responseType: 'stream', timeout: 20000 });
    res.setHeader('content-type', r.headers['content-type'] || 'image/jpeg');
    r.data.pipe(res);
  } catch { res.status(404).end(); }
});

app.get('/health', (req,res)=>res.json({ok:true}));
app.listen(PORT, () => console.log(`Private Plex addon running on ${PORT}`));
