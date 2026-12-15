// Reading view chrome: top bar (hides while reading, back on intent), the
// progress rail, and the contents / search / bookmarks panel and settings
// popover. Every control is a button with a name; every key has a mouse twin.

import { icon } from '../lib/icons.js';
import { t, tn } from '../lib/i18n.js';
import { THEMES, applyTheme } from '../lib/theme.js';
import { downloadGoogleFont, getCustomFontList, hasCustomFont, loadGoogleFontDirectory, previewGoogleFont, registerCustomFont, unregisterCustomFont } from '../lib/custom-fonts.js';
import { registerFontFamily, unregisterFontFamily } from '../core/render.js';
import { STYLE_DEFAULTS, normalizeJustify, spineWeightsOf } from '../core/render.js';
import { EFFECTS, reducedMotion } from '../core/turn.js';
import { indexSection, search } from '../core/search.js';
import { byId } from '../core/anchor.js';
import { atProgress, samePlace, walkPath } from '../core/position.js';
import { refresh as refreshHighlights } from './highlights.js';
import { $, el, labelled, radioGroup } from './dom.js';
import { chapterTicks, percent, tocIndexAt } from './logic.js';

export const MEASURES = { narrow: 30, medium: 35, wide: 44 }; // em: ~62, ~72, ~90 characters per line
export const READER_DEFAULTS = { ...STYLE_DEFAULTS, marginV: 10, marginH: 20 };
const SIZES = { min: 12, max: 36, step: 1 };
const LINE_HEIGHTS = { min: 1.1, max: 2.4, step: 0.05 };
// Text weight: on-screen levels 1–20 mapped evenly onto CSS font-weight 100–900.
const WEIGHT_LEVELS = { min: 1, max: 20, default: 8 };
const weightOfLevel = (lvl) => Math.round(100 + (lvl - 1) * (800 / (WEIGHT_LEVELS.max - 1)));
const levelOfWeight = (w) => {
  const n = Number(w);
  if (!Number.isFinite(n) || n <= 0) return WEIGHT_LEVELS.default;
  return Math.min(WEIGHT_LEVELS.max, Math.max(WEIGHT_LEVELS.min, Math.round(1 + ((n - 100) * (WEIGHT_LEVELS.max - 1)) / 800)));
};
const MARGIN_V = { min: 10, max: 30, step: 1 };
const MARGIN_H = { min: 10, max: 60, step: 1 };
const BRIGHTNESS = { min: 15, max: 100, step: 5, maxDim: 0.82 };
const WORD_SPACINGS = [0, 0.12, 0.25];

let rp;
let store;
let onConfigChange = null;
let marks = [];
let segs = {};
let lastFocus = null;
let prevTheme = null;

// ---------------------------------------------------------------------------------- chrome
export function hideChrome() { $('reading')?.classList.remove('mobile-ui-visible'); }
export const settle = () => { hideChrome(); };

let lastTop = 0;
let lastInput = -Infinity; // the reader's own scrolling (wheel, keys, touch), not a jump
function onViewScroll() {
  const viewEl = $('view');
  if (!viewEl) return;
  const top = viewEl.scrollTop;
  const delta = Math.abs(top - lastTop);
  lastTop = top;
  if (!$('reading')?.classList.contains('mobile-ui-visible')) return;
  if ($('rail')?.classList.contains('dragging')) return;
  if ($('brightness-rail')?.classList.contains('dragging')) return;
  if (!$('panel')?.hidden && $('panel')?.dataset.pane === 'settings') return;
  if (delta > 3 && performance.now() - lastInput < 1000) hideChrome();
}

// ------------------------------------------------------------------------------- panels
const PANES = { toc: 'toc-pane', search: 'search-pane', marks: 'marks-pane', hl: 'hl-pane', settings: 'settings' };
const BUTTONS = { toc: 'btn-toc', search: 'btn-search', marks: 'btn-marks', hl: 'btn-hl', settings: 'btn-settings' };
let panelCloseTimer = 0;
let panelTransitionHandler = null;

function resetPanelDragState({ clearNoAnim = false } = {}) {
  clearTimeout(panelCloseTimer);
  panelCloseTimer = 0;
  const panel = $('panel');
  if (!panel) return;
  if (panelTransitionHandler) {
    panel.removeEventListener('transitionend', panelTransitionHandler);
    panelTransitionHandler = null;
  }
  panel.classList.remove('dragging', 'snapping', 'closing', 'panel-out');
  if (clearNoAnim) panel.classList.remove('no-anim');
  panel.style.transform = '';
  panel.style.opacity = '';
}

export function openPanel(which) {
  const panel = $('panel');
  if (!panel.hidden && !panel.classList.contains('closing') && !panel.classList.contains('panel-out') && panel.dataset.pane === which) {
    if (which === 'search') $('q').focus();
    return;
  }
  resetPanelDragState({ clearNoAnim: true });
  lastFocus = document.activeElement?.closest?.('.bar') ? document.activeElement : $(BUTTONS[which]);
  panel.hidden = false;
  panel.dataset.pane = which;
  for (const [k, id] of Object.entries(PANES)) $(id).hidden = k !== which;
  for (const [k, id] of Object.entries(BUTTONS)) $(id).setAttribute('aria-expanded', String(k === which));
  $('panel-title').textContent = { toc: t('contents'), search: t('search'), marks: t('bookmarks'), hl: t('highlights'), settings: t('settings_title') }[which];
  if (which === 'search') {
    const q = $('q');
    if (q) {
      q.focus({ preventScroll: true });
      if (q.value) q.select();
    }
  }
  if (which === 'toc') {
    refreshTocPages();
    const cur = $('toc').querySelector('[aria-current="true"]') ?? $('toc').querySelector('button');
    const pane = $('toc-pane');
    if (cur && pane) pane.scrollTop = Math.max(0, cur.offsetTop - pane.clientHeight / 2);
    cur?.focus({ preventScroll: true });
  }
  if (which === 'marks') ($('bookmarks').querySelector('.jump') ?? $('mark-add')).focus({ preventScroll: true });
  if (which === 'hl') {
    refreshHighlights();
    ($('hl-list').querySelector('.jump') ?? $('panel-close')).focus({ preventScroll: true });
  }
  if (which === 'settings') {
    const s = $('settings');
    if (s) s.scrollTop = 0;
    panel.scrollTop = 0;
    $('panel-close')?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (s) s.scrollTop = 0;
      panel.scrollTop = 0;
    });
  }
}

let panelOutToken = 0;
export function closePanel(restore = true, { immediate = false } = {}) {
  const panel = $('panel');
  if (!panel || panel.hidden || panel.classList.contains('panel-out')) return false;
  const alreadyOffscreen = immediate || panel.classList.contains('closing');
  resetPanelDragState({ clearNoAnim: true });
  for (const id of Object.values(BUTTONS)) $(id).setAttribute('aria-expanded', 'false');
  if (restore) (lastFocus?.isConnected ? lastFocus : $('view')).focus({ preventScroll: true });
  const token = ++panelOutToken;
  const finish = () => {
    if (token !== panelOutToken) return;
    panel.hidden = true;
    panel.classList.remove('panel-out');
    const s = $('settings');
    if (s) s.scrollTop = 0;
  };
  if (alreadyOffscreen || reducedMotionPref()) { finish(); return true; }
  // Slide out smoothly at the same speed as #bar (180ms), then hide.
  panel.classList.add('no-anim');
  void panel.offsetWidth;
  panel.classList.add('panel-out');
  panel.addEventListener('transitionend', (e) => { if (e.target === panel && e.propertyName === 'transform') finish(); }, { once: true });
  setTimeout(finish, 220);
  return true;
}
const reducedMotionPref = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

function initPanelSwipeClose() {
  const panel = $('panel');
  if (!panel) return;
  let state = null; // { active, pointerId, touchId, startX, startY, lastX, lastAt, prevX, prevAt, panelW, baseDx, dx }
  let suppressClickUntil = 0;

  const canStart = (target) => {
    if (panel.hidden || panel.classList.contains('closing')) return false;
    if (target?.closest?.('input, textarea, select, .stepper .icon-btn, .marks .icon-btn')) return false;
    return true;
  };

  const currentTranslateX = () => {
    const tr = getComputedStyle(panel).transform;
    if (!tr || tr === 'none') return 0;
    try { return Math.max(0, new DOMMatrix(tr).m41 || 0); } catch { return 0; }
  };

  const startTrack = (x, y, ids, target) => {
    if (!canStart(target)) return false;
    const now = performance.now();
    state = {
      active: false,
      pointerId: ids.pointerId ?? null,
      touchId: ids.touchId ?? null,
      startX: x,
      startY: y,
      lastX: x,
      lastAt: now,
      prevX: x,
      prevAt: now,
      panelW: panel.offsetWidth || 380,
      baseDx: 0,
      dx: 0,
    };
    return true;
  };

  const updateTrack = (x, y, prevent) => {
    if (!state) return;
    const dx = x - state.startX;
    const dy = y - state.startY;
    if (!state.active) {
      if (Math.hypot(dx, dy) < 8) return;
      if (dx <= 0 || Math.abs(dy) >= Math.abs(dx) * 0.9) {
        state = null;
        return;
      }
      state.active = true;
      state.baseDx = currentTranslateX();
      resetPanelDragState();
      panel.classList.add('no-anim', 'dragging');
      state.panelW = panel.offsetWidth || 380;
    }
    prevent?.();
    const now = performance.now();
    if (now - state.lastAt > 12) {
      state.prevX = state.lastX;
      state.prevAt = state.lastAt;
      state.lastX = x;
      state.lastAt = now;
    }
    const clampedDx = Math.max(0, state.baseDx + dx);
    state.dx = clampedDx;
    panel.style.transform = `translate3d(${clampedDx.toFixed(1)}px, 0, 0)`;
  };

  const waitTransformEnd = (cb, ms = 220) => {
    if (panelTransitionHandler) panel.removeEventListener('transitionend', panelTransitionHandler);
    panelTransitionHandler = (e) => {
      if (e.target === panel && e.propertyName === 'transform') cb();
    };
    panel.addEventListener('transitionend', panelTransitionHandler);
    panelCloseTimer = setTimeout(cb, ms);
  };

  const finishTrack = () => {
    if (!state) return;
    const cur = state;
    state = null;
    if (!cur.active) return;
    suppressClickUntil = performance.now() + 250;
    const dt = Math.max(1, performance.now() - cur.prevAt);
    const vx = (cur.lastX - cur.prevX) / dt; // px/ms
    const ratio = cur.dx / cur.panelW;
    const shouldClose = cur.dx > 0 && (ratio >= 0.3 || (vx > 0.35 && cur.dx > 20));
    panel.classList.remove('dragging');
    panel.classList.add('no-anim');
    if (shouldClose) {
      panel.classList.add('closing');
      void panel.offsetWidth;
      panel.style.transform = `translate3d(${cur.panelW}px, 0, 0)`;
      waitTransformEnd(() => {
        if (panel.classList.contains('closing')) closePanel(true, { immediate: true });
      });
      return;
    }
    panel.classList.add('snapping');
    void panel.offsetWidth;
    panel.style.transform = 'translate3d(0, 0, 0)';
    waitTransformEnd(() => {
      if (panel.classList.contains('snapping')) resetPanelDragState();
    });
  };

  const findTouch = (list, tid) => {
    for (let i = 0; list && i < list.length; i++) {
      if (list[i].identifier === tid) return list[i];
    }
    return null;
  };

  panel.addEventListener('click', (e) => {
    if (performance.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  const onWinTouchMove = (e) => {
    if (!state || state.touchId === null) return;
    const t0 = findTouch(e.changedTouches, state.touchId) || findTouch(e.touches, state.touchId);
    if (!t0) return;
    updateTrack(t0.clientX, t0.clientY, () => { if (e.cancelable) e.preventDefault(); });
    if (!state) detachWinTouchMove();
  };

  let winTouchMoveAttached = false;
  const attachWinTouchMove = () => {
    if (winTouchMoveAttached) return;
    winTouchMoveAttached = true;
    window.addEventListener('touchmove', onWinTouchMove, { passive: false });
  };
  const detachWinTouchMove = () => {
    if (!winTouchMoveAttached) return;
    winTouchMoveAttached = false;
    window.removeEventListener('touchmove', onWinTouchMove);
  };

  panel.addEventListener('touchstart', (e) => {
    if (state || e.touches.length > 1) return;
    const t0 = e.changedTouches?.[0] || e.touches?.[0];
    if (t0 && startTrack(t0.clientX, t0.clientY, { touchId: t0.identifier }, e.target)) {
      attachWinTouchMove();
    }
  }, { passive: true });

  const onTouchDone = (e) => {
    if (!state || state.touchId === null) return;
    if (!findTouch(e.changedTouches, state.touchId)) return;
    detachWinTouchMove();
    finishTrack();
  };
  window.addEventListener('touchend', onTouchDone, { passive: true });
  window.addEventListener('touchcancel', onTouchDone, { passive: true });

  panel.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || e.button !== 0 || state) return;
    startTrack(e.clientX, e.clientY, { pointerId: e.pointerId }, e.target);
  });

  window.addEventListener('pointermove', (e) => {
    if (!state || state.pointerId !== e.pointerId) return;
    updateTrack(e.clientX, e.clientY, () => e.preventDefault());
  });

  const onPointerDone = (e) => {
    if (!state || state.pointerId !== e.pointerId) return;
    finishTrack();
  };
  window.addEventListener('pointerup', onPointerDone);
  window.addEventListener('pointercancel', onPointerDone);

  window.addEventListener('blur', () => {
    detachWinTouchMove();
    if (state?.active) resetPanelDragState();
    state = null;
  });
}

