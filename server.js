// server.js
import express from 'express';
import fetch from 'node-fetch';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import { Parser } from 'json2csv';

// config
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// ---------- PUT YOUR KEYS HERE ----------
const SERPAPI_KEY = 'YOUR_SERPAPI_KEY_HERE'; // <-- SerpAPI key
const RAPIDAPI_KEY = 'YOUR_RAPIDAPI_KEY_HERE'; // optional RapidAPI key
const RAPIDAPI_HOST = 'your-rapidapi-host.example'; // optional RapidAPI host
// -----------------------------------------

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// data storage file
const DATA_FILE = path.join(__dirname, 'data.json');
async function readDataFile() {
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return { servedProfiles: {}, contactedProfiles: {}, cache: {} };
  }
}
async function writeDataFile(obj) {
  await fs.writeFile(DATA_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

// in-memory caches (and persisted to data.json)
let servedProfiles = {};
let contactedProfiles = {};
let profileCache = {};

async function loadState() {
  const data = await readDataFile();
  servedProfiles = {};
  contactedProfiles = {};
  profileCache = {};
  for (const k of Object.keys(data.servedProfiles || {})) servedProfiles[k] = new Set(data.servedProfiles[k]);
  for (const k of Object.keys(data.contactedProfiles || {})) contactedProfiles[k] = new Set(data.contactedProfiles[k]);
  for (const k of Object.keys(data.cache || {})) profileCache[k] = data.cache[k];
}
async function persistState() {
  const obj = { servedProfiles: {}, contactedProfiles: {}, cache: {} };
  for (const k of Object.keys(servedProfiles)) obj.servedProfiles[k] = Array.from(servedProfiles[k]);
  for (const k of Object.keys(contactedProfiles)) obj.contactedProfiles[k] = Array.from(contactedProfiles[k]);
  for (const k of Object.keys(profileCache)) obj.cache[k] = profileCache[k];
  await writeDataFile(obj);
}

// helper key
function keyFor(niche, country) {
  return `${(niche || '').toLowerCase().trim()}__${(country || '').toLowerCase().trim()}`;
}

// country-match checker (snippet/title/username or optional RapidAPI verification)
async function isCountryMatch(profileLink, snippet, title, country) {
  const text = ((snippet || '') + (title || '')).toLowerCase();
  const username = (profileLink || '').toLowerCase();
  const c = country.toLowerCase();

  if (text.includes(c) || username.includes(c) || text.includes('🇮🇳') || username.includes(' in')) return true;

  // Optional: RapidAPI lookup for more reliable location (only if keys provided)
  if (RAPIDAPI_KEY && RAPIDAPI_HOST) {
    try {
      const uname = username.split('/').filter(Boolean).pop();
      if (!uname) return false;
      const r = await fetch(`https://${RAPIDAPI_HOST}/profile?username=${encodeURIComponent(uname)}`, {
        headers: {
          'X-RapidAPI-Key': RAPIDAPI_KEY,
          'X-RapidAPI-Host': RAPIDAPI_HOST
        }
      });
      if (!r.ok) return false;
      const data = await r.json();
      // adapt based on the rapidapi response structure: check location or bio
      const bio = (data.biography || data.bio || '').toLowerCase();
      const location = (data.location || '').toLowerCase();
      if (bio.includes(c) || location.includes(c)) return true;
    } catch (err) {
      console.error('RapidAPI lookup error', err);
    }
  }

  return false;
}

// fetch from SerpAPI (multiple pages) and apply follower + country filters
async function fetchProfilesFromSerpAPI(niche, country, minFollowers = 0, maxFollowers = Infinity, pages = 6) {
  const profilesSet = new Set();
  // query includes quoted country + emoji/token hints to improve targeting
  const query = `${niche} ${country} site:instagram.com ("${country}" OR "🇮🇳" OR "IN" OR "location ${country}")`;

  for (let page = 0; page < pages; page++) {
    const start = page * 10;
    const url = `https://serpapi.com/search.json?q=${encodeURIComponent(query)}&engine=google&api_key=${SERPAPI_KEY}&start=${start}`;
    try {
      const r = await fetch(url);
      if (!r.ok) {
        console.error('SerpAPI status', r.status);
        continue;
      }
      const data = await r.json();
      if (!data.organic_results) continue;

      for (const item of data.organic_results) {
        if (!item.link || !item.link.includes('instagram.com')) continue;

        let normalized = item.link.replace('www.', '');
        if (normalized.endsWith('/')) normalized = normalized.slice(0, -1);

        // followers extraction (if present)
        let followers = 0;
        if (item.snippet) {
          const m = item.snippet.match(/([\d,.]+)\s+followers/i);
          if (m) followers = parseInt(m[1].replace(/,/g, ''), 10);
        }
        if (followers < minFollowers || followers > maxFollowers) continue;

        // country match (snippet/title/username or RapidAPI)
        const match = await isCountryMatch(normalized, item.snippet, item.title, country);
        if (!match) continue;

        profilesSet.add(normalized);
      }
    } catch (err) {
      console.error('SerpAPI fetch error', err);
    }
  }

  return Array.from(profilesSet);
}

// load persisted state on startup
await loadState();

// ---------- API ENDPOINTS ----------

// /search -> returns up to next 20 unique profiles for niche+country
app.get('/search', async (req, res) => {
  const { niche, country, minFollowers, maxFollowers } = req.query;
  if (!niche || !country) return res.status(400).json({ error: 'niche and country required' });

  const min = parseInt(minFollowers || '0', 10);
  const max = parseInt(maxFollowers || '100000000', 10);
  const key = keyFor(niche, country);

  if (!profileCache[key]) profileCache[key] = [];
  if (!servedProfiles[key]) servedProfiles[key] = new Set();
  if (!contactedProfiles[key]) contactedProfiles[key] = new Set();

  // fetch more if cache low
  if (profileCache[key].length < 60) {
    const fetched = await fetchProfilesFromSerpAPI(niche, country, min, max, 6);
    const toAdd = fetched.filter(p => !profileCache[key].includes(p));
    profileCache[key] = profileCache[key].concat(toAdd);
    await persistState();
  }

  // pick next 20 not served
  const candidates = profileCache[key].filter(p => !servedProfiles[key].has(p));
  const result = candidates.slice(0, 20);

  // mark served
  for (const p of result) servedProfiles[key].add(p);
  await persistState();

  res.json({ results: result });
});

// mark contacted (POST)
app.post('/mark-contacted', async (req, res) => {
  const { niche, country, profiles } = req.body;
  if (!niche || !country || !Array.isArray(profiles)) return res.status(400).json({ error: 'niche, country and profiles array required' });

  const key = keyFor(niche, country);
  if (!contactedProfiles[key]) contactedProfiles[key] = new Set();
  for (const p of profiles) contactedProfiles[key].add(p);
  await persistState();
  res.json({ ok: true, added: profiles.length });
});

// history (GET)
app.get('/history', async (req, res) => {
  const { niche, country } = req.query;
  if (!niche || !country) return res.status(400).json({ error: 'niche and country required' });
  const key = keyFor(niche, country);
  const arr = contactedProfiles[key] ? Array.from(contactedProfiles[key]) : [];
  res.json({ contacted: arr });
});

// download CSV (GET)
app.get('/download-csv', async (req, res) => {
  const { niche, country } = req.query;
  if (!niche || !country) return res.status(400).json({ error: 'niche and country required' });
  const key = keyFor(niche, country);
  if (!profileCache[key] || profileCache[key].length === 0) {
    profileCache[key] = await fetchProfilesFromSerpAPI(niche, country, 0, Infinity, 6);
    await persistState();
  }
  const parser = new Parser({ fields: ['profile'] });
  const csv = parser.parse(profileCache[key].map(p => ({ profile: p })));
  res.header('Content-Type', 'text/csv');
  res.attachment('instagram_profiles.csv');
  res.send(csv);
});

// start
app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
