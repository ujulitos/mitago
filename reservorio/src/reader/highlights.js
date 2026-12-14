// Highlights and notes in the reading view. Select text -> a small toolbar (four colours,
// a note; H highlights). Click a highlight -> recolour, edit its note, delete. The
// Highlights pane lists them in book order.
//
// Painted with the CSS Custom Highlight API (::highlight(rp-hl-*) in render.js SECTION_CSS),
// so the chapter DOM, and every position path into it, never changes. start/end are
// position.js anchors: a highlight survives reflow, font, mode switch and reopening. A
// selection over two chapters is cut at the end of the first.

import { icon } from '../lib/icons.js';
import { t } from '../lib/i18n.js';
import { showToast } from '../lib/toast.js';
import { boundaryAt, pointOf } from '../core/anchor.js';
import { COLORS, snippet, sortHighlights } from '../core/notes.js';
import { parse, progress as progressOf, serialize } from '../core/position.js';
import { $, el, labelled } from './dom.js';
import { percent, tocIndexAt } from './logic.js';

const NAMES = [...COLORS.map((c) => `rp-hl-${c}`), 'rp-hl-note'];

let rp;
let store;
let list = []; // this book's highlights in book order, plus s/e (parsed) and range (live, or null)
let lastColor = COLORS[0];
let editing = null; // the highlight the toolbar edits; null = a new selection
let pending = null; // { spine, start, end, text } snapshot of the selection the toolbar was opened for
let anchorRects = null;
let paintRev = 0;
let touchingBar = false;
let selectionTimer = 0;

const isCoarseOrIOS = () => {
  const ua = navigator.userAgent || '';
  const ios = /iP(hone|ad|od)/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios || Boolean(globalThis.matchMedia?.('(pointer: coarse)').matches);
};

function chapterOf(spine) {
  const i = tocIndexAt(rp.book.toc, { spine });
  return rp.book.toc[i]?.label ?? t('section_n', spine + 1);
}

// ------------------------------------------------------------------------------ selection
/**
 * The selection's real range, across shadow roots.
 * Supports both Chrome 137+ `getComposedRanges({ shadowRoots })` and Safari/WebKit
 * `getComposedRanges(...shadowRoots)`, plus older `ShadowRoot.getSelection()`.
 */
function composedRange(sections) {
  const sel = getSelection?.();
  if (!sel?.rangeCount) return null;
  const shadows = sections.map(([, root]) => root.getRootNode()).filter((sr) => sr instanceof ShadowRoot);
  let r = null;
  if (typeof sel.getComposedRanges === 'function') {
    try {
      r = sel.getComposedRanges({ shadowRoots: shadows })[0];
    } catch {
      try { r = sel.getComposedRanges(...shadows)[0]; } catch {}
    }
  }
  if (!r) {
    for (const sr of shadows) {
      const s = sr.getSelection?.();
      if (s?.rangeCount && !s.isCollapsed) { r = s.getRangeAt(0); break; }
    }
  }
  r ??= sel.getRangeAt(0);
  return r && !r.collapsed ? r : null;
}

/** Snapshot the live selection into { spine, root, range, start, end, text }, or null. */
function selectedRange() {
  if (!rp?.view) return null;
  const sections = rp.view.sections();
  const r = composedRange(sections);
  if (!r) return null;
  const inside = (node) => sections.find(([, root]) => root.contains(node));
  const a = inside(r.startContainer);
  const b = inside(r.endContainer);
  const [spine, root] = a ?? b ?? [];
  if (!root) return null;
  const range = document.createRange();
  try {
    if (a) range.setStart(r.startContainer, r.startOffset); else range.setStart(root, 0);
    if (b?.[1] === root) range.setEnd(r.endContainer, r.endOffset); else range.setEnd(root, root.childNodes.length);
  } catch {
    return null;
  }
  const text = range.toString().replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const point = (node, offset) => ({ spine, ...pointOf(root, node, offset), frac: fracAt(root, node, offset) });
  const start = point(range.startContainer, range.startOffset);
  const end = point(range.endContainer, range.endOffset);
  return { spine, root, range, start, end, text };
}

/** Share of the chapter's characters before a boundary (the position's frac: exact book order). */
function fracAt(root, node, offset) {
  const r = document.createRange();
  r.setStart(root, 0);
  r.setEnd(node, offset);
  return r.toString().length / Math.max(1, root.textContent.length);
}