function togglePanel(which) {
  if (!$('panel').hidden && $('panel').dataset.pane === which) closePanel();
  else openPanel(which);
}

// ------------------------------------------------------------------------------------ ToC
function tocEntryPage(e, ctx) {
  if (e.spine < 0) return null;
  if (ctx.onePerSpine) return e.spine + 1;
  if (ctx.mode === 'scroll') {
    const host = ctx.hosts?.[e.spine];
    if (!host) return null;
    let relTop = Math.max(0, host.offsetTop - ctx.baseTop);
    const frag = e.href?.includes('#') ? decodeURIComponent(e.href.split('#')[1]) : '';
    if (frag && host.rp?.live && host.shadowRoot?.firstElementChild) {
      const target = byId(host.shadowRoot.firstElementChild, frag);
      if (target) relTop += Math.max(0, target.getBoundingClientRect().top - host.getBoundingClientRect().top);
    }
    return Math.min(ctx.totalBookPages, Math.max(1, Math.floor(relTop / ctx.pageH) + 1));
  }
  let page = ctx.spineStartPage[e.spine] ?? 1;
  const frag = e.href?.includes('#') ? decodeURIComponent(e.href.split('#')[1]) : '';
  if (frag && e.spine === ctx.impl?.spine && ctx.impl?.root) {
    const target = byId(ctx.impl.root, frag);
    if (target) {
      const col = Math.max(0, Math.min((ctx.impl.pages || 1) - 1, ctx.impl.colOf(target.getBoundingClientRect().left + 1)));
      page += col;
    }
  }
  return page;
}

function buildTocPageContext() {
  if (!rp?.view || !rp?.book) return null;
  const impl = rp.view.impl;
  if (rp.book.tocPages || impl?.pair || rp.book.format === 'cbz' || rp.book.fixedLayout) {
    return { onePerSpine: true };
  }
  if (rp.view.mode === 'scroll') {
    const hosts = impl?.hosts ?? [];
    const pageH = Math.max(100, (impl?.el?.clientHeight || window.innerHeight) - (impl?.ctx?.inset || 0));
    const baseTop = hosts[0]?.offsetTop ?? 0;
    const totalBookPages = Math.max(1, impl?.folio?.[2] ?? Math.ceil((impl?.el?.scrollHeight || pageH) / pageH));
    return { mode: 'scroll', hosts, pageH, baseTop, totalBookPages };
  }
  if (impl?.bookLayout) {
    const { starts } = impl.bookLayout();
    return { mode: 'paged', impl, spineStartPage: starts.map((s) => s + 1) };
  }
  return null;
}

function refreshTocPages() {
  const tocEl = $('toc');
  if (!tocEl || !rp?.book?.toc?.length) return;
  const ctx = buildTocPageContext();
  if (!ctx) return;
  const buttons = tocEl.querySelectorAll('button[data-index]');
  for (const b of buttons) {
    const idx = Number(b.dataset.index);
    const entry = rp.book.toc[idx];
    const span = b.querySelector('.toc-page');
    if (!entry || !span) continue;
    const p = tocEntryPage(entry, ctx);
    span.textContent = p ? t('toc_page', p) : '';
  }
}

function renderToc() {
  const toc = rp.book.toc;
  $('toc-empty').hidden = toc.length > 0;
  $('toc').replaceChildren(...toc.map((e, i) => {
    const labelSpan = el('span', { className: 'toc-label', textContent: e.label || t('untitled') });
    const pageSpan = el('span', { className: 'toc-page' });
    const b = el('button', { type: 'button', dataset: { index: i, depth: Math.min(e.depth, 4) }, style: `--depth:${Math.min(e.depth, 4)}` }, labelSpan, pageSpan);
    if (e.spine < 0) { b.disabled = true; b.title = t('toc_missing'); }
    b.addEventListener('click', async () => {
      await rp.view.goToHref(e.href);
      if (matchMedia('(max-width: 900px)').matches) closePanel(false);
      $('view').focus();
    });
    return el('li', {}, b);
  }));
  refreshTocPages();
  // Arrow keys move through the list; Home/End jump.
  $('toc').onkeydown = (e) => {
    const all = [...$('toc').querySelectorAll('button:not(:disabled)')];
    const i = all.indexOf(document.activeElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
    if (to === undefined || i < 0) return;
    e.preventDefault();
    e.stopPropagation();
    all[Math.max(0, Math.min(all.length - 1, to))].focus();
  };
}

let tocCurrent = -1;
function markToc(pos) {
  const i = tocIndexAt(rp.book.toc, pos);
  if (i === tocCurrent) return;
  $('toc').querySelector('[aria-current]')?.removeAttribute('aria-current');
  const b = $('toc').querySelector(`[data-index="${i}"]`);
  b?.setAttribute('aria-current', 'true');
  tocCurrent = i;
  if (!rp.book.tocPages) $('chapter').textContent = rp.book.toc[i]?.label ?? '';
}

/** A comic whose ToC is only page markers: the bar names the page(s) on screen, not the nearest marker. */
function pageLine(pos) {
  if (!rp.book.tocPages) return;
  const pair = rp.view?.mode === 'paged' && rp.view.impl.pair;
  $('chapter').textContent = pair ? $('folio').textContent : t('page_of', pos.spine + 1, rp.book.spine.length);
}

// --------------------------------------------------------------------------------- search
const yieldToUi = () => new Promise((r) => setTimeout(r, 0));

/** Build the index in slices, yielding to the page so it never freezes. */
async function ensureIndex() {
  if (rp.index) return rp.index;
  if (rp.indexing) return rp.indexing;
  const book = rp.book;
  rp.indexing = (async () => {
    const t0 = performance.now();
    const n = book.spine.length;
    const sections = [];
    $('search-progress').hidden = false;
    let slice = performance.now();
    for (let i = 0; i < n; i++) {
      sections.push(indexSection(i, await rp.loader.blocks(i)));
      if (performance.now() - slice > 30) {
        const pct = Math.round(((i + 1) / n) * 100);
        $('search-fill').style.width = `${pct}%`;
        $('search-status').textContent = t('indexing', pct);
        await yieldToUi();
        if (rp.book !== book) throw new Error('book closed');
        slice = performance.now();
      }
    }
    $('search-progress').hidden = true;
    rp.timings.index = performance.now() - t0;
    rp.index = sections;
    return sections;
  })();
  try { return await rp.indexing; } finally { rp.indexing = null; }
}

function chapterOf(spine) {
  const i = tocIndexAt(rp.book.toc, { spine });
  return rp.book.toc[i]?.label ?? t('section_n', spine + 1);
}

/** Mark a hit in the text (CSS Custom Highlight API; nothing in the DOM changes). */
function highlightHit(hit) {
  if (!globalThis.CSS?.highlights) return;
  CSS.highlights.delete('rp-hit');
  if (!hit) return;
  const impl = rp.view.impl;
  const root = new Map(rp.view.sections()).get(hit.spine);
  if (!root) return;
  const range = document.createRange();
  const w = document.createTreeWalker(walkPath(root, hit.path), NodeFilter.SHOW_TEXT);
  let left = hit.offset;
  let need = hit.length;
  let started = false;
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    let from = 0;
    if (!started) {
      if (left >= n.length) { left -= n.length; continue; }
      range.setStart(n, left);
      started = true;
      from = left;
    }
    if (need <= n.length - from) {
      range.setEnd(n, from + need);
      CSS.highlights.set('rp-hit', new Highlight(range));
      return;
    }
    need -= n.length - from;
  }
}

async function jumpTo(hit, button) {
  rp.beforeSearch ??= rp.view.position;
  $('search-back').hidden = false;
  $('results').querySelector('.current')?.classList.remove('current');
  button?.classList.add('current');
  await rp.view.goTo(hit);
  highlightHit(hit);
}

