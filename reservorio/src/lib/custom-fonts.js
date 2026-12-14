// Custom fonts manager: 100% offline playback via IndexedDB + FontFace API,
// with optional online download from Google Fonts or offline local file import.

export const GOOGLE_FONT_CATALOG = Object.freeze([
  'Literata',
  'Lora',
  'Merriweather',
  'EB Garamond',
  'Crimson Pro',
  'Spectral',
  'Newsreader',
  'Bitter',
  'Alegreya',
  'Source Serif 4',
  'Libre Baskerville',
  'PT Serif',
  'Vollkorn',
  'IBM Plex Serif',
  'Cormorant Garamond',
  'Gentium Plus',
  'Cardo',
  'Playfair Display',
  'Fraunces',
  'Inter',
  'Lexend',
  'Nunito',
  'Open Sans',
  'Work Sans',
  'Plus Jakarta Sans',
  'IBM Plex Sans',
  'Rubik',
  'Montserrat',
  'Raleway',
  'Lato',
  'PT Sans',
  'Oswald',
]);

const loadedFaces = new Map(); // id -> FontFace[]
const customFontMeta = new Map(); // id -> { id, name, cssFamily, source }
let googleDirectory = null; // string[] of canonical Google Fonts family names

export async function loadGoogleFontDirectory() {
  if (Array.isArray(googleDirectory) && googleDirectory.length) return googleDirectory;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return [];
  try {
    const res = await fetch('https://api.fontsource.org/v1/fonts', { mode: 'cors' });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    const seen = new Set();
    const names = [];
    for (const item of data) {
      if (item?.type === 'google' && item.family && !seen.has(item.family)) {
        seen.add(item.family);
        names.push(item.family);
      }
    }
    googleDirectory = names;
    return googleDirectory;
  } catch {
    return [];
  }
}

export function resolveCanonicalFontName(rawName) {
  const clean = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  if (Array.isArray(googleDirectory)) {
    const low = clean.toLowerCase();
    const exact = googleDirectory.find((n) => n.toLowerCase() === low);
    if (exact) return exact;
  }
  return clean.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'font';
}

export function getCustomFontList() {
  return [...customFontMeta.values()];
}

export function hasCustomFont(id) {
  return customFontMeta.has(id);
}

export async function registerCustomFont(rec, onRegisterFamily) {
  if (!rec?.id || !rec?.cssFamily || !Array.isArray(rec.faces)) return;
  unregisterCustomFont(rec.id);
  const added = [];
  for (const face of rec.faces) {
    if (!face?.data) continue;
    try {
      const ff = new FontFace(rec.cssFamily, face.data, {
        weight: face.weight || '100 900',
        style: face.style || 'normal',
      });
      await ff.load();
      document.fonts.add(ff);
      added.push(ff);
    } catch { /* skip broken face */ }
  }
  loadedFaces.set(rec.id, added);
  customFontMeta.set(rec.id, { id: rec.id, name: rec.name, cssFamily: rec.cssFamily, source: rec.source });
  onRegisterFamily?.(rec.id, `"${rec.cssFamily}", serif`);
}

export function unregisterCustomFont(id, onUnregisterFamily) {
  const faces = loadedFaces.get(id);
  if (faces) {
    for (const ff of faces) {
      try { document.fonts.delete(ff); } catch {}
    }
    loadedFaces.delete(id);
  }
  customFontMeta.delete(id);
  onUnregisterFamily?.(id);
}

export async function loadAllCustomFonts(store, onRegisterFamily) {
  if (!store?.listFonts) return [];
  const list = await store.listFonts();
  for (const rec of list) {
    await registerCustomFont(rec, onRegisterFamily);
  }
  return getCustomFontList();
}

function parseFontFacesFromCss(css) {
  const blocks = [];
  const re = /\/\*\s*([a-z0-9-]+)\s*\*\/\s*@font-face\s*\{([^}]+)\}|@font-face\s*\{([^}]+)\}/gi;
  let m;
  while ((m = re.exec(css))) {
    const subset = (m[1] || '').toLowerCase();
    const body = m[2] || m[3] || '';
    const urlMatch = body.match(/url\((['"]?)(https:\/\/[^)'"]+)\1\)/i);
    if (!urlMatch) continue;
    const styleMatch = body.match(/font-style:\s*([^;]+)/i);
    const weightMatch = body.match(/font-weight:\s*([^;]+)/i);
    blocks.push({
      subset,
      url: urlMatch[2],
      style: (styleMatch?.[1] || 'normal').trim(),
      weight: (weightMatch?.[1] || '100 900').trim(),
    });
  }
  // Prefer latin & latin-ext subsets so Spanish accents & punctuation render cleanly without downloading Cyrillic/Greek/Vietnamese.
  const latinBlocks = blocks.filter((b) => !b.subset || b.subset === 'latin' || b.subset === 'latin-ext');
  const chosen = latinBlocks.length ? latinBlocks : blocks;
  const dedup = new Map();
  for (const b of chosen) {
    const key = `${b.style}|${b.weight}|${b.subset}`;
    if (!dedup.has(key)) dedup.set(key, b);
  }
  return [...dedup.values()];
}

export async function downloadGoogleFont(rawName) {
  const name = resolveCanonicalFontName(rawName);
  if (!name) throw new Error('empty');
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('offline');
  }
  const encoded = encodeURIComponent(name).replace(/%20/g, '+');
  const urls = [
    `https://fonts.googleapis.com/css2?family=${encoded}:ital,wght@0,100..900;1,100..900&display=swap`,
    `https://fonts.googleapis.com/css2?family=${encoded}:ital,wght@0,400;0,700;1,400;1,700&display=swap`,
    `https://fonts.googleapis.com/css2?family=${encoded}:wght@400;700&display=swap`,
    `https://fonts.googleapis.com/css2?family=${encoded}&display=swap`,
  ];

  let css = '';
  for (const url of urls) {
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (res.ok) {
        css = await res.text();
        if (css.includes('@font-face')) break;
      }
    } catch {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('offline');
      }
    }
  }
  if (!css || !css.includes('@font-face')) {
    throw new Error('not-found');
  }

  const parsed = parseFontFacesFromCss(css);
  if (!parsed.length) throw new Error('not-found');

  const faces = [];
  for (const b of parsed) {
    const res = await fetch(b.url, { mode: 'cors' });
    if (!res.ok) continue;
    const data = await res.arrayBuffer();
    faces.push({ weight: b.weight, style: b.style, data });
  }
  if (!faces.length) throw new Error('download-failed');

  const slug = slugify(name);
  return {
    id: `custom:${slug}`,
    name,
    cssFamily: `RP Custom ${name}`,
    source: 'google',
    faces,
    addedAt: Date.now(),
  };
}

export async function previewGoogleFont(rawName) {
  const name = resolveCanonicalFontName(rawName);
  if (!name) throw new Error('empty');
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('offline');
  }
  const encoded = encodeURIComponent(name).replace(/%20/g, '+');
  const url = `https://fonts.googleapis.com/css2?family=${encoded}&display=swap`;
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error('not-found');
  const css = await res.text();
  if (!css.includes('@font-face')) throw new Error('not-found');

  const id = 'rp-font-preview-link';
  let styleEl = document.getElementById(id);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = id;
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = css;
  try {
    await document.fonts.load(`16px "${name}"`);
  } catch { /* ignore */ }
  return name;
}