function clearNativeSelection() {
  try { getSelection?.()?.removeAllRanges(); } catch {}
}

/** Highlight the selection (or the snapshot the toolbar is open for). Returns the id, or null. */
export async function highlightSelection(color = lastColor) {
  const s = selectedRange() ?? pending;
  if (!s || !rp?.view || !rp.bookId) return null;
  const startStr = typeof s.start === 'string' ? s.start : serialize(s.start);
  const endStr = typeof s.end === 'string' ? s.end : serialize(s.end);
  const startObj = typeof s.start === 'string' ? parse(s.start) : s.start;
  lastColor = color;
  // If an identical highlight already exists on this exact range, update its colour instead of stacking duplicates.
  const existing = list.find((h) => h.start === startStr && h.end === endStr);
  let id;
  if (existing) {
    const { s: _s, e: _e, range: _r, ...rec } = existing;
    id = await store.putHighlight({ ...rec, color });
  } else {
    id = await store.putHighlight({
      bookId: rp.bookId,
      start: startStr,
      end: endStr,
      text: s.text,
      note: '',
      color,
      progress: startObj ? progressOf(startObj, rp.book.spine.map((x) => x.size)) : 0,
    });
  }
  clearNativeSelection();
  pending = null;
  await refresh();
  return existing ? existing.id : id;
}

// ------------------------------------------------------------------------------- painting
function rangeOf(root, h) {
  try {
    const r = document.createRange();
    r.setStart(...boundaryAt(root, h.s));
    r.setEnd(...boundaryAt(root, h.e));
    return r.collapsed ? null : r;
  } catch {
    return null;
  }
}

/** (Re)build every highlight in the chapters laid out now. Cheap: called on each section load. */
export function paint() {
  if (!globalThis.CSS?.highlights) return;
  // Explicitly clear and delete previous Highlight entries first so WebKit/Safari and
  // contained Shadow DOM roots immediately erase deleted highlights from screen.
  for (const n of NAMES) {
    try { CSS.highlights.get(n)?.clear?.(); } catch {}
    CSS.highlights.delete(n);
  }
  const sets = new Map(NAMES.map((n) => [n, new Highlight()]));
  const roots = new Map(rp?.view?.sections() ?? []);
  for (const h of list) {
    const root = roots.get(h.s.spine);
    h.range = root ? rangeOf(root, h) : null;
    if (!h.range) continue;
    (sets.get(`rp-hl-${h.color}`) ?? sets.get(NAMES[0])).add(h.range);
    if (h.note) sets.get('rp-hl-note').add(h.range);
  }
  for (const [n, hl] of sets) {
    if (hl.size > 0) CSS.highlights.set(n, hl);
  }
  // Force immediate ::highlight layer repaint inside contained Shadow DOM roots on WebKit/Blink.
  const rev = String(++paintRev);
  for (const [, root] of roots) {
    if (!root?.style) continue;
    root.style.setProperty('--rp-hl-rev', rev);
    root.style.opacity = '0.9999';
    requestAnimationFrame(() => {
      if (root?.style && root.style.opacity === '0.9999') root.style.opacity = '';
    });
  }
}

/** The book closed: nothing painted, nothing listed. */
export function clearHighlights() {
  clearTimeout(selectionTimer);
  selectionTimer = 0;
  list = [];
  closeHighlightBar(false);
  if (globalThis.CSS?.highlights) {
    for (const n of NAMES) {
      try { CSS.highlights.get(n)?.clear?.(); } catch {}
      CSS.highlights.delete(n);
    }
  }
}

/** Reload this book's highlights from the store, repaint, re-list. */
export async function refresh() {
  const bookId = rp.bookId;
  const all = await store.listHighlights(bookId);
  if (bookId !== rp.bookId) return list;
  list = sortHighlights(all).map((h) => ({ ...h, s: parse(h.start), e: parse(h.end) })).filter((h) => h.s && h.e);
  if (editing) editing = list.find((h) => h.id === editing.id) ?? null;
  paint();
  renderList();
  return list;
}

async function save(h, patch) {
  const { s, e, range, ...rec } = h;
  await store.putHighlight({ ...rec, ...patch });
  await refresh();
}