export async function runSearch(query) {
  const q = String(query ?? '').trim();
  if ($('panel').hidden || $('panel').dataset.pane !== 'search') openPanel('search');
  $('q').value = q;
  if (!q) { $('results').replaceChildren(); $('search-status').textContent = ''; return { hits: [], total: 0 }; }
  $('search-status').textContent = t('indexing', 0);
  const res = search(await ensureIndex(), q);
  $('search-status').textContent = res.total === 0 ? t('no_results', q)
    : res.truncated ? t('results_truncated', res.hits.length, res.total) : tn('results_count', res.total);
  $('results').replaceChildren(...res.hits.map((h, i) => {
    const b = el('button', { type: 'button', dataset: { hit: i } },
      el('span', { class: 'where', textContent: `${chapterOf(h.spine)}` }),
      h.snippet.before, el('mark', { textContent: h.snippet.match }), h.snippet.after);
    b.addEventListener('click', () => jumpTo(h, b));
    return el('li', {}, b);
  }));
  $('results').onkeydown = (e) => {
    const all = [...$('results').querySelectorAll('button')];
    const i = all.indexOf(document.activeElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1 }[e.key];
    if (to === undefined || i < 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (to < 0) $('q').focus();
    else all[Math.min(all.length - 1, to)].focus();
  };
  return res;
}

async function backToReadingPlace() {
  if (rp.beforeSearch) await rp.view.goTo(rp.beforeSearch);
  rp.beforeSearch = null;
  $('search-back').hidden = true;
  highlightHit(null);
}

// ------------------------------------------------------------------------------ bookmarks
// Read the current position WITHOUT forcing a heavy DOM capture/sync during UI paint.
const livePos = () => rp?.view?.impl?.position ?? rp?.position ?? null;
const hereMark = (pos = livePos()) => {
  if (!pos) return undefined;
  const impl = rp?.view?.impl;
  if (rp?.view?.mode === 'paged' && impl) {
    const curSpine = impl.spine;
    const curPage = impl.page ?? 0;
    const span = impl.span ?? 1;
    return marks.find((m) => {
      if (!m?.pos) return false;
      if (samePlace(m.pos, pos)) return true;
      if (impl.pair) return m.pos.spine === curSpine || m.pos.spine === curSpine + 1;
      if (m.pos.spine !== curSpine) return false;
      if (typeof impl.pageOf === 'function') {
        const p = impl.pageOf(m.pos);
        return p >= curPage && p < curPage + span;
      }
      return false;
    });
  }
  if (rp?.view?.mode === 'scroll' && impl?.hosts) {
    const exact = marks.find((m) => samePlace(m.pos, pos));
    if (exact) return exact;
    const viewEl = $('view');
    if (viewEl) {
      const scrollTop = viewEl.scrollTop;
      return marks.find((m) => {
        const sp = m?.pos?.spine;
        if (!Number.isInteger(sp) || sp < 0 || sp >= impl.hosts.length) return false;
        const host = impl.hosts[sp];
        if (!host) return false;
        const frac = Math.max(0, Math.min(1, Number(m.pos?.frac ?? 0)));
        const y = host.offsetTop + frac * (host.offsetHeight || parseFloat(host.style.height) || 0) - scrollTop;
        return y >= -20 && y <= 68;
      });
    }
  }
  return marks.find((m) => samePlace(m.pos, pos));
};

async function renderMarks() {
  marks = (await store.listBookmarks(rp.bookId)).sort((a, b) => a.progress - b.progress);
  $('marks-empty').hidden = marks.length > 0;
  $('bookmarks').replaceChildren(...marks.map((m) => {
    const jump = el('button', { type: 'button', class: 'jump' }, m.chapter ?? m.label, el('small', { textContent: t('percent', percent(m.progress)) }));
    jump.addEventListener('click', async () => { await rp.view.goTo(m.pos); markBookmarkState(); });
    const del = labelled(el('button', { type: 'button', class: 'icon-btn' }, icon('trash', 15)), t('delete_bookmark'));
    del.addEventListener('click', async () => {
      const next = del.closest('li').nextElementSibling ?? del.closest('li').previousElementSibling;
      const i = [...$('bookmarks').children].indexOf(next);
      await store.deleteBookmark(m.id);
      await renderMarks();
      ($('bookmarks').children[Math.max(0, i - (next && i > 0 ? 1 : 0))]?.querySelector('.jump') ?? $('mark-add')).focus();
    });
    return el('li', {}, jump, del);
  }));
  markBookmarkState();
  return marks;
}

function renderScrollBookmarks() {
  const viewEl = $('view');
  if (!viewEl) return;
  let layer = $('scroll-bookmarks-layer');
  const active = Boolean(rp?.view && rp.view.mode === 'scroll' && marks.length && rp.view.impl?.hosts);
  if (!active) {
    if (layer) layer.remove();
    return;
  }
  if (!layer || layer.parentElement !== viewEl) {
    layer?.remove();
    layer = document.createElement('div');
    layer.id = 'scroll-bookmarks-layer';
    layer.className = 'scroll-bookmarks-layer';
    viewEl.appendChild(layer);
  }
  const hosts = rp.view.impl.hosts;
  const existingById = new Map();
  for (const child of layer.children) {
    if (child.dataset?.markId) existingById.set(child.dataset.markId, child);
  }
  const activeIds = new Set();
  for (const m of marks) {
    const sp = m?.pos?.spine;
    if (!Number.isInteger(sp) || sp < 0 || sp >= hosts.length) continue;
    const host = hosts[sp];
    if (!host) continue;
    const idStr = String(m.id);
    activeIds.add(idStr);
    const frac = Math.max(0, Math.min(1, Number(m.pos?.frac ?? 0)));
    const y = Math.max(0, Math.round(host.offsetTop + frac * (host.offsetHeight || parseFloat(host.style.height) || 0)));
    let pin = existingById.get(idStr);
    if (!pin) {
      pin = labelled(el('button', { type: 'button', class: 'scroll-bookmark-pin' }, icon('bookmarkOn', 20)), t('delete_bookmark'));
      pin.dataset.markId = idStr;
      pin.addEventListener('click', async (e) => {
        e.stopPropagation();
        await store.deleteBookmark(m.id);
        await renderMarks();
      });
      layer.appendChild(pin);
    }
    const nextTop = `${y}px`;
    if (pin.style.top !== nextTop) pin.style.top = nextTop;
  }
  for (const [idStr, child] of existingById) {
    if (!activeIds.has(idStr)) child.remove();
  }
}

function markBookmarkState() {
  const here = !!hereMark();
  const qb = $('quick-bookmark');
  if (qb) {
    qb.setAttribute('aria-pressed', String(here));
    if (here && rp?.view?.mode !== 'scroll') qb.replaceChildren(icon('bookmarkOn', 20));
    else qb.replaceChildren();
    labelled(qb, `${here ? t('remove_bookmark') : t('add_bookmark')} (B)`);
  }
  $('mark-add').disabled = here;
  $('mark-reason').hidden = !here;
  $('mark-reason').textContent = here ? t('already_bookmarked') : '';
  renderScrollBookmarks();
}

export async function addBookmark() {
  const pos = rp.view.position;
  const progress = rp.view.progress;
  const chapter = chapterOf(pos.spine);
  const id = await store.addBookmark(rp.bookId, pos, { progress, chapter, label: chapter });
  await renderMarks();
  return id;
}

export async function toggleBookmark() {
  const m = hereMark();
  if (m) { await store.deleteBookmark(m.id); await renderMarks(); return null; }
  return addBookmark();
}

// ------------------------------------------------------------------------------- settings
export function closeSettings(restore = true) {
  if ($('panel').hidden || $('panel').dataset.pane !== 'settings') return false;
  return closePanel(restore);
}

function quickThemeTarget() {
  const current = rp?.theme;
  if (prevTheme && prevTheme !== current && THEMES.includes(prevTheme)) return prevTheme;
  return current === 'sepia' ? 'contrast' : 'sepia';
}

function updateQuickThemeBtn() {
  const btn = $('quick-theme');
  if (!btn) return;
  const target = quickThemeTarget();
  btn.dataset.targetTheme = target;
  labelled(btn, `${t('theme')}: ${t(`theme_${target}`)}`);
}

/** Effective theme -> page colours and the engine's colour forcing. */
export function applyReadingTheme(choice) {
  const previous = rp?.theme;
  rp.theme = applyTheme(choice);
  if (previous && previous !== rp.theme && THEMES.includes(previous)) {
    prevTheme = previous;
    store?.setSetting('prevTheme', prevTheme);
  }
  const forced = true;
  if (rp.view && rp.view.style.forceColors !== forced) rp.view.setStyle({ forceColors: forced });
  segs.theme?.set(rp.theme);
  segs.libTheme?.set(rp.theme);
  const toggle = $('lib-theme-toggle');
  const lbl = $('lib-theme-label');
  if (toggle) toggle.dataset.value = rp.theme;
  if (lbl) lbl.textContent = t('theme');
  updateQuickThemeBtn();
  return forced;
}

export async function setStyle(partial) {
  rp.view.setStyle(partial);
  syncSettings();
  const { forceColors, ...keep } = rp.view.style;
  await store.setSetting('style', keep);
  onConfigChange?.('style');
}

export function bumpSize(dir) {
  const next = Math.min(SIZES.max, Math.max(SIZES.min, rp.view.style.fontSize + dir * SIZES.step));
  if (next !== rp.view.style.fontSize) return setStyle({ fontSize: next });
}

function bumpWeight(dir) {
  const cur = levelOfWeight(rp.view.style.fontWeight);
  const next = Math.min(WEIGHT_LEVELS.max, Math.max(WEIGHT_LEVELS.min, cur + dir));
  if (next !== cur || !(Number(rp.view.style.fontWeight) > 0)) return setStyle({ fontWeight: weightOfLevel(next) });
}

function bumpLineHeight(dir) {
  const cur = Number(rp.view.style.lineHeight ?? 1.4);
  const next = Number(Math.min(LINE_HEIGHTS.max, Math.max(LINE_HEIGHTS.min, cur + dir * LINE_HEIGHTS.step)).toFixed(2));
  if (Math.abs(next - cur) > 1e-6) return setStyle({ lineHeight: next });
}

function bumpMarginV(dir) {
  const raw = Number(rp.view.style.marginV ?? 10);
  const cur = (raw > MARGIN_V.max || raw < MARGIN_V.min) ? 10 : raw;
  const next = Math.min(MARGIN_V.max, Math.max(MARGIN_V.min, cur + dir * MARGIN_V.step));
  if (next !== cur) return setStyle({ marginV: next });
}

function bumpMarginH(dir) {
  const raw = Number(rp.view.style.marginH ?? 20);
  const cur = raw > MARGIN_H.max ? 20 : Math.min(MARGIN_H.max, Math.max(MARGIN_H.min, raw));
  const next = Math.min(MARGIN_H.max, Math.max(MARGIN_H.min, cur + dir * MARGIN_H.step));
  if (next !== cur) return setStyle({ marginH: next });
}

function syncSettings() {
  const s = rp.view.style;
  $('size-val').textContent = String(s.fontSize);
  const down = $('size-down');
  const up = $('size-up');
  down.disabled = s.fontSize <= SIZES.min;
  up.disabled = s.fontSize >= SIZES.max;
  labelled(down, down.disabled ? t('smallest_size') : `${t('smaller_text')} (−)`);
  labelled(up, up.disabled ? t('largest_size') : `${t('larger_text')} (+)`);
  const validFonts = new Set(['condensed', 'source_sans', 'fira_condensed', 'noto_sans', 'asap_condensed', 'sofia_condensed', 'barlow_condensed', 'reddit_condensed']);
  const activeFont = (validFonts.has(s.fontFamily) || hasCustomFont(s.fontFamily)) ? s.fontFamily : 'condensed';
  segs.font?.set(activeFont);

  const wLvl = levelOfWeight(s.fontWeight);
  if ($('weight-val')) $('weight-val').textContent = String(wLvl);
  const wDown = $('weight-down');
  const wUp = $('weight-up');
  if (wDown) {
    wDown.disabled = wLvl <= WEIGHT_LEVELS.min;
    labelled(wDown, wDown.disabled ? t('lightest_text') : t('lighter_text'));
  }
  if (wUp) {
    wUp.disabled = wLvl >= WEIGHT_LEVELS.max;
    labelled(wUp, wUp.disabled ? t('boldest_text') : t('bolder_text'));
  }

  const lh = Number(Number(s.lineHeight ?? 1.4).toFixed(2));
  if ($('lh-val')) $('lh-val').textContent = lh.toFixed(2);
  const lhDown = $('lh-down');
  const lhUp = $('lh-up');
  if (lhDown) {
    lhDown.disabled = lh <= LINE_HEIGHTS.min + 1e-6;
    labelled(lhDown, lhDown.disabled ? t('smallest_lh') : t('smaller_lh'));
  }
  if (lhUp) {
    lhUp.disabled = lh >= LINE_HEIGHTS.max - 1e-6;
    labelled(lhUp, lhUp.disabled ? t('largest_lh') : t('larger_lh'));
  }

  const rawMv = Number(s.marginV ?? 10);
  const mv = (rawMv > MARGIN_V.max || rawMv < MARGIN_V.min) ? 10 : rawMv;
  if ($('margin-v-val')) $('margin-v-val').textContent = `${mv}%`;
  const mvDown = $('margin-v-down');
  const mvUp = $('margin-v-up');
  if (mvDown) {
    mvDown.disabled = mv <= MARGIN_V.min;
    labelled(mvDown, mvDown.disabled ? t('smallest_margin_v') : t('smaller_margin_v'));
  }
  if (mvUp) {
    mvUp.disabled = mv >= MARGIN_V.max;
    labelled(mvUp, mvUp.disabled ? t('largest_margin_v') : t('larger_margin_v'));
  }

  const rawMh = Number(s.marginH ?? 20);
  const mh = rawMh > MARGIN_H.max ? 20 : Math.min(MARGIN_H.max, Math.max(MARGIN_H.min, rawMh));
  if ($('margin-h-val')) $('margin-h-val').textContent = `${mh}%`;
  const mhDown = $('margin-h-down');
  const mhUp = $('margin-h-up');
  if (mhDown) {
    mhDown.disabled = mh <= MARGIN_H.min;
    labelled(mhDown, mhDown.disabled ? t('smallest_margin_h') : t('smaller_margin_h'));
  }
  if (mhUp) {
    mhUp.disabled = mh >= MARGIN_H.max;
    labelled(mhUp, mhUp.disabled ? t('largest_margin_h') : t('larger_margin_h'));
  }

  segs.ws?.set(s.wordSpacing);
  segs.justify?.set(normalizeJustify(s.justify));
  segs.turn?.set(rp.view?.effect);
  segs.spread?.set(String(s.spread ?? 'auto'));
  segs.mode?.set(rp.view?.mode);
  segs.theme?.set(rp.theme ?? 'sepia');
  segs.libTheme?.set(rp.theme ?? 'sepia');
}

// ---------------------------------------------------------------------- shortcuts dialog
const KEYS = [
  [['/'], 'search'], [['T'], 'contents'], [['B'], 'key_bookmark'], [['H'], 'key_highlight'], [['+', '−'], 'key_size'],
  [['→', '←', 'Space'], 'key_turn'], [['Home', 'End'], 'key_ends'], [['Esc'], 'key_close'], [['O'], 'key_open'], [['?'], 'key_help'],
];
let keysFocus = null;
export function openKeys() {
  const d = $('keys');
  if (d.open) return;
  keysFocus = (!$('panel').hidden && $('panel').dataset.pane === 'settings') ? $('btn-settings') : document.activeElement;
  closeSettings(false);
  d.showModal();
  $('keys-close').focus();
}
export function closeKeys() {
  const d = $('keys');
  if (!d.open) return false;
  d.close();
  return true;
}
function initKeys() {
  $('keys-list').replaceChildren(...KEYS.flatMap(([keys, label]) => [
    el('dt', {}, ...keys.flatMap((k, i) => [i ? ' ' : null, el('kbd', { textContent: k })])),
    el('dd', { textContent: t(label) }),
  ]));
  $('keys-close').addEventListener('click', closeKeys);
  // Esc closes natively; either way the focus goes back where it was.
  $('keys').addEventListener('close', () => { if (keysFocus?.isConnected && keysFocus.offsetParent) keysFocus.focus({ preventScroll: true }); });
  $('btn-keys').addEventListener('click', openKeys);
}

function wireStepper(downId, upId, onStep) {
  const bind = (btn, iconName, dir) => {
    if (!btn) return;
    btn.append(icon(iconName, 16));
    let holdTimer = 0;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let suppressClickUntil = 0;

    const stop = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = 0;
      }
      if (activePointerId !== null) {
        activePointerId = null;
        suppressClickUntil = performance.now() + 350;
        btn.classList.remove('holding');
        window.removeEventListener('pointerup', onPointerEnd);
        window.removeEventListener('pointercancel', onPointerEnd);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('blur', stop);
      }
    };

    const onPointerEnd = (e) => {
      if (e.pointerId === activePointerId) stop();
    };

    const onPointerMove = (e) => {
      if (e.pointerId !== activePointerId) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 18) stop();
    };

    const scheduleNext = (count) => {
      const delay = count === 0 ? 360 : (count < 6 ? 110 : 65);
      holdTimer = setTimeout(() => {
        holdTimer = 0;
        if (activePointerId === null || btn.disabled) {
          stop();
          return;
        }
        onStep(dir);
        if (btn.disabled) {
          stop();
          return;
        }
        scheduleNext(count + 1);
      }, delay);
    };

    btn.addEventListener('pointerdown', (e) => {
      if (btn.disabled) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      stop();
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      suppressClickUntil = Infinity;
      btn.classList.add('holding');
      window.addEventListener('pointerup', onPointerEnd);
      window.addEventListener('pointercancel', onPointerEnd);
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      window.addEventListener('blur', stop);
      onStep(dir);
      if (btn.disabled) {
        stop();
        return;
      }
      scheduleNext(0);
    });

    btn.addEventListener('contextmenu', (e) => e.preventDefault());

    btn.addEventListener('click', () => {
      if (performance.now() < suppressClickUntil) {
        suppressClickUntil = 0;
        return;
      }
      if (!btn.disabled) onStep(dir);
    });
  };
  bind($(downId), 'minus', -1);
  bind($(upId), 'plus', 1);
}

function initFontsModal(rebuildFontGroup, getHiddenBuiltins, restoreBuiltinFont) {
  const btn = $('btn-manage-fonts');
  const dialog = $('fonts-modal');
  const closeBtn = $('fonts-modal-close');
  const form = $('fonts-google-form');
  const input = $('fonts-google-input');
  const clearBtn = $('fonts-search-clear');
  const searchIcon = $('fonts-search-icon');
  const previewBtn = $('fonts-google-btn');
  const statusEl = $('fonts-status');
  const previewWrap = $('fonts-preview');
  const previewName = $('fonts-preview-name');
  const previewSample = $('fonts-preview-sample');
  const previewDlBtn = $('fonts-preview-download');
  const catalogEl = $('fonts-catalog');
  if (!btn || !dialog) return;

  btn.replaceChildren(icon('plus', 16), el('span', { textContent: t('add_font_btn') }));
  closeBtn?.replaceChildren(icon('close', 18));
  searchIcon?.replaceChildren(icon('search', 16));
  clearBtn?.replaceChildren(icon('close', 14));

  const syncClearBtn = () => {
    if (clearBtn) clearBtn.hidden = !(input?.value || '').length;
  };

  const setStatus = (msg, isError = false) => {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.hidden = !msg;
    statusEl.classList.toggle('is-error', Boolean(isError));
  };

  let busy = false;
  let currentPreview = '';
  const setBusy = (on) => {
    busy = on;
    if (previewBtn) previewBtn.disabled = on;
    if (previewDlBtn) previewDlBtn.disabled = on;
  };

  const isAlreadyInstalled = (name) => {
    const low = name.toLowerCase();
    return getCustomFontList().some((f) => f.name.toLowerCase() === low);
  };

  const handlePreview = async (fontName) => {
    if (busy) return;
    const clean = String(fontName || '').trim();
    if (!clean) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setStatus(t('fonts_offline'), true);
      return;
    }
    setBusy(true);
    setStatus(t('fonts_previewing', clean));
    try {
      const loadedName = await previewGoogleFont(clean);
      currentPreview = loadedName;
      if (previewName) previewName.textContent = loadedName;
      if (previewSample) previewSample.style.fontFamily = `"${loadedName}", serif`;
      if (previewWrap) previewWrap.hidden = false;
      const installed = isAlreadyInstalled(loadedName);
      if (previewDlBtn) {
        previewDlBtn.hidden = installed;
        previewDlBtn.disabled = installed;
        previewDlBtn.textContent = t('download_font');
      }
      setStatus('');
    } catch (err) {
      const code = err?.message || '';
      if (code === 'offline') setStatus(t('fonts_offline'), true);
      else if (code === 'not-found') setStatus(t('fonts_not_found', clean), true);
      else setStatus(t('fonts_download_error'), true);
    } finally {
      setBusy(false);
    }
  };

  const handleGoogleDownload = async (fontName) => {
    if (busy) return;
    const clean = String(fontName || '').trim();
    if (!clean) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setStatus(t('fonts_offline'), true);
      return;
    }
    setBusy(true);
    setStatus(t('fonts_downloading', clean));
    try {
      const rec = await downloadGoogleFont(clean);
      await store.putFont(rec);
      await registerCustomFont(rec, registerFontFamily);
      rebuildFontGroup();
      renderCatalog();
      if (rp?.view) await setStyle({ fontFamily: rec.id });
      if (previewDlBtn) {
        previewDlBtn.hidden = true;
        previewDlBtn.disabled = true;
      }
      setStatus(t('fonts_added', rec.name));
    } catch (err) {
      const code = err?.message || '';
      if (code === 'offline') setStatus(t('fonts_offline'), true);
      else if (code === 'not-found') setStatus(t('fonts_not_found', clean), true);
      else setStatus(t('fonts_download_error'), true);
    } finally {
      setBusy(false);
    }
  };

  let directory = [];
  const renderCatalog = () => {
    if (!catalogEl) return;
    const q = (input?.value || '').trim().toLowerCase();
    if (!q) {
      catalogEl.replaceChildren();
      return;
    }
    const hiddenBuiltins = getHiddenBuiltins();
    const installedNames = new Set(getCustomFontList().map((f) => f.name.toLowerCase()));
    const builtinNames = hiddenBuiltins.map(([, label]) => label);
    const pool = [...new Set([...builtinNames, ...directory])];
    const starts = [];
    const contains = [];
    for (const name of pool) {
      const low = name.toLowerCase();
      if (low.startsWith(q)) starts.push(name);
      else if (low.includes(q)) contains.push(name);
    }
    const matches = [...starts, ...contains].slice(0, 24);
    catalogEl.replaceChildren(...matches.map((name) => {
      const hiddenEntry = hiddenBuiltins.find(([, label]) => label.toLowerCase() === name.toLowerCase());
      const installed = !hiddenEntry && installedNames.has(name.toLowerCase());
      if (installed) {
        return el('span', { class: 'fonts-catalog-installed', textContent: name });
      }
      const b = el('button', { type: 'button', textContent: name });
      b.addEventListener('click', () => {
        if (hiddenEntry) {
          restoreBuiltinFont(hiddenEntry[0]);
          renderCatalog();
          setStatus(t('fonts_added', hiddenEntry[1]));
          return;
        }
        if (input) input.value = name;
        syncClearBtn();
        handlePreview(name);
      });
      return b;
    }));
  };

  const syncOnlineUi = () => {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (form) form.hidden = offline;
    if (catalogEl) catalogEl.hidden = offline;
    if (offline && previewWrap) previewWrap.hidden = true;
    setStatus(offline ? t('fonts_offline') : '', offline);
    return offline;
  };

  btn.addEventListener('click', () => {
    currentPreview = '';
    if (previewWrap) previewWrap.hidden = true;
    const offline = syncOnlineUi();
    if (input) input.value = '';
    syncClearBtn();
    renderCatalog();
    if (!dialog.open) dialog.showModal();
    if (!offline && !directory.length) {
      loadGoogleFontDirectory().then((list) => {
        directory = list;
        if ((input?.value || '').trim()) renderCatalog();
      }).catch(() => {});
    }
  });

  window.addEventListener('offline', () => {
    if (dialog.open) syncOnlineUi();
  });
  window.addEventListener('online', () => {
    if (!dialog.open) return;
    syncOnlineUi();
    if (!directory.length) {
      loadGoogleFontDirectory().then((list) => {
        directory = list;
        if ((input?.value || '').trim()) renderCatalog();
      }).catch(() => {});
    }
  });

  closeBtn?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (e) => e.preventDefault());

  input?.addEventListener('input', () => {
    setStatus('');
    syncClearBtn();
    renderCatalog();
  });

  clearBtn?.addEventListener('click', () => {
    if (input) input.value = '';
    syncClearBtn();
    setStatus('');
    renderCatalog();
    input?.focus({ preventScroll: true });
  });

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    handlePreview(input?.value);
  });

  previewDlBtn?.addEventListener('click', () => {
    if (currentPreview) handleGoogleDownload(currentPreview);
  });
}