// -------------------------------------------------------------------------------- toolbar
const visibleRects = (range) => [...range.getClientRects()].filter((r) => r.width && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight);

/**
 * Position the highlight toolbar so it never collides with the native iOS/mobile
 * selection callout (which renders above `first.top` in a system overlay).
 */
function place() {
  const bar = $('hl-bar');
  if (!anchorRects?.length) return;
  const first = anchorRects[0];
  const last = anchorRects[anchorRects.length - 1];
  const w = bar.offsetWidth || 220;
  const h = bar.offsetHeight || 48;
  const cs = getComputedStyle(document.documentElement);
  const safeTop = parseFloat(cs.scrollPaddingTop) || 0;
  const safeBottom = parseFloat(cs.scrollPaddingBottom) || 0;
  const minTop = Math.max(8, safeTop + 8);
  const maxTop = Math.max(minTop, innerHeight - safeBottom - h - 12);

  let top;
  if (isCoarseOrIOS() && !editing) {
    // On iPhone/touch, iOS puts its native "Copy | Look Up | Share" callout directly ABOVE `first.top`
    // (or directly below `last.bottom` when `first.top` is very close to the top of the screen).
    // Prefer below `last.bottom` with handle clearance (+26px); if near top where iOS flips its callout
    // below, add extra clearance (+76px) or dock cleanly near the bottom.
    const belowGap = first.top < 140 ? 84 : 28;
    const below = last.bottom + belowGap;
    const aboveClearOfCallout = first.top - h - 76;
    if (below <= maxTop) {
      top = below;
    } else if (aboveClearOfCallout >= minTop) {
      top = aboveClearOfCallout;
    } else {
      top = maxTop;
    }
  } else {
    top = first.top - h - 10 >= minTop ? first.top - h - 10 : Math.min(maxTop, last.bottom + 12);
  }
  const anchorCenterX = (first.left + last.right) / 2;
  const left = Math.min(Math.max(8, anchorCenterX - w / 2), Math.max(8, innerWidth - w - 8));
  bar.style.top = `${Math.round(top)}px`;
  bar.style.left = `${Math.round(left)}px`;
}

function showBar(rects, h) {
  editing = h;
  anchorRects = rects;
  const bar = $('hl-bar');
  for (const b of bar.querySelectorAll('[data-color]')) b.setAttribute('aria-pressed', String(!!h && b.dataset.color === h.color));
  $('hl-delete').hidden = !h;
  $('hl-note-form').hidden = true;
  $('hl-note-btn').setAttribute('aria-expanded', 'false');
  bar.hidden = false;
  place();
}

/** Close the toolbar; true if it was open (Esc). Focus goes back to the text if it was in it. */
export function closeHighlightBar(restore = true) {
  const bar = $('hl-bar');
  if (!bar || bar.hidden) return false;
  const had = bar.contains(document.activeElement);
  bar.hidden = true;
  editing = null;
  pending = null;
  if (restore && had) $('view').focus({ preventScroll: true });
  return true;
}

/** The text moved under the toolbar (scroll, page turn): it no longer points at anything. */
export function onTextMoved() {
  if (!$('hl-bar').hidden && !$('hl-bar').contains(document.activeElement)) closeHighlightBar(false);
}

function onSelectionEnd() {
  const s = selectedRange();
  if (!s) return;
  const rects = visibleRects(s.range);
  if (!rects.length) return;
  pending = { spine: s.spine, start: s.start, end: s.end, text: s.text };
  showBar(rects, null);
}

function hitAt(x, y) {
  const pad = isCoarseOrIOS() ? 5 : 1;
  for (const h of [...list].reverse()) {
    if (!h.range?.startContainer.isConnected) continue;
    const rects = visibleRects(h.range);
    if (rects.some((r) => x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad)) return { h, rects };
  }
  return null;
}

async function pickColor(color) {
  if (!editing) {
    await highlightSelection(color);
    closeHighlightBar();
    return;
  }
  lastColor = color;
  await save(editing, { color });
  for (const b of $('hl-bar').querySelectorAll('[data-color]')) b.setAttribute('aria-pressed', String(b.dataset.color === color));
}