function initSettings() {
  wireStepper('size-down', 'size-up', bumpSize);
  const baseFontOptions = [
    ['condensed', 'Roboto Condensed', 'Roboto', '"Roboto Condensed", "Arial Narrow", sans-serif'],
    ['sofia_condensed', 'Sofia Sans Condensed', 'Sofia', '"Sofia Sans Condensed", sans-serif'],
    ['barlow_condensed', 'Barlow Condensed', 'Barlow', '"Barlow Condensed", sans-serif'],
    ['asap_condensed', 'Asap Condensed', 'Asap', '"Asap Condensed", sans-serif'],
    ['fira_condensed', 'Fira Sans Condensed', 'Fira', '"Fira Sans Condensed", sans-serif'],
    ['reddit_condensed', 'Reddit Sans Condensed', 'Reddit', '"Reddit Sans Condensed", sans-serif'],
    ['source_sans', 'Source Sans 3', 'Source', '"Source Sans 3", sans-serif'],
    ['noto_sans', 'Noto Sans', 'Noto', '"Noto Sans", sans-serif'],
  ];
  let hiddenFonts = new Set();
  try {
    const raw = localStorage.getItem('rp-setting:hidden_fonts');
    if (raw) hiddenFonts = new Set(JSON.parse(raw));
  } catch {}
  store.getSetting('hidden_fonts', []).then((saved) => {
    if (Array.isArray(saved)) {
      hiddenFonts = new Set(saved.filter((id) => id !== 'condensed'));
      rebuildFontGroup();
    }
  }).catch(() => {});

  const saveHiddenFonts = async () => {
    hiddenFonts.delete('condensed');
    await store.setSetting('hidden_fonts', [...hiddenFonts], { db: true });
    onConfigChange?.('hidden_fonts');
  };

  const confirmDeleteFontModal = (label) => new Promise((resolve) => {
    const dlg = $('font-delete-modal');
    const msg = $('font-delete-msg');
    const cancelBtn = $('font-delete-cancel');
    const okBtn = $('font-delete-confirm');
    if (!dlg || !cancelBtn || !okBtn) {
      resolve(window.confirm(t('confirm_delete_font', label)));
      return;
    }
    if (msg) msg.textContent = t('confirm_delete_font', label);
    const cleanup = (result) => {
      cancelBtn.removeEventListener('click', onCancel);
      okBtn.removeEventListener('click', onOk);
      dlg.removeEventListener('cancel', onDialogCancel);
      if (dlg.open) dlg.close();
      resolve(result);
    };
    const onCancel = () => cleanup(false);
    const onOk = () => cleanup(true);
    const onDialogCancel = (e) => { e.preventDefault(); cleanup(false); };
    cancelBtn.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onOk);
    dlg.addEventListener('cancel', onDialogCancel);
    dlg.showModal();
  });

  const deleteFontOption = async (id, label) => {
    if (!hasCustomFont(id)) return;
    if (!(await confirmDeleteFontModal(label || id))) return;
    await store.deleteFont(id);
    unregisterCustomFont(id, unregisterFontFamily);
    if (rp?.view?.style?.fontFamily === id) {
      await setStyle({ fontFamily: 'condensed' });
    }
    rebuildFontGroup();
  };

  const rebuildFontGroup = () => {
    const custom = getCustomFontList().map((f) => [
      f.id,
      f.name,
      f.name.length > 10 ? f.name.split(' ')[0] : f.name,
      `"${f.cssFamily}", serif`,
    ]);
    const all = [...baseFontOptions, ...custom];
    segs.font = radioGroup($('seg-font'), all.map(([v, label, shortLabel, fontCss]) => ({
      value: v,
      label,
      content: [el('span', { style: `font-family:${fontCss}`, textContent: shortLabel })],
    })), (v) => setStyle({ fontFamily: v }));
    // Attach inline delete button only to user-added custom fonts (the 8 default fonts are permanent).
    for (const b of $('seg-font')?.querySelectorAll('button[data-value]') ?? []) {
      const val = b.dataset.value;
      if (!val || !hasCustomFont(val)) continue;
      b.classList.add('font-has-del');
      const del = labelled(el('span', { role: 'button', tabindex: '0', class: 'font-del-btn' }, icon('close', 14)), t('delete_font'));
      const onDel = (e) => {
        e.preventDefault();
        e.stopPropagation();
        deleteFontOption(val, b.getAttribute('aria-label') || b.textContent);
      };
      del.addEventListener('click', onDel);
      del.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') onDel(e);
      });
      b.append(del);
    }
    if (rp?.view?.style) syncSettings();
  };
  rebuildFontGroup();
  initFontsModal(rebuildFontGroup, () => [], () => {});
  wireStepper('weight-down', 'weight-up', bumpWeight);
  wireStepper('lh-down', 'lh-up', bumpLineHeight);
  const steps = (id, values, icons, key) => $(id) && radioGroup($(id), values.map((v, i) => ({
    value: v, label: t(['spacing_book', 'spacing_wide', 'spacing_wider'][i]), content: [icon(icons[i], 18)],
  })), (v) => setStyle({ [key]: v }));
  if ($('seg-ws')) {
    segs.ws = steps('seg-ws', WORD_SPACINGS, ['wsNormal', 'wsWide', 'wsWider'], 'wordSpacing');
  }
  const justifyOptions = [
    ['left', 'alignStart', 'justify_left', 'justify_left'],
    ['center', 'alignCenter', 'justify_center', 'justify_center'],
    ['right', 'alignRight', 'justify_right', 'justify_right'],
    ['justify-hyphen', 'alignJustifyHyphen', 'justify_hyphen', 'justify_hyphen_short'],
    ['justify-no-hyphen', 'alignJustify', 'justify_no_hyphen', 'justify_no_hyphen_short'],
  ];
  segs.justify = radioGroup($('seg-justify'), justifyOptions.map(([v, ic, fullKey, shortKey]) => ({
    value: v,
    label: t(fullKey),
    content: [icon(ic, 16), el('span', { textContent: t(shortKey) })],
  })), (v) => setStyle({ justify: v }));
  segs.turn = radioGroup($('seg-turn'), EFFECTS.map((v) => ({ value: v, label: t(`turn_${v}`) })), async (v) => {
    rp.view.setEffect(v);
    syncSettings();
    await store.setSetting('turn', v);
    onConfigChange?.('turn');
  });
  if (reducedMotion()) $('seg-turn').title = t('turn_reduced');
  segs.spread = radioGroup($('seg-spread'), [['auto', 'spread_auto_hint', 'spread_auto'], ['1', 'spread_one'], ['2', 'spread_two']].map(([v, k, short = k]) => ({
    value: v, label: t(k), content: [el('span', { textContent: t(short) })],
  })), (v) => setStyle({ spread: v }));
  wireStepper('margin-v-down', 'margin-v-up', bumpMarginV);
  wireStepper('margin-h-down', 'margin-h-up', bumpMarginH);
  initAnalogClock();
  const closeLibThemeDropdown = () => {
    const dd = $('lib-theme-dropdown');
    const toggle = $('lib-theme-toggle');
    if (dd) dd.classList.remove('open');
    if (toggle) toggle.setAttribute('aria-expanded', 'false');
  };
  const setupThemeGroup = (id) => {
    const elSwatches = $(id);
    if (!elSwatches) return null;
    return radioGroup(elSwatches, THEMES.map((v) => ({
      value: v,
      label: t(`theme_${v}`),
      content: [el('span', { className: 'theme-btn-label', textContent: t(`theme_${v}`) })],
    })), async (v) => {
      applyReadingTheme(v);
      await store.setSetting('theme', v);
      onConfigChange?.('theme');
    });
  };
  segs.theme = setupThemeGroup('seg-theme');
  segs.libTheme = setupThemeGroup('lib-theme');
  const libThemeToggle = $('lib-theme-toggle');
  if (libThemeToggle) {
    const chev = $('lib-theme-chevron');
    if (chev && !chev.hasChildNodes()) chev.append(icon('chevron', 14));
    libThemeToggle.setAttribute('aria-label', t('theme'));
    libThemeToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const dd = $('lib-theme-dropdown');
      const isOpen = dd?.classList.toggle('open');
      libThemeToggle.setAttribute('aria-expanded', String(!!isOpen));
    });
    document.addEventListener('pointerdown', (e) => {
      const dd = $('lib-theme-dropdown');
      if (dd?.classList.contains('open') && !e.target.closest('#lib-theme-dropdown')) {
        closeLibThemeDropdown();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeLibThemeDropdown();
    });
  }
  segs.mode = radioGroup($('seg-mode'), [['scroll', 'scroll'], ['paged', 'pages']].map(([v, ic]) => ({
    value: v, label: t(`mode_${v}`), content: [icon(ic, 16), el('span', { textContent: t(`mode_${v}`) })],
  })), (v) => rp.setMode(v));
}

// ----------------------------------------------------------------------------------- rail
let ticks = [];
const sizesOf = () => rp.view?.impl?.bookWeights?.() ?? spineWeightsOf(rp.book);

function railFrac(clientX) {
  const r = $('rail-track').getBoundingClientRect();
  return Math.min(1, Math.max(0, (clientX - r.left) / (r.width || 1)));
}

function showTip(f) {
  const tip = $('rail-tip');
  const pos = atProgress(f, sizesOf());
  const label = chapterOf(pos.spine);
  tip.replaceChildren(el('b', { textContent: t('percent', percent(f)) }), el('span', { textContent: label }));
  const track = $('rail-track').getBoundingClientRect();
  const rail = $('rail').getBoundingClientRect();
  const rawX = track.left - rail.left + f * track.width;
  tip.style.top = '';
  tip.hidden = false;
  const half = Math.min(130, (tip.offsetWidth || 140) / 2) + 8;
  const railW = rail.width || window.innerWidth;
  const clampedX = Math.max(half, Math.min(railW - half, rawX));
  tip.style.left = `${clampedX}px`;
}

let dragTarget = null;
let dragBusy = false;
async function dragTo(f) {
  dragTarget = f;
  if (dragBusy) return;
  dragBusy = true;
  while (dragTarget !== null) {
    const x = dragTarget;
    dragTarget = null;
    await rp.goToProgress(x);
  }
  dragBusy = false;
}

function initRail() {
  const rail = $('rail');
  rail.addEventListener('pointerdown', (e) => {
    if (!rp.view || !$('reading')?.classList.contains('mobile-ui-visible')) return;
    rail.setPointerCapture(e.pointerId);
    rail.classList.add('dragging');
    const f = railFrac(e.clientX);
    showTip(f);
    paintRail(f);
    dragTo(f);
  });
  rail.addEventListener('pointermove', (e) => {
    if (!rp.view) return;
    const f = railFrac(e.clientX);
    showTip(f);
    if (rail.classList.contains('dragging')) { paintRail(f); dragTo(f); }
  });
  const end = () => { rail.classList.remove('dragging'); $('rail-tip').hidden = true; };
  rail.addEventListener('pointerup', end);
  rail.addEventListener('pointercancel', end);
  rail.addEventListener('pointerleave', () => { if (!rail.classList.contains('dragging')) $('rail-tip').hidden = true; });
  rail.addEventListener('keydown', (e) => {
    const p = rp.view?.progress ?? 0;
    const to = { ArrowDown: p + 0.01, ArrowRight: p + 0.01, ArrowUp: p - 0.01, ArrowLeft: p - 0.01, PageDown: p + 0.1, PageUp: p - 0.1, Home: 0, End: 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const f = Math.min(1, Math.max(0, to));
    showTip(f);
    rp.goToProgress(f);
  });
  rail.addEventListener('blur', () => { $('rail-tip').hidden = true; });
}

// ------------------------------------------------------------------------- app brightness
let appBrightness = BRIGHTNESS.max;
let brightnessTipTimer = 0;

function clampBrightness(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return BRIGHTNESS.max;
  return Math.round(Math.min(BRIGHTNESS.max, Math.max(BRIGHTNESS.min, n)));
}

function syncBrightnessOverlay(forceInReading = undefined) {
  const overlay = $('app-brightness-overlay');
  if (!overlay) return;
  const inReading = forceInReading !== undefined
    ? Boolean(forceInReading)
    : Boolean($('reading') && !$('reading').hidden);
  const effectiveVal = inReading ? appBrightness : BRIGHTNESS.max;
  const norm = (effectiveVal - BRIGHTNESS.min) / (BRIGHTNESS.max - BRIGHTNESS.min);
  const dim = effectiveVal >= BRIGHTNESS.max ? 0 : (1 - norm) * BRIGHTNESS.maxDim;
  if (dim <= 0.001) {
    overlay.classList.remove('active');
    overlay.style.opacity = '0';
  } else {
    overlay.classList.add('active');
    overlay.style.opacity = dim.toFixed(4);
  }
}

/** Sync screen brightness with current view state: saved reading level inside a book, 100% on Home. */
export function syncReadingBrightness(forceInReading = undefined) {
  syncBrightnessOverlay(forceInReading);
}

function applyAppBrightness(value, { persist = false } = {}) {
  const val = clampBrightness(value);
  appBrightness = val;
  if (rp) rp.brightness = val;
  syncBrightnessOverlay();
  const norm = (val - BRIGHTNESS.min) / (BRIGHTNESS.max - BRIGHTNESS.min);
  const pct = (norm * 100).toFixed(2);
  const fill = $('brightness-fill');
  const thumb = $('brightness-thumb');
  const rail = $('brightness-rail');
  if (fill) fill.style.height = `${pct}%`;
  if (thumb) thumb.style.bottom = `${pct}%`;
  if (rail) {
    rail.setAttribute('aria-valuenow', String(val));
    rail.setAttribute('aria-valuetext', t('percent', val));
  }
  if (persist && store) {
    store.setSetting('brightness', val);
    onConfigChange?.('brightness');
  }
  return val;
}

function showBrightnessTip(val, { autoHideMs = 0 } = {}) {
  const tip = $('brightness-tip');
  const rail = $('brightness-rail');
  const track = $('brightness-track');
  if (!tip || !rail || !track) return;
  clearTimeout(brightnessTipTimer);
  brightnessTipTimer = 0;
  tip.textContent = t('percent', val);
  const norm = (val - BRIGHTNESS.min) / (BRIGHTNESS.max - BRIGHTNESS.min);
  const tr = track.getBoundingClientRect();
  const rr = rail.getBoundingClientRect();
  const relTop = tr.height > 0 ? (tr.top - rr.top) + (1 - norm) * tr.height : rr.height / 2;
  tip.style.top = `${Math.round(relTop)}px`;
  tip.hidden = false;
  if (autoHideMs > 0) {
    rail.classList.add('hud-visible');
    brightnessTipTimer = setTimeout(() => {
      brightnessTipTimer = 0;
      if (!rail.classList.contains('dragging')) {
        tip.hidden = true;
        rail.classList.remove('hud-visible');
      }
    }, autoHideMs);
  }
}

function hideBrightnessTip() {
  clearTimeout(brightnessTipTimer);
  brightnessTipTimer = 0;
  const tip = $('brightness-tip');
  if (tip) tip.hidden = true;
  $('brightness-rail')?.classList.remove('hud-visible');
}

function initBrightnessRail() {
  const rail = $('brightness-rail');
  const track = $('brightness-track');
  if (!rail || !track) return;

  const upIcon = $('brightness-icon-up');
  const downIcon = $('brightness-icon-down');
  if (upIcon && !upIcon.hasChildNodes()) upIcon.append(icon('sun', 15));
  if (downIcon && !downIcon.hasChildNodes()) downIcon.append(icon('sunDim', 14));
  labelled(rail, t('brightness'));

  // Apply synchronously from localStorage cache to prevent brightness flash on load
  try {
    const cached = localStorage.getItem('rp-setting:brightness');
    if (cached !== null) applyAppBrightness(JSON.parse(cached));
    else applyAppBrightness(BRIGHTNESS.max);
  } catch {
    applyAppBrightness(BRIGHTNESS.max);
  }
  store.getSetting('brightness', BRIGHTNESS.max).then((saved) => {
    applyAppBrightness(saved);
  }).catch(() => {});

  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let startBrightness = appBrightness;
  let activated = false;
  let suppressClickUntil = 0;

  const detachWindowListeners = () => {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerEnd);
    window.removeEventListener('pointercancel', onPointerEnd);
    window.removeEventListener('blur', onBlurCancel);
  };

  const onPointerMove = (e) => {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!activated) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.15) {
        activePointerId = null;
        detachWindowListeners();
        return;
      }
      activated = true;
      startY = e.clientY;
      startBrightness = appBrightness;
      try { rail.setPointerCapture(e.pointerId); } catch {}
      rail.classList.add('dragging');
    }
    e.preventDefault();
    const travel = Math.max(140, Math.min(340, (rail.clientHeight || window.innerHeight * 0.7) * 0.6));
    const deltaVal = ((startY - e.clientY) / travel) * (BRIGHTNESS.max - BRIGHTNESS.min);
    const val = applyAppBrightness(startBrightness + deltaVal);
    showBrightnessTip(val);
  };

  const finishDrag = (persist) => {
    const wasActive = activated;
    activePointerId = null;
    activated = false;
    detachWindowListeners();
    if (!wasActive) return;
    suppressClickUntil = performance.now() + 300;
    rail.classList.remove('dragging');
    hideBrightnessTip();
    if (persist) applyAppBrightness(appBrightness, { persist: true });
  };

  const onPointerEnd = (e) => {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    finishDrag(true);
  };

  const onBlurCancel = () => {
    finishDrag(false);
  };

  rail.addEventListener('pointerdown', (e) => {
    if (!rp.view || activePointerId !== null) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    startBrightness = appBrightness;
    activated = false;
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
    window.addEventListener('blur', onBlurCancel);
  });

  rail.addEventListener('click', (e) => {
    if (performance.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  });

  rail.addEventListener('keydown', (e) => {
    const step = BRIGHTNESS.step;
    const to = {
      ArrowUp: appBrightness + step,
      ArrowRight: appBrightness + step,
      ArrowDown: appBrightness - step,
      ArrowLeft: appBrightness - step,
      PageUp: appBrightness + step * 3,
      PageDown: appBrightness - step * 3,
      Home: BRIGHTNESS.min,
      End: BRIGHTNESS.max,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const val = applyAppBrightness(to, { persist: true });
    showBrightnessTip(val, { autoHideMs: 900 });
  });

  rail.addEventListener('blur', hideBrightnessTip);
}

let lastTicksKey = '';
let lastTicksSizesRef = null;
function renderTicks() {
  if (!rp?.book || !$('ticks')) return;
  const sizes = sizesOf();
  const toc = rp.book.toc || [];
  const metaKey = `${rp.bookId}|${rp.view?.mode}|${toc.length}|${sizes.length}`;
  if (metaKey === lastTicksKey && sizes === lastTicksSizesRef) return;
  lastTicksKey = metaKey;
  lastTicksSizesRef = sizes;
  ticks = chapterTicks(toc, sizes);
  $('ticks').replaceChildren(...ticks.map((k) => el('i', { style: `left:${(k.at * 100).toFixed(3)}%` })));
}

function setTextIfChanged(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

let lastPaintPct = '';
function paintRail(p) {
  const pctStr = `${(p * 100).toFixed(3)}%`;
  if (pctStr === lastPaintPct) return;
  lastPaintPct = pctStr;
  $('rail-thumb').style.left = pctStr;
  $('rail-thumb').style.top = '';
}

// ------------------------------------------------------------------------------ position
const sectionWordsCache = new Map();

function countWords(root) {
  if (!root) return 0;
  const text = root.textContent || '';
  let count = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 32) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      count++;
    }
  }
  return count;
}