async function openNote() {
  if (!editing) {
    const id = await highlightSelection();
    const h = list.find((x) => x.id === id);
    if (!h) return;
    showBar(anchorRects, h);
  }
  $('hl-note').value = editing.note ?? '';
  $('hl-note-form').hidden = false;
  $('hl-note-btn').setAttribute('aria-expanded', 'true');
  place();
  $('hl-note').focus();
}

async function saveNote() {
  if (!editing) return;
  await save(editing, { note: $('hl-note').value.trim() });
  closeHighlightBar();
}

async function remove(h) {
  if (!h) return;
  const bookId = rp.bookId;
  // Optimistically remove from in-memory list and repaint BOTH reading view and panel immediately.
  list = list.filter((x) => x.id !== h.id && !(x.start === h.start && x.end === h.end));
  if (editing && (editing.id === h.id || (editing.start === h.start && editing.end === h.end))) {
    editing = null;
  }
  paint();
  renderList();
  await store.deleteHighlight(h.id, { bookId, start: h.start, end: h.end });
  await refresh();
}

function formatNote(raw) {
  const note = raw?.trim();
  if (!note) return '';
  return /^nota:\s*/i.test(note) ? note : `Nota: ${note}`;
}

function formatHighlightCopy(h) {
  const title = (rp.book?.title || t('untitled')).trim();
  const creator = (rp.book?.creator || '').trim();
  const header = creator ? `${title} - ${creator}` : title;
  return [header, h.text?.trim(), formatNote(h.note)].filter(Boolean).join('\n\n');
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  const ta = el('textarea', { value: text });
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-9999px;opacity:0;';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

// ------------------------------------------------------------------------------------ pane
function renderList() {
  $('hl-empty').hidden = list.length > 0;
  $('hl-list').replaceChildren(...list.map((h) => {
    const noteText = formatNote(h.note);
    const jump = el('button', { type: 'button', class: 'jump', dataset: { color: h.color } },
      el('small', { textContent: `${chapterOf(h.s.spine)} · ${t('percent', percent(h.progress ?? 0))}` }),
      el('span', { class: 'quote', textContent: snippet(h.text, 180) }),
      noteText ? el('span', { class: 'note', textContent: snippet(noteText, 240) }) : null);
    jump.addEventListener('click', () => rp.view.goTo(h.s));
    const copyBtn = labelled(el('button', { type: 'button', class: 'icon-btn hl-copy' }, icon('copy', 15)), t('hl_copy'));
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(formatHighlightCopy(h));
      if (!ok) { showToast({ level: 'warn', text: t('copy_failed') }); return; }
      copyBtn.replaceChildren(icon('check', 15));
      copyBtn.classList.add('copied');
      showToast({ level: 'ok', text: t('hl_copied') });
      setTimeout(() => {
        copyBtn.replaceChildren(icon('copy', 15));
        copyBtn.classList.remove('copied');
      }, 1500);
    });
    // Keyboard twin of clicking the highlight in the text: go there, open its note.
    const edit = labelled(el('button', { type: 'button', class: 'icon-btn hl-edit' }, icon('note', 15)), t('hl_edit_note'));
    edit.addEventListener('click', async () => {
      await rp.view.goTo(h.s);
      const live = list.find((x) => x.id === h.id);
      if (!live?.range) return;
      showBar(visibleRects(live.range), live);
      openNote();
    });
    const del = labelled(el('button', { type: 'button', class: 'icon-btn hl-del' }, icon('trash', 15)), t('hl_delete'));
    let deleting = false;
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (deleting) return;
      deleting = true;
      const li = del.closest('li');
      const i = Math.max(0, [...$('hl-list').children].indexOf(li) - (li?.nextElementSibling ? 0 : 1));
      if (editing && editing.id === h.id) closeHighlightBar(false);
      await remove(h);
      ($('hl-list').children[i]?.querySelector('.jump') ?? $('panel-close'))?.focus?.({ preventScroll: true });
    });
    return el('li', {}, jump, copyBtn, edit, del);
  }));
}

/** Highlights of the book just opened (after setupBook). */
export const setupHighlights = refresh;
export const highlights = () => list.map(({ s, e, range, ...h }) => h);