const CHAPTER_WPM = 210;
let chapterRemainingMins = null;

function renderChapterClockMark(now = new Date()) {
  const mark = $('clock-chapter-mark');
  if (!mark) return;
  if (chapterRemainingMins == null || !Number.isFinite(chapterRemainingMins)) {
    mark.setAttribute('hidden', '');
    return;
  }
  const deg = ((now.getMinutes() + chapterRemainingMins) % 60) * 6;
  mark.removeAttribute('hidden');
  mark.setAttribute('transform', `rotate(${deg.toFixed(2)} 88 88)`);
}

function paintChapterTime(pos = livePos()) {
  const el = $('chapter-time');
  if (!el || !rp?.view) return;
  if (!pos) {
    el.textContent = '';
    chapterRemainingMins = null;
    renderChapterClockMark();
    return;
  }
  const spineIndex = pos.spine;
  const impl = rp.view.impl;
  let wordsInChapter = sectionWordsCache.get(spineIndex);
  if (wordsInChapter === undefined) {
    const root = impl?.root ?? (new Map(rp.view.sections()).get(spineIndex));
    if (root) {
      wordsInChapter = countWords(root);
      if (wordsInChapter > 0) sectionWordsCache.set(spineIndex, wordsInChapter);
    }
  }

  let fracRemaining = 0;
  const chapterFol = impl?.chapterFolio ?? impl?.folio;
  if (rp.view?.impl?.atEnd) {
    fracRemaining = 0;
  } else if (rp.view.mode === 'paged' && chapterFol) {
    const [, b, n] = chapterFol;
    fracRemaining = n > 0 ? Math.max(0, (n - b) / n) : 0;
  } else {
    fracRemaining = Math.max(0, 1 - (pos.frac || 0));
  }

  let mins = 0;
  if (wordsInChapter && wordsInChapter > 0) {
    const wordsLeft = Math.round(wordsInChapter * fracRemaining);
    mins = Math.ceil(wordsLeft / CHAPTER_WPM);
  } else if (rp.view.mode === 'paged' && chapterFol) {
    const [, b, n] = chapterFol;
    mins = Math.max(0, n - b);
  } else {
    const size = rp.book?._spineMetrics?.[spineIndex]?.chars ?? rp.book?.spine?.[spineIndex]?.size ?? 12000;
    const bytesLeft = Math.round(size * fracRemaining);
    mins = Math.ceil((bytesLeft / 6) / CHAPTER_WPM);
  }

  mins = Math.max(1, mins);
  if (mins !== chapterRemainingMins) {
    chapterRemainingMins = mins;
    renderChapterClockMark();
  }
  const nextText = mins < 60
    ? t('time_left_chapter', mins)
    : t('time_left_chapter_hours', Math.floor(mins / 60), mins % 60);
  setTextIfChanged(el, nextText);
  if (el.hidden) el.hidden = false;
}

let clockVisible = true;
let syncClockTimer = null;

function setClockVisible(visible) {
  clockVisible = !!visible;
  const clockEl = $('analog-clock');
  if (clockEl) {
    clockEl.hidden = !clockVisible;
    clockEl.classList.toggle('clock-hidden', !clockVisible);
  }
  if ($('pct')) $('pct').hidden = false;
  const barToggle = $('clock-bar-toggle');
  const barLabel = $('clock-bar-label');
  if (barToggle) {
    barToggle.setAttribute('aria-checked', String(clockVisible));
    barToggle.setAttribute('aria-pressed', String(clockVisible));
    const titleText = t('clock');
    barToggle.title = titleText;
    barToggle.setAttribute('aria-label', titleText);
  }
  if (barLabel) {
    barLabel.textContent = t('clock');
  }
  try {
    localStorage.setItem('rp_show_clock', clockVisible ? '1' : '0');
  } catch {}
  syncClockTimer?.();
}

export function stopAnalogClock() {
  syncClockTimer?.();
}

function initAnalogClock() {
  const clockEl = $('analog-clock');
  if (!clockEl || clockEl._clockInited) return;
  clockEl._clockInited = true;

  try {
    const saved = localStorage.getItem('rp_show_clock');
    if (saved !== null) setClockVisible(saved === '1');
  } catch {}

  const barToggle = $('clock-bar-toggle');
  if (barToggle && !barToggle._inited) {
    barToggle._inited = true;
    barToggle.addEventListener('click', () => {
      setClockVisible(!clockVisible);
    });
  }
  const clockSeg = $('clock-segmented');
  if (clockSeg && !clockSeg._segInited) {
    clockSeg._segInited = true;
    clockSeg.addEventListener('click', (e) => {
      if (barToggle && e.target !== barToggle && !barToggle.contains(e.target)) {
        barToggle.click();
      }
    });
  }

  let clockTimer = 0;

  function renderHands(now) {
    const hours = now.getHours();
    const minutes = now.getMinutes();
    const hourDeg = ((hours % 12) + minutes / 60) * 30;
    const minDeg = minutes * 6;
    const hourHand = $('clock-hour');
    const minHand = $('clock-min');
    if (hourHand) hourHand.setAttribute('transform', `rotate(${hourDeg.toFixed(2)} 88 88)`);
    if (minHand) minHand.setAttribute('transform', `rotate(${minDeg.toFixed(2)} 88 88)`);
    renderChapterClockMark(now);
    clockEl.title = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function schedule() {
    clearTimeout(clockTimer);
    clockTimer = 0;
    if (document.hidden || !clockVisible || clockEl.hidden || $('reading')?.hidden) return;
    const now = new Date();
    renderHands(now);
    const delay = Math.max(500, (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 30);
    clockTimer = setTimeout(schedule, delay);
  }

  syncClockTimer = schedule;
  document.addEventListener('visibilitychange', schedule);
  schedule();
}

/** Called on every position change (debounced saves happen in reader.js). */
let lastBookFillW = '';
let lastRailVal = '';
let lastRailText = '';
export function onPosition(pos, progress) {
  if (rp.view?.impl?.atEnd) {
    progress = 1;
    pos = { ...pos, frac: 1 };
  }
  markToc(pos);
  paintFolio({ pos, progress });
  const pct = percent(progress);
  const pctText = t('percent', pct);
  const rail = $('rail');
  const valText = `${pctText}, ${$('chapter').textContent}`;
  if (valText !== lastRailText) {
    lastRailText = valText;
    rail?.setAttribute('aria-valuetext', valText);
  }
  if (marks.length || $('quick-bookmark')?.getAttribute('aria-pressed') === 'true') markBookmarkState();
}

function paintChapterPages(pos = livePos()) {
  const el = $('chapter-pages');
  if (!el) return;
  if (!rp?.view || !rp?.book || rp.book.tocPages) { setTextIfChanged(el, ''); return; }
  const impl = rp.view.impl;
  const chapterFol = impl?.chapterFolio ?? impl?.folio;
  if (rp.view.mode === 'paged' && chapterFol) {
    const [a, b, n] = chapterFol;
    setTextIfChanged(el, a === b ? t('page_of', a, n) : t('folio_spread', a, b, n));
    return;
  }
  const spine = pos?.spine ?? 0;
  const host = impl?.hosts?.[spine];
  const viewEl = impl?.el;
  if (!host || !viewEl) { setTextIfChanged(el, ''); return; }
  const pageH = Math.max(100, viewEl.clientHeight - (impl.ctx?.inset || 0));
  const rect = host.getBoundingClientRect();
  const secH = Math.max(pageH, rect.height || host.offsetHeight || pageH);
  const total = Math.max(1, Math.ceil(secH / pageH));
  const passed = Math.max(0, (impl.top ?? viewEl.getBoundingClientRect().top) - rect.top);
  let cur = total <= 1 ? 1 : Math.min(total, Math.floor(passed / pageH) + 1);
  if (impl.atEnd || pos?.frac >= 0.9995) cur = total;
  setTextIfChanged(el, t('page_of', cur, total));
}

/** Page arrows and page numbers: after a move, or a re-pagination in place. */
export function paintFolio({ pos = livePos(), progress = undefined } = {}) {
  if (!rp.view) return;
  const impl = rp.view.impl;
  // Batch ALL layout reads BEFORE any style writes to prevent forced synchronous reflows during scroll.
  const folioTuple = impl?.folio ?? null;
  const p = progress !== undefined ? progress : rp.view.progress;
  paintChapterPages(pos);
  if (rp.view.mode === 'paged') {
    $('page-prev').disabled = impl.atStart;
    $('page-next').disabled = impl.atEnd;
  }
  if (impl?.paginating) {
    setTextIfChanged($('folio'), '...');
    if ($('folio').title !== '...') $('folio').title = '...';
  } else if (folioTuple) {
    const [a, b, n, book] = folioTuple;
    const folioText = a === b ? t('footer_page_of', a, n) : t('footer_folio_spread', a, b, n);
    const folioTitle = book ? folioText : a === b ? t('page_of_chapter', a, n) : t('folio_spread_chapter', a, b, n);
    setTextIfChanged($('folio'), folioText);
    if ($('folio').title !== folioTitle) $('folio').title = folioTitle;
  }
  const pct = percent(p);
  setTextIfChanged($('pct'), t('percent', pct));
  const fillW = `${(p * 100).toFixed(3)}%`;
  if (fillW !== lastBookFillW) {
    lastBookFillW = fillW;
    $('book-fill').style.width = fillW;
  }
  const rail = $('rail');
  if (rail && !rail.classList.contains('dragging')) paintRail(p);
  const valStr = String(pct);
  if (valStr !== lastRailVal) {
    lastRailVal = valStr;
    rail?.setAttribute('aria-valuenow', valStr);
  }
  if (pos) pageLine(pos);
  paintChapterTime(pos);
  renderScrollBookmarks();
  renderTicks();
  if (!$('panel').hidden && $('panel').dataset.pane === 'toc') refreshTocPages();
}

/** Tear down Reading DOM, cached section metrics, and timers when returning Home. */
export function teardownReadingView() {
  stopAnalogClock();
  chapterRemainingMins = null;
  renderChapterClockMark();
  closePanel(false);
  $('reading')?.classList.remove('mobile-ui-visible');
  tocCurrent = -1;
  lastTicksKey = '';
  lastTicksSizesRef = null;
  lastPaintPct = '';
  lastBookFillW = '';
  lastRailVal = '';
  lastRailText = '';
  marks = [];
  sectionWordsCache.clear();
  highlightHit(null);
  $('toc')?.replaceChildren();
  $('bookmarks')?.replaceChildren();
  $('scroll-bookmarks-layer')?.replaceChildren();
  $('hl-list')?.replaceChildren();
  $('results')?.replaceChildren();
  $('ticks')?.replaceChildren();
  for (const id of ['book-title', 'chapter', 'chapter-pages', 'folio', 'chapter-time', 'pct', 'search-status']) {
    if ($(id)) $(id).textContent = '';
  }
  if ($('q')) $('q').value = '';
  if ($('search-clear')) $('search-clear').hidden = true;
  if ($('search-back')) $('search-back').hidden = true;
  if ($('search-progress')) $('search-progress').hidden = true;
  if ($('search-fill')) $('search-fill').style.width = '';
  if ($('rail-thumb')) $('rail-thumb').style.left = '';
  if ($('rail')) $('rail').removeAttribute('aria-valuenow');
  if ($('brightness-rail')?.classList.contains('dragging') && store) {
    store.setSetting('brightness', appBrightness);
    onConfigChange?.('brightness');
  }
  $('brightness-rail')?.classList.remove('dragging');
  hideBrightnessTip();
  syncBrightnessOverlay(false);
  lastFocus = null;
}

/** A book was just laid out: fill everything that depends on it. */
export async function setupBook() {
  syncBrightnessOverlay(true);
  tocCurrent = -1;
  $('reading').classList.remove('mobile-ui-visible');
  const title = rp.book.title || t('untitled');
  const creator = (rp.book.creator || '').trim();
  $('book-title').textContent = creator ? `${title} - ${creator}` : title;
  $('results').replaceChildren();
  $('search-status').textContent = '';
  $('search-back').hidden = true;
  $('q').value = '';
  rp.beforeSearch = null;
  highlightHit(null);
  renderToc();
  renderTicks();
  syncMode();
  syncSettings();
  await renderMarks();
  onPosition(livePos() ?? rp.view.position, rp.view.progress); // current chapter, rail, % for the new lists
  lastTop = $('view')?.scrollTop ?? 0;
}

export function syncMode() {
  const paged = rp.view.mode === 'paged';
  $('reading').classList.toggle('paged', paged);
  $('page-prev').hidden = !paged;
  $('page-next').hidden = !paged;
  $('folio').hidden = false;
  if ($('pct')) $('pct').hidden = false;
  if ($('chapter-time')) $('chapter-time').hidden = false;
  if ($('clock-widget')) $('clock-widget').hidden = false;
  if ($('analog-clock')) $('analog-clock').hidden = !clockVisible;
  if ($('clock-segmented')) $('clock-segmented').hidden = false;
  if ($('clock-bar-toggle')) $('clock-bar-toggle').hidden = false;
  $('row-turn').hidden = !paged;
  $('row-spread').hidden = !paged;
  segs.mode?.set(rp.view.mode);
  markBookmarkState();
  renderTicks();
  syncClockTimer?.();
}

export function initReading(state, deps) {
  rp = state;
  store = deps.store;
  onConfigChange = deps.onConfigChange ?? null;
  const set = (id, name, label, key) => { $(id).replaceChildren(icon(name, 19)); labelled($(id), key ? `${label} (${key})` : label); };
  set('back', 'back', t('back_to_library'));
  set('btn-toc', 'contents', t('contents'), 'T');
  set('btn-search', 'search', t('search'), '/');
  set('btn-marks', 'bookmarks', t('bookmarks'));
  set('btn-hl', 'highlighter', t('highlights'));
  set('btn-settings', 'text', t('reading_settings'));
  set('panel-close', 'close', t('close_panel'), 'Esc');
  $('search-icon').append(icon('search', 16));
  $('page-prev').append(icon('prev', 26));
  $('page-next').append(icon('next', 26));
  labelled($('page-prev'), t('previous_page'));
  labelled($('page-next'), t('next_page'));
  labelled($('rail'), t('progress_label'));
  $('search-back').replaceChildren(icon('back', 15), el('span', { textContent: t('back_to_place') }));
  $('mark-add').replaceChildren(icon('bookmark', 15), el('span', { textContent: t('add_bookmark') }));
  markBookmarkState();

  $('back').addEventListener('click', deps.onBack);
  $('btn-toc').addEventListener('click', () => togglePanel('toc'));
  $('btn-search').addEventListener('click', () => togglePanel('search'));
  $('btn-marks').addEventListener('click', () => togglePanel('marks'));
  $('btn-hl').addEventListener('click', () => togglePanel('hl'));
  $('quick-bookmark')?.addEventListener('click', () => toggleBookmark());
  $('quick-theme')?.addEventListener('click', async () => {
    const next = quickThemeTarget();
    applyReadingTheme(next);
    await store.setSetting('theme', next);
    onConfigChange?.('theme');
  });
  store.getSetting('prevTheme', null).then((v) => {
    if (!prevTheme && THEMES.includes(v)) prevTheme = v;
    updateQuickThemeBtn();
  }).catch(() => {});
  $('btn-settings').addEventListener('click', () => togglePanel('settings'));
  $('panel-close').addEventListener('click', () => closePanel());
  $('mark-add').addEventListener('click', () => addBookmark());
  $('search-form').addEventListener('submit', (e) => { e.preventDefault(); runSearch($('q').value); });
  const searchClear = $('search-clear');
  if (searchClear) {
    searchClear.replaceChildren(icon('close', 14));
    const syncSearchClear = () => { searchClear.hidden = !($('q')?.value || '').length; };
    $('q').addEventListener('input', syncSearchClear);
    searchClear.addEventListener('click', () => {
      $('q').value = '';
      syncSearchClear();
      $('results')?.replaceChildren();
      if ($('search-status')) $('search-status').textContent = '';
      highlightHit(null);
      $('q').focus({ preventScroll: true });
    });
  }
  $('q').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); $('results').querySelector('button')?.focus(); }
  });
  $('search-back').addEventListener('click', () => backToReadingPlace());
  $('page-prev').addEventListener('click', () => rp.turn(-1));
  $('page-next').addEventListener('click', () => rp.turn(1));
  // A mouse click on a page arrow keeps focus on the text, so the arrow keys still turn pages after it.
  for (const id of ['page-prev', 'page-next']) $(id).addEventListener('pointerdown', (e) => e.preventDefault());

  // Touch swipe gestures for mobile / tablet reading (especially in paged mode)
  let touchId = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  $('view').addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || !$('panel').hidden || !$('hl-bar').hidden) {
      touchId = null;
      return;
    }
    const t = e.touches[0];
    touchId = t.identifier;
    touchStartX = t.clientX;
    touchStartY = t.clientY;
    touchStartTime = performance.now();
  }, { passive: true });
  $('view').addEventListener('touchcancel', () => { touchId = null; }, { passive: true });
  $('view').addEventListener('touchend', (e) => {
    if (touchId === null || rp.view?.mode !== 'paged' || e.touches.length > 0) {
      touchId = null;
      return;
    }
    const t = [...e.changedTouches].find((c) => c.identifier === touchId);
    touchId = null;
    if (!t || !$('panel').hidden || !$('hl-bar').hidden) return;
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && String(sel).trim().length > 0) return;
    const deltaX = t.clientX - touchStartX;
    const deltaY = t.clientY - touchStartY;
    const elapsed = performance.now() - touchStartTime;
    if (elapsed < 550 && Math.abs(deltaX) > 50 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      const rtl = rp.book?.dir === 'rtl';
      const dir = deltaX < 0 ? (rtl ? -1 : 1) : (rtl ? 1 : -1);
      rp.turn(dir);
    }
  }, { passive: true });
  $('view').addEventListener('scroll', onViewScroll, { passive: true });
  for (const type of ['wheel', 'touchmove']) $('view').addEventListener(type, () => { lastInput = performance.now(); }, { passive: true, capture: true });
  addEventListener('keydown', (e) => {
    if (!e.target?.closest?.('.panel, .popover, .hl-bar, dialog, #rail')) lastInput = performance.now();
  }, { passive: true, capture: true });
  // Click outside the settings popover closes it.
  let tapStartX = 0;
  let tapStartY = 0;
  let overlayWasOpen = false;
  document.addEventListener('pointerdown', (e) => {
    tapStartX = e.clientX;
    tapStartY = e.clientY;
    overlayWasOpen = !$('panel').hidden || !$('hl-bar').hidden;
    if ($('fonts-modal')?.open || $('font-delete-modal')?.open) return;
    if (!$('panel').hidden && !e.target.closest('#panel, [aria-controls="panel"], #panel-close, #fonts-modal, #font-delete-modal')) closePanel(false);
  });
  $('reading').addEventListener('click', (e) => {
    if (overlayWasOpen) return;
    if (e.target.closest('#bar, #rail, #clock-widget, #page-prev, #page-next, #panel, #settings, #hl-bar, #quick-theme, #quick-bookmark, .scroll-bookmark-pin')) return;
    if (Math.hypot(e.clientX - tapStartX, e.clientY - tapStartY) > 12) return;
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && String(sel).trim().length > 0) return;
    if (e.composedPath().some((n) => n.tagName === 'A' || n.dataset?.rpHref)) return;
    $('reading').classList.toggle('mobile-ui-visible');
  });
  initPanelSwipeClose();
  initSettings();
  initKeys();
  initRail();
  initBrightnessRail();
}