/** Bind a toolbar button so it responds reliably on tap 1 on iOS (even while native selection callout is open) as well as mouse/keyboard. */
function bindBarAction(btn, action) {
  if (!btn) return;
  let handledAt = 0;
  let startX = 0;
  let startY = 0;
  btn.addEventListener('touchstart', (e) => {
    const t0 = e.touches?.[0];
    if (!t0) return;
    touchingBar = true;
    startX = t0.clientX;
    startY = t0.clientY;
  }, { passive: true });
  btn.addEventListener('touchend', (e) => {
    touchingBar = false;
    const t0 = e.changedTouches?.[0];
    if (!t0 || Math.hypot(t0.clientX - startX, t0.clientY - startY) > 16) return;
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    handledAt = performance.now();
    action();
  }, { passive: false });
  btn.addEventListener('touchcancel', () => { touchingBar = false; }, { passive: true });
  btn.addEventListener('click', (e) => {
    if (performance.now() - handledAt < 450) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    e.stopPropagation();
    action();
  });
}

export function initHighlights(state, deps) {
  rp = state;
  store = deps.store;
  const bar = $('hl-bar');
  $('hl-colors').replaceChildren(...COLORS.map((c) => {
    const b = labelled(el('button', { type: 'button', class: 'hl-swatch', dataset: { color: c }, 'aria-pressed': 'false' }), t(`hl_color_${c}`));
    bindBarAction(b, () => pickColor(c));
    return b;
  }));
  $('hl-note-btn').replaceChildren(icon('note', 16), el('span', { textContent: t('hl_note') }));
  $('hl-delete').replaceChildren(icon('trash', 16));
  labelled($('hl-delete'), t('hl_delete'));

  bindBarAction($('hl-note-btn'), () => ($('hl-note-form').hidden ? openNote() : closeHighlightBar()));
  bindBarAction($('hl-delete'), async () => {
    const target = editing;
    closeHighlightBar(false);
    if (target) await remove(target);
    $('view')?.focus({ preventScroll: true });
  });
  $('hl-note-form').addEventListener('submit', (e) => { e.preventDefault(); saveNote(); });
  bindBarAction($('hl-note-cancel'), () => closeHighlightBar());
  $('hl-note').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveNote(); } });

  // Mouse clicks on the toolbar keep the desktop text selection alive; avoid calling preventDefault() on touch pointerdown so iOS Safari never swallows taps.
  bar.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && !e.target.closest('textarea')) e.preventDefault();
  });
  bar.addEventListener('touchstart', () => { touchingBar = true; }, { passive: true });
  bar.addEventListener('touchend', () => { setTimeout(() => { touchingBar = false; }, 80); }, { passive: true });
  bar.addEventListener('touchcancel', () => { touchingBar = false; }, { passive: true });
  document.addEventListener('pointerdown', (e) => { if (!bar.contains(e.target)) closeHighlightBar(false); });

  // Track selection changes continuously for iOS long-press and selection-handle dragging.
  document.addEventListener('selectionchange', () => {
    if (!rp?.view || $('reading')?.hidden) return;
    if (touchingBar || (!$('hl-note-form').hidden && bar.contains(document.activeElement))) return;
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      selectionTimer = 0;
      if (!rp?.view || $('reading')?.hidden || touchingBar) return;
      const s = selectedRange();
      if (s) {
        const rects = visibleRects(s.range);
        if (rects.length) {
          pending = { spine: s.spine, start: s.start, end: s.end, text: s.text };
          showBar(rects, null);
        }
      } else if (!bar.hidden && !editing && !touchingBar) {
        closeHighlightBar(false);
      }
    }, 90);
  });

  const view = $('view');
  view.addEventListener('pointerup', (e) => { if (e.button === 0) setTimeout(onSelectionEnd, 20); });
  view.addEventListener('keyup', (e) => { if (e.shiftKey || e.key === 'Shift') onSelectionEnd(); });
  view.addEventListener('scroll', onTextMoved, { passive: true });
  view.addEventListener('click', (e) => {
    if (!rp.view || composedRange(rp.view.sections()) || e.composedPath().some((n) => n.dataset?.rpHref)) return;
    const hit = hitAt(e.clientX, e.clientY);
    if (hit) {
      e.stopPropagation();
      showBar(hit.rects, hit.h);
    }
  });
  addEventListener('resize', () => { if (!bar.hidden) closeHighlightBar(false); });
}
