// Rendering: continuous vertical scroll and paginated (CSS columns) views over
// the same loader, behind one facade (createView) that can switch modes and
// restyle without losing the reader's place.
//
// Each spine section renders into its own shadow root (book CSS stays scoped).
// The reading position is a position.js anchor {spine, path, offset, frac},
// captured only when the USER moves (scroll, page turn) and re-applied after
// anything that changes layout (materialize, evict, font, resize, late image,
// mode switch). Never a scroll offset.

import { capture, locate, byId } from './anchor.js';
import { pathOf, normalize, progress as progressOf, atProgress, START } from './position.js';
import { prepareTurn, reducedMotion } from './turn.js';
import { pageGeometry, spreadStart } from './spread.js';

/** Readable per-section weights (cached visible-text / media weights when analyzed, else raw size). */
export function spineWeightsOf(book) {
  const spine = book?.spine || [];
  if (book?._spineWeights?.length === spine.length) return book._spineWeights;
  return spine.map((s) => Math.max(1, s.size));
}

// forceColors: the page's theme colours (--rp-ink, --rp-link) replace the book's own
// (dark and sepia themes); false keeps the publisher's colours.
// letterSpacing / wordSpacing: em added by the reader (0 = the book's own); justify: text
// alignment mode ('left' | 'center' | 'right' | 'justify-hyphen' | 'justify-no-hyphen').
// spread: pages per screen in the paged view, 'auto' | '1' | '2' (src/core/spread.js).
export function normalizeJustify(v) {
  if (v === true || v === 'true' || v === 'justify' || v === 'justify-hyphen') return 'justify-hyphen';
  if (v === 'justify-no-hyphen') return 'justify-no-hyphen';
  if (v === 'center') return 'center';
  if (v === 'right') return 'right';
  return 'left';
}

export const STYLE_DEFAULTS = Object.freeze({
  fontSize: 18, fontFamily: 'condensed', lineHeight: 1.4, margin: 120, marginV: 10, marginH: 20, maxWidth: 900, forceColors: false,
  letterSpacing: 0, wordSpacing: 0, justify: 'left', spread: 'auto', fontWeight: 0,
});
const FAMILIES = {
  condensed: '"Roboto Condensed", "Arial Narrow", sans-serif',
  source_sans: '"Source Sans 3", sans-serif',
  fira_condensed: '"Fira Sans Condensed", sans-serif',
  atkinson: '"Atkinson Hyperlegible", sans-serif',
  noto_sans: '"Noto Sans", sans-serif',
  asap_condensed: '"Asap Condensed", sans-serif',
  sofia_condensed: '"Sofia Sans Condensed", sans-serif',
  barlow_condensed: '"Barlow Condensed", sans-serif',
  reddit_condensed: '"Reddit Sans Condensed", sans-serif',
};
const CUSTOM_FAMILIES = new Map();
export function registerFontFamily(id, css) {
  if (id && css) CUSTOM_FAMILIES.set(id, css);
}
export function unregisterFontFamily(id) {
  if (id) CUSTOM_FAMILIES.delete(id);
}
const FORCED_COLORS = `
.rp-body { color: var(--rp-ink) !important; background: transparent !important; }
.rp-body :not(img, svg, svg *, video) { color: inherit !important; background-color: transparent !important; border-color: var(--rp-rule, currentColor) !important; }
.rp-body a[href], .rp-body a[data-rp-href] { color: var(--rp-link, inherit) !important; }`;

// Inside every section's shadow root, after the book's own sheets.
const SECTION_CSS = `
:host { display: block; contain: layout style; }
:host, .rp-body, .rp-body * { -webkit-text-size-adjust: 100% !important; text-size-adjust: 100% !important; }
.rp-body { font-size: var(--rp-font-size) !important; line-height: var(--rp-line-height) !important; overflow-wrap: break-word; }
.rp-body * { line-height: inherit !important; }
.rp-body p { margin-top: 0 !important; margin-bottom: 0.75em !important; }
.rp-body img, .rp-body svg, .rp-body video, .rp-body picture, .rp-body figure, .rp-body canvas {
  display: block !important; width: auto !important; max-width: 100% !important; height: auto !important;
  margin-inline: auto; object-fit: contain; break-inside: avoid; vertical-align: middle;
}
/* A picture never needs more than one screen. */
:host(:not(.rp-paged)) .rp-body img, :host(:not(.rp-paged)) .rp-body svg, :host(:not(.rp-paged)) .rp-body video,
:host(:not(.rp-paged)) .rp-body picture, :host(:not(.rp-paged)) .rp-body figure { max-height: 92vh; }
/* Theme hooks, set on the page (custom properties inherit into shadow roots). */
.rp-body img, .rp-body svg image, .rp-body video { filter: var(--rp-img-filter, none); }
::selection { background: var(--rp-sel-bg, Highlight); color: var(--rp-sel-ink, HighlightText); }
::highlight(rp-hit) { background: var(--rp-hit-bg, #ffe58a); color: var(--rp-hit-ink, #1d1f23); }
/* The reader's highlights (src/reader/highlights.js): translucent, so the text keeps its ink. */
::highlight(rp-hl-yellow) { background-color: var(--rp-hl-yellow, rgb(255 212 0 / 0.42)); }
::highlight(rp-hl-green) { background-color: var(--rp-hl-green, rgb(70 200 110 / 0.36)); }
::highlight(rp-hl-blue) { background-color: var(--rp-hl-blue, rgb(70 150 255 / 0.32)); }
::highlight(rp-hl-pink) { background-color: var(--rp-hl-pink, rgb(255 90 170 / 0.30)); }
::highlight(rp-hl-note) { text-decoration: underline dotted var(--rp-soft, currentColor) 1.5px; text-underline-offset: 3px; }
/* Both views lay text out top to bottom: vertical writing (CJK) is shown horizontally,
   and the reader says so (book.vertical). Half a vertical book cut off would be worse. */
.rp-body, .rp-body :not(svg, svg *) { writing-mode: horizontal-tb !important; }
.rp-body pre { white-space: pre-wrap; }
.rp-body table { max-width: 100%; table-layout: fixed; }
/* Layout containment would turn the columns' overflow into ink overflow: the
   view could not scroll to page 2+ and would count one page. */
:host(:not(.rp-paged)) .rp-body {
  box-sizing: border-box !important; width: 100% !important; max-width: none !important;
  margin: 0 !important; padding: 0 !important;
}
.rp-body > :is(div, section, article, main) {
  max-width: none !important; margin-left: 0 !important; margin-right: 0 !important;
  padding-left: 0 !important; padding-right: 0 !important;
}
:host(.rp-paged) { contain: style; }
:host(.rp-paged) .rp-body {
  box-sizing: border-box !important; width: var(--rp-pw) !important; height: var(--rp-ph) !important;
  max-width: none !important; min-height: 0 !important; margin: 0 !important;
  padding: var(--rp-pad-y) var(--rp-m) var(--rp-pad-y-bottom, var(--rp-pad-y)) var(--rp-m) !important;
  /* --rp-span columns per screen (1, or 2 side by side); the rest overflow to the side. */
  column-count: var(--rp-span, 1) !important; column-width: auto !important; column-gap: calc(2 * var(--rp-m)) !important;
  column-fill: auto !important; overflow: visible !important;
}
/* RTL: columns follow the container's direction, and a right-to-left column flow would
   overflow to negative x, which the view cannot scroll to. Columns stay left to right;
   the text inside keeps its direction. */
:host(.rp-paged) .rp-body[dir=rtl] { direction: ltr !important; }
:host(.rp-paged) .rp-body[dir=rtl] > :not([dir]) { direction: rtl; }
/* Except in a right-to-left book's spread: there the columns do run right to left (a
   spread's first page on the right); the view is rtl too, so the overflow counts leftwards. */
:host(.rp-paged.rp-rev) .rp-body { direction: rtl !important; }
:host(.rp-paged.rp-rev) .rp-body[dir=ltr] > :not([dir]) { direction: ltr; }
:host(.rp-paged) .rp-body :is(img, svg, video) { max-height: calc(var(--rp-ph) - 2 * var(--rp-pad-y)); object-fit: contain; break-inside: avoid; }
`;

// Fixed-layout books are shown as flowing text: drop the page-sized boxes and the
// absolute placement so nothing lands outside the view or on top of other text.
const FXL_CSS = `
.rp-body, .rp-body * { position: static !important; width: auto !important; min-width: 0 !important;
  height: auto !important; min-height: 0 !important; overflow: visible !important; transform: none !important; }
.rp-body img, .rp-body svg { display: block; margin: 0 auto; }
`;

// Page-level rules for the view element itself.
const VIEW_CSS = `
.rp-scroll-view, .rp-paged-view { -webkit-text-size-adjust: 100% !important; text-size-adjust: 100% !important; }
.rp-scroll-view { overflow-y: auto; overflow-x: hidden; overflow-anchor: none;
  padding-top: 0 !important;
  padding-bottom: max(35vh, calc(var(--rp-pad-y, 5vh) + 24px + max(env(safe-area-inset-bottom, 0px), var(--safe-bottom, 0px)))) !important;
  padding-inline: 0 !important; box-sizing: border-box; }
.rp-scroll-view > .rp-scroll-top-margin {
  display: block; position: sticky; top: 0; left: 0; right: 0; width: 100%; z-index: 18;
  height: max(var(--rp-pad-y, 5vh), var(--safe-top-ui, max(env(safe-area-inset-top, 0px), var(--safe-top, 0px))));
  margin: 0 0 6px 0; background: var(--rp-paper); pointer-events: none; }
.rp-scroll-view > .rp-section {
  display: block; position: relative; z-index: 1; box-sizing: border-box;
  padding-inline: max(var(--rp-margin-x, 10vw), max(env(safe-area-inset-left, 0px), var(--safe-left, 0px))) max(var(--rp-margin-x, 10vw), max(env(safe-area-inset-right, 0px), var(--safe-right, 0px))) !important; }
.rp-paged-view { overflow: hidden !important; padding: 0 !important; }
.rp-paged-view > .rp-section { display: block; width: 100%; height: 100%; }
/* A book of one page per section (comics, fixed layout) pairs sections in a spread. */
.rp-paged-view.rp-pair { display: flex; }
.rp-paged-view.rp-pair > .rp-section { flex: none; width: 50%; overflow: clip; }
/* The gutter between two pages: a soft fold in the theme's rule colour. */
.rp-paged-view.rp-spread {
  background-image: linear-gradient(to right, transparent calc(50% - 22px), color-mix(in srgb, var(--rp-rule, #dcdee3) 55%, transparent) 50%, transparent calc(50% + 22px)) !important;
  background-size: 100% calc(100% - 2 * var(--rp-pad-y, 0px)) !important; background-position: center !important; background-repeat: no-repeat !important;
}
`;

/** Read resolved CSS safe-area insets in px so reading views stay clear of notches/home bars. */
function safeInsets() {
  const cs = getComputedStyle(document.documentElement);
  const px = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return {
    top: px(cs.scrollPaddingTop),
    bottom: px(cs.scrollPaddingBottom),
    left: px(cs.scrollPaddingLeft),
    right: px(cs.scrollPaddingRight),
  };
}

let viewSheet;
function ensureViewSheet() {
  if (viewSheet) return;
  viewSheet = new CSSStyleSheet();
  viewSheet.replaceSync(VIEW_CSS);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, viewSheet];
}

const cssSheet = (text) => {
  const s = new CSSStyleSheet();
  s.replaceSync(text);
  return s;
};
const sectionSheet = () => cssSheet(SECTION_CSS);

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

/**
 * Justify: mark the running text the book aligns to the start (left in ltr, right in rtl),
 * never what it centres or sets flush to the other side (titles, poems, signatures).
 */
function markJustify(root) {
  const toMark = [];
  for (const el of root.querySelectorAll('p, li, dd, blockquote, div')) {
    if (el.tagName === 'DIV' && ![...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
    const cs = getComputedStyle(el);
    const a = cs.textAlign;
    if (a === 'start' || a === 'justify' || a === (cs.direction === 'rtl' ? 'right' : 'left')) toMark.push(el);
  }
  for (const el of toMark) el.setAttribute('data-rp-j', '');
}

/** Resolve a {spine, id} fragment target into a precise position inside root. */
function resolveId(root, pos) {
  const el = pos.id ? byId(root, pos.id) : null;
  if (!el) return pos;
  return { spine: pos.spine, path: pathOf(root, el), offset: 0, frac: pos.frac ?? 0 };
}

// ---------------------------------------------------------------------------
// Continuous vertical scroll across the whole spine. Every spine item gets a
// host <section>; only hosts near the viewport are materialized, the rest are
// placeholders sized by measured px-per-byte. Browser scroll anchoring is off
// so it never fights ours.

class ContinuousView {
  constructor(el, book, ctx) {
    Object.assign(this, { el, book, ctx, margin: 2.5, keep: 8 });
    this.weights = spineWeightsOf(book);
    this.width = el.clientWidth;
    const s = ctx.style;
    if (book.tocPages || book.fixedLayout) {
      this.pxPerUnit = Math.max(200, (el.clientHeight || window.innerHeight) - (ctx.inset || 0));
    } else if (book._spineWeights?.length === book.spine.length) {
      const fs = Number(s.fontSize ?? 18);
      const lh = Number(s.lineHeight ?? 1.4);
      const rawMh = Number(s.marginH ?? 20);
      const vw = this.width || window.innerWidth;
      const textW = Math.max(120, Math.min(Number(s.maxWidth ?? 900), vw * (1 - rawMh / 100)));
      const charsPerLine = Math.max(12, textW / (fs * 0.52));
      this.pxPerUnit = ((fs * lh) / charsPerLine) * 1.15;
    } else {
      this.pxPerUnit = 0.33;
    }
    this.measured = { px: 0, weight: 0, count: 0 };
    this.position = { ...START };
    // Where the edge cuts the anchor character, in its heights (0 = its top). capture()
    // takes the first character whose bottom is past the edge, so its top is usually above
    // it; restoring "top at the edge" would pull the view back by up to a line on every
    // frame of a scroll (the scroll-mode stutter), so restore puts it back exactly here.
    this.line = 0;
    this.knownTop = 0; // scrollTop at the last capture/restore; anything else = the user moved
    this.exactAnchored = true; // false while actively scrolling (fast frac tracking until settle)
    this.scrollRaf = 0;
    this.settleTimer = 0;
    this.lastFastSyncAt = 0;
    this.scrolling = false;
    this.touching = false;
    this.navigating = false; // true while goTo() is positioning the view
    this.userMovedSinceGoTo = false;
    this.ioStarted = false;
    this.pendingAbove = new Set(); // chapters above viewport deferred until momentum scroll ends
    this.pendingPlaceholderScale = false;
    this.pendingResizeRestore = false;
    this.paginating = false;
    this.paginationToken = 0;
    this.measureEl = null;
    this.scrollLayoutKey = '';
    this.stats = { materialized: 0, evicted: 0, maxLive: 0, corrections: 0 };

    el.classList.add('rp-scroll-view');
    this.hosts = book.spine.map((item, i) => {
      const host = document.createElement('section');
      host.className = 'rp-section';
      host.dataset.spine = i;
      host.style.height = `${Math.max(40, this.weights[i] * this.pxPerUnit)}px`;
      host.attachShadow({ mode: 'open' });
      host.rp = { live: false, loading: null, height: null };
      return host;
    });
    this.topMarginEl = document.createElement('div');
    this.topMarginEl.className = 'rp-scroll-top-margin';
    this.topMarginEl.setAttribute('aria-hidden', 'true');
    el.replaceChildren(this.topMarginEl, ...this.hosts);
    // A new book starts from the top: the element can still hold the previous book's
    // offset here, and the scroll event that follows would read as the user moving.
    el.scrollTop = 0;
    this.knownTop = el.scrollTop;

    // IntersectionObserver is started AFTER the initial goTo() positions the view so
    // section 0 never races with restoring a saved position further in the book.
    this.io = new IntersectionObserver((entries) => {
      if (this.navigating) return;
      for (const e of entries) if (e.isIntersecting) this.materialize(Number(e.target.dataset.spine));
    }, { root: el, rootMargin: `${this.margin * 100}% 0px` });

    const scheduleSettle = () => {
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(onScrollSettled, 320);
    };
    const onScrollSettled = () => {
      this.settleTimer = 0;
      if (!this.hosts) return;
      // Never run heavy capture/evict/scrollTop adjustments while a finger is still touching the screen.
      if (this.touching) {
        scheduleSettle();
        return;
      }
      this.scrolling = false;
      this.sync();
      if (this.pendingPlaceholderScale) {
        this.pendingPlaceholderScale = false;
        this.rescaleUnmeasuredBelow(this.position?.spine ?? 0);
      }
      if (this.pendingAbove.size) {
        const queued = [...this.pendingAbove];
        this.pendingAbove.clear();
        for (const sp of queued) this.materialize(sp);
      }
      if (this.pendingResizeRestore) {
        this.pendingResizeRestore = false;
        this.restore();
      }
      this.evict();
    };
    this.onTouchStart = () => {
      this.touching = true;
      clearTimeout(this.settleTimer);
      this.settleTimer = 0;
    };
    this.onTouchEnd = () => {
      this.touching = false;
      if (this.scrolling) scheduleSettle();
    };
    this.onScroll = () => {
      if (this.navigating) return;
      if (Math.abs(this.el.scrollTop - this.knownTop) < 0.5) return;
      this.userMovedSinceGoTo = true;
      this.scrolling = true;
      this.exactAnchored = false;
      if (!this.scrollRaf) {
        this.scrollRaf = requestAnimationFrame(() => {
          this.scrollRaf = 0;
          if (!this.hosts || this.navigating) return;
          const now = performance.now();
          if (now - this.lastFastSyncAt >= 90) {
            this.lastFastSyncAt = now;
            this.syncFast();
          }
        });
      }
      if (!this.touching) scheduleSettle();
    };
    el.addEventListener('touchstart', this.onTouchStart, { passive: true });
    el.addEventListener('touchend', this.onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', this.onTouchEnd, { passive: true });
    el.addEventListener('scroll', this.onScroll, { passive: true });
    // Viewport resize: scale unmeasured placeholders and re-anchor only when width changes.
    // On phones, browser toolbars hiding/showing during scroll changes clientHeight without
    // changing width or wrapping; calling restore() there cancels momentum and jumps scrollTop.
    this.viewRO = new ResizeObserver(() => {
      const w = this.el.clientWidth;
      if (w && this.width && w !== this.width) {
        this.scalePlaceholders(this.width / w);
        this.line = 0;
        this.width = w;
        this.restore();
      } else if (w) {
        this.width = w;
      }
      this.ctx.onLayout?.();
    });
    this.viewRO.observe(el);
    // Live section resize (late image decode, font load) above or at the anchor: keep the anchor still.
    this.hostRO = new ResizeObserver((entries) => {
      if (this.navigating) return;
      const curSpine = this.position?.spine ?? 0;
      let aboveDelta = 0;
      let curChanged = false;
      for (const entry of entries) {
        const h = entry.target;
        if (!h.rp?.live) continue;
        const nextH = entry.borderBoxSize?.[0]?.blockSize ?? h.getBoundingClientRect().height;
        const prevH = h.rp.height;
        if (prevH !== null && Math.abs(nextH - prevH) >= 1) {
          const sp = Number(h.dataset.spine);
          if (sp < curSpine) aboveDelta += (nextH - prevH);
          else if (sp === curSpine) curChanged = true;
          h.rp.height = nextH;
        }
      }
      // Never write scrollTop while actively scrolling/touching — it cancels native momentum scrolling.
      if (this.scrolling || this.touching) {
        if (Math.abs(aboveDelta) >= 1 || curChanged) this.pendingResizeRestore = true;
        return;
      }
      if (Math.abs(aboveDelta) >= 1) {
        this.el.scrollTop += aboveDelta;
        this.knownTop = this.el.scrollTop;
        this.stats.corrections++;
      }
      if (curChanged) {
        if (this.userMovedSinceGoTo) this.sync();
        this.restore();
      }
    });
  }

  startObserver() {
    if (this.ioStarted || !this.hosts) return;
    this.ioStarted = true;
    for (const h of this.hosts) this.io.observe(h);
  }

  rescaleUnmeasuredBelow(curSpine) {
    if (!this.hosts || this.measured.count <= 0) return;
    let scaled = false;
    for (const [j, x] of this.hosts.entries()) {
      if (j > curSpine && x.rp.height === null && !x.rp.live) {
        x.style.height = `${Math.max(40, this.weights[j] * this.pxPerUnit)}px`;
        scaled = true;
      }
    }
    if (scaled) this.ctx.onLayout?.();
  }

  padYPx() {
    const rawMv = Number(this.ctx.style.marginV ?? 10);
    const mvPct = (rawMv > 30 || rawMv < 10) ? 10 : rawMv;
    const base = Math.round((window.innerHeight * (mvPct / 2)) / 100);
    const safeTop = safeInsets().top;
    return Math.max(base, safeTop > 0 ? Math.ceil(safeTop) : 0);
  }

  /** The reading edge: the view's top plus the vertical margin area kept clear for page chrome. */
  get top() { return this.el.getBoundingClientRect().top + this.el.clientTop + this.padYPx() + 6; }

  get atEnd() {
    if (!this.hosts?.length) return false;
    const vh = this.el.clientHeight;
    const sh = this.el.scrollHeight;
    const st = this.el.scrollTop;
    const canScroll = sh > vh + 10;
    // Fast path: nowhere near the bottom of the book (avoids getBoundingClientRect + binary search).
    if (canScroll && st + vh < sh - Math.max(40, vh)) return false;
    const isBottom = canScroll && (st + vh >= sh - 25);
    if (isBottom) return true;
    const lastIndex = this.hosts.length - 1;
    const lastHost = this.hosts[lastIndex];
    if (!lastHost) return false;
    const r = lastHost.getBoundingClientRect();
    const viewBottom = this.el.getBoundingClientRect().bottom - this.padYPx();
    return (this.hostAtTop() === lastIndex) && (r.bottom <= viewBottom + 25);
  }

  hostAtTop() {
    const top = this.top + 1;
    let lo = 0, hi = this.hosts.length - 1, hit = hi;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.hosts[mid].getBoundingClientRect().bottom > top) { hit = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return hit;
  }

  /** Lightweight per-frame position update while scrolling (zero getComputedStyle / Range layout reads). */
  syncFast() {
    if (this.el.scrollTop === this.knownTop) return;
    if (this.el.scrollTop <= 1) {
      this.position = { ...START };
    } else {
      const i = this.hostAtTop();
      const host = this.hosts[i];
      const edge = this.top + 1;
      const r = host.getBoundingClientRect();
      const isEnd = (i === this.hosts.length - 1) && this.atEnd;
      const frac = isEnd ? 1 : (r.height ? clamp01((edge - r.top) / r.height) : 0);
      this.position = { spine: i, path: null, offset: 0, frac };
    }
    this.knownTop = this.el.scrollTop;
    this.exactAnchored = false;
    this.ctx.emit(this.position);
  }

  /** Re-capture the exact DOM anchor if the user scrolled since we last captured. Call before any layout change. */
  sync() {
    if (this.navigating) return;
    if (Math.abs(this.el.scrollTop - this.knownTop) < 0.5 && this.exactAnchored) return;
    this.position = this.capture();
    this.knownTop = this.el.scrollTop;
    this.exactAnchored = true;
    this.ctx.emit(this.position);
  }

  capture() {
    if (this.el.scrollTop <= 1) return { ...START };
    const i = this.hostAtTop();
    const host = this.hosts[i];
    const edge = this.top + 1;
    const r = host.getBoundingClientRect();
    const isEnd = (i === this.hosts.length - 1) && this.atEnd;
    const frac = isEnd ? 1 : (r.height ? clamp01((edge - r.top) / r.height) : 0);
    const root = host.shadowRoot.firstElementChild;
    if (!host.rp.live || !root) return { spine: i, path: null, offset: 0, frac }; // fast fling over a placeholder
    // The edge is in space the section adds above or below its text (book margins):
    // no character is there, so hold the place by fraction. Anchoring to the nearest
    // character would snap the view to it on the next restore (a jump while scrolling).
    const rr = root.getBoundingClientRect();
    if (rr.bottom <= edge || rr.top > edge) return { spine: i, path: null, offset: 0, frac };
    const pos = { spine: i, ...capture(root, edge, (b) => b.bottom), frac };
    const c = locate(root, pos);
    // Sanity check: if locate() lands far from the reading edge (e.g. unusual float/table layout),
    // keep the reliable chapter fraction instead of an anchor that would jump on restore.
    if (!c || (!c.width && !c.height) || Math.abs(c.top - edge) > Math.max(220, this.el.clientHeight * 0.6)) {
      this.line = 0;
      return { spine: i, path: null, offset: 0, frac };
    }
    this.line = c.height ? Math.max(-50, Math.min(1, (edge - 1 - c.top) / c.height)) : 0;
    return pos;
  }

  /** Scroll so this.position sits at the top edge again. */
  restore() {
    const pos = this.position;
    const host = this.hosts?.[pos.spine];
    if (!host) return;
    if (pos.spine === 0 && (pos.frac ?? 0) <= 0 && (!pos.path || (pos.path.length === 0 && !pos.offset && !(pos.inner > 0)))) {
      if (this.el.scrollTop !== 0) { this.el.scrollTop = 0; this.stats.corrections++; }
      this.knownTop = this.el.scrollTop;
      this.exactAnchored = true;
      return;
    }
    const root = host.shadowRoot.firstElementChild;
    let y;
    if (host.rp.live && root && pos.path && (pos.path.length > 0 || pos.offset > 0 || (pos.inner ?? 0) > 0)) {
      const r = locate(root, pos);
      if (r && (r.width || r.height)) y = r.top + this.line * r.height;
    }
    if (y === undefined) {
      const r = host.getBoundingClientRect();
      y = r.top + (pos.frac ?? 0) * r.height;
    }
    const delta = y - this.top;
    if (Math.abs(delta) >= 0.5) { this.el.scrollTop += delta; this.stats.corrections++; }
    this.knownTop = this.el.scrollTop;
    this.exactAnchored = !!pos.path;
  }

  load(i) { return this.ctx.load(i); }

  roots() { return this.hosts.filter((h) => h.rp.live).map((h) => h.shadowRoot.firstElementChild).filter(Boolean); }

  materialize(i, { duringGoTo = false } = {}) {
    const host = this.hosts?.[i];
    if (!host || host.rp.live || host.rp.loading) return host?.rp.loading;
    host.rp.loading = (async () => {
      const { wrap, sheets } = await this.load(i);
      if (!this.hosts) return; // destroyed meanwhile
      // If a section strictly above the viewport finishes loading while the user is actively
      // scrolling/touching, defer mounting it so we never mutate scrollTop and kill momentum.
      if (!duringGoTo && !this.navigating && (this.scrolling || this.touching)) {
        const curSpineNow = this.hostAtTop();
        if (i < curSpineNow) {
          host.rp.loading = null;
          this.pendingAbove.add(i);
          return;
        }
      }
      const curSpine = duringGoTo ? i : this.hostAtTop();
      const prevHeight = host.getBoundingClientRect().height;
      if (!duringGoTo && !this.navigating && i === curSpine && !this.scrolling && !this.touching) this.sync();
      host.shadowRoot.adoptedStyleSheets = [...sheets, ...this.ctx.sheets];
      host.shadowRoot.replaceChildren(wrap.cloneNode(true));
      markJustify(host.shadowRoot.firstElementChild);
      host.style.height = '';
      host.rp.live = true;
      host.rp.loading = null;
      this.ctx.onSection?.(i, host.shadowRoot.firstElementChild);
      this.stats.materialized++;
      const h = host.getBoundingClientRect().height;
      if (host.rp.height === null) {
        this.measured.px += h;
        this.measured.weight += Math.max(1, this.weights[i]);
        this.pxPerUnit = this.measured.px / this.measured.weight;
        this.measured.count++;
        if (this.scrolling || this.touching) {
          this.pendingPlaceholderScale = true;
        } else {
          this.rescaleUnmeasuredBelow(curSpine);
        }
      }
      host.rp.height = h;
      this.hostRO.observe(host);
      if (!duringGoTo && !this.navigating) {
        if (i < curSpine) {
          if (!this.userMovedSinceGoTo && this.exactAnchored) {
            // Re-pin the exact restored anchor while the reader has not scrolled yet.
            this.restore();
          } else {
            const delta = h - prevHeight;
            if (Math.abs(delta) >= 0.5) {
              this.el.scrollTop += delta;
              this.knownTop = this.el.scrollTop;
              this.stats.corrections++;
            }
          }
        } else if (i === curSpine && !this.scrolling && !this.touching) {
          this.restore();
        }
        // The anchor was captured over this section's placeholder (coarse frac):
        // pin it to the character now at the top, or a restyle would drift.
        if (i === this.position?.spine && !this.position.path && !this.scrolling && !this.touching) {
          this.position = this.capture();
          this.knownTop = this.el.scrollTop;
          this.exactAnchored = true;
          this.ctx.emit(this.position);
        }
      }
      this.stats.maxLive = Math.max(this.stats.maxLive, this.hosts.filter((x) => x.rp.live).length);
    })();
    return host.rp.loading;
  }

  /** Drop far-away sections back to placeholders of their measured height. */
  evict() {
    const vh = this.el.clientHeight;
    const top = this.top;
    for (const host of this.hosts) {
      if (!host.rp.live) continue;
      const r = host.getBoundingClientRect();
      if (r.bottom < top - this.keep * vh || r.top > top + (this.keep + 1) * vh) {
        this.hostRO.unobserve(host);
        host.style.height = `${r.height}px`;
        host.rp.height = r.height;
        host.shadowRoot.replaceChildren();
        host.rp.live = false;
        this.stats.evicted++;
      }
    }
  }

  scalePlaceholders(ratio) {
    for (const h of this.hosts) {
      if (!h.rp.live) h.style.height = `${Math.max(40, parseFloat(h.style.height) * ratio)}px`;
    }
    this.pxPerUnit *= ratio;
  }

  bookWeights() { return this.weights; }

  get bookProgress() {
    if (!this.hosts?.length) return 0;
    if (this.atEnd) return 1;
    if (this.el.scrollTop <= 1) return 0;
    return progressOf(this.position, this.weights);
  }

  async goToProgress(f) {
    if (!this.hosts?.length) return;
    const frac = clamp01(f);
    if (frac <= 0) {
      await this.goTo(START);
      if (!this.hosts) return;
      this.el.scrollTop = 0;
      this.position = { ...START };
      this.knownTop = this.el.scrollTop;
      this.exactAnchored = true;
      this.ctx.emit(this.position);
      return;
    }
    if (frac >= 0.9995) {
      const last = this.hosts.length - 1;
      await this.materialize(last, { duringGoTo: true });
      if (!this.hosts) return;
      this.el.scrollTop = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
      this.position = { ...this.capture(), spine: last, path: null, offset: 0, frac: 1 };
      this.knownTop = this.el.scrollTop;
      this.exactAnchored = true;
      this.startObserver();
      this.ctx.emit(this.position);
      return;
    }
    const target = atProgress(frac, this.weights);
    await this.goTo(target);
  }

  async goTo(pos) {
    cancelAnimationFrame(this.scrollRaf);
    this.scrollRaf = 0;
    clearTimeout(this.settleTimer);
    this.settleTimer = 0;
    this.scrolling = false;
    this.pendingAbove.clear();
    this.pendingPlaceholderScale = false;
    this.pendingResizeRestore = false;
    this.navigating = true;
    this.userMovedSinceGoTo = false;
    let target = { ...pos };
    this.position = target;
    this.line = 0;
    this.knownTop = this.el.scrollTop;
    this.exactAnchored = true;
    try {
      await this.materialize(target.spine, { duringGoTo: true });
      if (!this.hosts) return;
      const root = this.hosts[target.spine].shadowRoot.firstElementChild;
      if (target.id && root) target = resolveId(root, target);
      this.position = target;
      this.restore();
      // Let layout/styles/safe-area settle on the first paint frame, then re-pin exact anchor.
      await frame();
      if (!this.hosts) return;
      if (!this.userMovedSinceGoTo) this.restore();
      // A coarse target (progress jump, saved from a placeholder) becomes precise once laid out.
      if (!this.position.path && root) {
        const cap = this.capture();
        if (cap.spine === target.spine) {
          this.position = { ...cap, frac: cap.frac ?? target.frac ?? 0 };
        }
      }
      this.knownTop = this.el.scrollTop;
      this.exactAnchored = true;
    } finally {
      this.navigating = false;
    }
    if (!this.hosts) return;
    this.ctx.emit(this.position);
    // Start lazy observation AFTER restoring position so earlier chapters never hijack the initial scroll.
    this.startObserver();
    // Re-pin once web fonts finish loading if the user has not scrolled yet.
    document.fonts?.ready?.then(() => {
      if (this.hosts && !this.userMovedSinceGoTo && !this.scrolling && !this.touching && !this.navigating) {
        this.restore();
      }
    });
    // Preload immediate neighbors smoothly so scrolling up or down right away has zero stall.
    if (target.spine + 1 < this.hosts.length) this.materialize(target.spine + 1);
    if (target.spine - 1 >= 0) this.materialize(target.spine - 1);
    this.startBackgroundPagination();
  }

  /** Style changed (font, line height, margin): layout moves, the anchor does not. */
  restyle(ratio) {
    this.sync();
    this.line = 0; // lines rewrap: show the anchor's line whole at the edge
    if (ratio !== 1) this.scalePlaceholders(ratio);
    this.restore();
    this.startBackgroundPagination(true);
  }

  /** Page numbers in scroll mode: [cur, cur, total, isBookWide] */
  get folio() {
    if (!this.hosts || !this.book?.spine?.length) return [1, 1, 1, true];
    const n = this.book.spine.length;
    if (this.book.tocPages) {
      const cur = Math.min(n, Math.max(1, this.hostAtTop() + 1));
      return [cur, cur, n, true];
    }
    const pageH = Math.max(100, this.el.clientHeight - (this.ctx.inset || 0));
    const scrollH = Math.max(pageH, this.el.scrollHeight);
    const maxScroll = Math.max(1, scrollH - this.el.clientHeight);
    const total = Math.max(1, Math.ceil(scrollH / pageH));
    if (total <= 1) return [1, 1, 1, true];
    const frac = Math.min(1, Math.max(0, this.el.scrollTop / maxScroll));
    const cur = Math.min(total, Math.max(1, Math.round(frac * (total - 1)) + 1));
    return [cur, cur, total, true];
  }

  async next() {
    const delta = (this.el.clientHeight - this.ctx.inset) * 0.85;
    this.el.scrollBy({ top: delta, behavior: 'smooth' });
    await frame();
    this.sync();
  }
  async prev() {
    const delta = -(this.el.clientHeight - this.ctx.inset) * 0.85;
    this.el.scrollBy({ top: delta, behavior: 'smooth' });
    await frame();
    this.sync();
  }

  scrollLayoutCacheKey() {
    const s = this.ctx.style;
    const w = Math.round(this.width || this.el.clientWidth || window.innerWidth);
    const h = Math.round(this.el.clientHeight || window.innerHeight);
    return `scroll|${w}|${h}|${s.fontSize}|${s.lineHeight}|${s.fontFamily}|${s.letterSpacing}|${s.wordSpacing}|${s.fontWeight}|${s.justify}|${s.marginH}|${s.marginV}|${s.maxWidth}|${s.forceColors}`;
  }

  stopBackgroundPagination() {
    this.paginationToken++;
    this.paginating = false;
    if (this.measureEl) {
      this.measureEl.remove();
      this.measureEl = null;
    }
  }

  applyMeasuredHeights(heights) {
    if (!this.hosts || !Array.isArray(heights) || heights.length !== this.hosts.length) return;
    const curSpine = this.position?.spine ?? this.hostAtTop();
    let deltaAbove = 0;
    for (let i = 0; i < this.hosts.length; i++) {
      const h = this.hosts[i];
      if (h.rp.live) continue;
      const nextH = Math.max(40, Math.round(Number(heights[i]) || 40));
      const prevH = h.offsetHeight || parseFloat(h.style.height) || nextH;
      h.rp.height = nextH;
      h.style.height = `${nextH}px`;
      if (i < curSpine) deltaAbove += nextH - prevH;
    }
    if (deltaAbove) {
      this.el.scrollTop = Math.max(0, this.el.scrollTop + deltaAbove);
      this.knownTop = this.el.scrollTop;
    }
  }

  startBackgroundPagination(force = false) {
    const n = this.hosts?.length || 0;
    if (this.book?.tocPages || this.book?.fixedLayout || n <= 1) {
      this.paginating = false;
      return;
    }
    const key = this.scrollLayoutCacheKey();
    if (!force && key === this.scrollLayoutKey && !this.paginating) return;
    this.stopBackgroundPagination();
    this.scrollLayoutKey = key;
    const token = this.paginationToken;

    const cached = this.ctx.getPageMap?.(key);
    if (Array.isArray(cached) && cached.length === n) {
      this.applyMeasuredHeights(cached);
      this.paginating = false;
      this.ctx.onLayout?.();
      return;
    }

    this.paginating = true;
    this.ctx.onLayout?.();

    const w = Math.max(200, Math.round(this.el.clientWidth || this.width || window.innerWidth));
    const measureWrap = document.createElement('div');
    measureWrap.className = 'rp-scroll-view';
    measureWrap.setAttribute('aria-hidden', 'true');
    measureWrap.style.cssText = `position:fixed;left:0;top:0;z-index:-1;width:${w}px;height:auto;visibility:hidden;opacity:0;pointer-events:none;overflow:hidden;`;
    for (const prop of ['--rp-font-size', '--rp-line-height', '--rp-margin', '--rp-margin-x', '--rp-pad-y', '--rp-max-width']) {
      const val = this.el.style.getPropertyValue(prop);
      if (val) measureWrap.style.setProperty(prop, val);
    }
    const mHost = document.createElement('section');
    mHost.className = 'rp-section';
    mHost.attachShadow({ mode: 'open' });
    measureWrap.appendChild(mHost);
    (this.el.parentElement || document.body).appendChild(measureWrap);
    this.measureEl = measureWrap;

    (async () => {
      const heights = new Array(n);
      try {
        for (let i = 0; i < n; i++) {
          if (token !== this.paginationToken || !this.hosts) return;
          const existing = this.hosts[i];
          if (existing?.rp?.live && existing.offsetHeight > 0) {
            heights[i] = Math.max(40, Math.round(existing.offsetHeight));
            continue;
          }
          await new Promise((r) => setTimeout(r, 0));
          if (token !== this.paginationToken || !this.hosts) return;
          const loaded = await this.ctx.load(i);
          if (token !== this.paginationToken || !this.hosts) return;
          mHost.shadowRoot.adoptedStyleSheets = [...loaded.sheets, ...this.ctx.sheets];
          mHost.shadowRoot.replaceChildren(loaded.wrap.cloneNode(true));
          markJustify(mHost.shadowRoot.firstElementChild);
          void mHost.offsetHeight;
          heights[i] = Math.max(40, Math.round(mHost.getBoundingClientRect().height || mHost.offsetHeight || 40));
          mHost.shadowRoot.replaceChildren();
        }
        if (token !== this.paginationToken || !this.hosts) return;
        if (this.measureEl === measureWrap) {
          measureWrap.remove();
          this.measureEl = null;
        }
        this.applyMeasuredHeights(heights);
        this.paginating = false;
        this.ctx.setPageMap?.(key, heights);
        this.ctx.onLayout?.();
      } catch {
        if (token === this.paginationToken) {
          this.paginating = false;
          if (this.measureEl === measureWrap) {
            measureWrap.remove();
            this.measureEl = null;
          }
          this.ctx.onLayout?.();
        }
      }
    })();
  }

  destroy() {
    this.stopBackgroundPagination();
    cancelAnimationFrame(this.scrollRaf);
    clearTimeout(this.settleTimer);
    this.pendingAbove.clear();
    this.io.disconnect();
    this.viewRO.disconnect();
    this.hostRO.disconnect();
    this.el.removeEventListener('touchstart', this.onTouchStart);
    this.el.removeEventListener('touchend', this.onTouchEnd);
    this.el.removeEventListener('touchcancel', this.onTouchEnd);
    this.el.removeEventListener('scroll', this.onScroll);
    this.el.classList.remove('rp-scroll-view');
    this.el.replaceChildren();
    this.el.scrollTop = 0;
    this.topMarginEl = null;
    this.hosts = null;
  }
}

// ---------------------------------------------------------------------------
// Paginated: one section at a time, laid out in viewport-sized CSS columns;
// a page turn moves the section left by one page width (a transform, not a
// scroll: the view could not scroll the last page fully into place, because the
// columns' overflow ends at the last column, a margin short of the page). The
// anchor is mapped to a page through a flow coordinate: column * columnHeight + y.
//
// Spreads (src/core/spread.js): `span` columns per screen, each `cw` wide; a turn
// moves a whole spread, and spreads always pair columns 0-1, 2-3, ... (`page` is the
// spread's first column). Right-to-left books run their columns right to left (`rev`),
// so a spread's first page is on the right. Books of one page per section (comics,
// fixed layout) pair sections instead (`pair`): sections 2k and 2k+1 side by side, each
// in its own host; a section that needs more than one page turns pairing off for the book.

class PagedView {
  constructor(el, book, ctx) {
    Object.assign(this, { el, book, ctx });
    this.position = { ...START };
    this.spine = -1;
    this.page = 0;
    this.pages = 1;
    this.span = 1;
    this.imagePages = book.format === 'cbz' || !!book.fixedLayout;
    this.noPair = false;
    this.spinePages = new Map();
    this.layoutCacheKey = '';
    this.paginating = false;
    this.paginationDone = false;
    this.paginationToken = 0;
    this.measureEl = null;
    el.classList.add('rp-paged-view');
    this.host = this.makeHost();
    this.host2 = null; // pair mode: the spread's second section
    el.replaceChildren(this.host);
    this.ro = new ResizeObserver(() => {
      const dpr = devicePixelRatio || 1;
      const w = Math.round(this.el.getBoundingClientRect().width * dpr) / dpr;
      const h = this.el.clientHeight;
      if (w === this.pw && h === this.ph) return;
      this.relayout();
    });
    this.ro.observe(el);
    // overflow:hidden is still programmatically scrollable (focus, selection): pin it.
    this.onScroll = () => {
      if (this.el.scrollLeft) this.el.scrollLeft = 0;
      if (this.el.scrollTop) this.el.scrollTop = 0;
    };
    el.addEventListener('scroll', this.onScroll, { passive: true });
  }

  makeHost() {
    const host = document.createElement('section');
    host.className = 'rp-section rp-paged';
    host.attachShadow({ mode: 'open' });
    // Late image loads change the column count: re-anchor.
    host.shadowRoot.addEventListener('load', () => this.relayout(), true);
    return host;
  }

  get root() { return this.host?.shadowRoot.firstElementChild; }

  /** Hosts on screen, in reading order. */
  panes() { return [this.host, this.host2].filter(Boolean); }

  roots() { return this.sections().map(([, r]) => r); }

  sections() { return this.panes().flatMap((h) => (h.shadowRoot.firstElementChild ? [[Number(h.dataset.spine), h.shadowRoot.firstElementChild]] : [])); }

  /** Page geometry from the view's size and the style (no content needed). */
  measure() {
    const s = this.ctx.style;
    // The page step is the view's real width in whole device pixels (clientWidth rounds
    // to CSS px: at a fractional width every page would sit a fraction further over).
    const dpr = devicePixelRatio || 1;
    const width = Math.round(this.el.getBoundingClientRect().width * dpr) / dpr;
    const rawMh = Number(s.marginH ?? 20);
    const mhPct = (!Number.isFinite(rawMh) || rawMh > 60 || rawMh < 10) ? 20 : rawMh;
    const sidePx = Math.round(((width || window.innerWidth) * (mhPct / 2)) / 100);
    // A book of single-page sections that cannot pair shows them one per screen in Auto.
    const auto = String(s.spread ?? 'auto') === 'auto';
    const g = pageGeometry(width, this.imagePages && this.noPair && auto ? { ...s, marginH: sidePx, margin: sidePx, spread: '1' } : { ...s, marginH: sidePx, margin: sidePx });
    const off = 0;
    const pw = width;
    const ph = this.el.clientHeight;
    const rawMv = Number(s.marginV ?? 10);
    const mvPct = (!Number.isFinite(rawMv) || rawMv > 30 || rawMv < 10) ? 10 : rawMv;
    const safe = safeInsets();
    const basePadY = Math.round(((ph || window.innerHeight) * (mvPct / 2)) / 100);
    const padY = Math.max(
      basePadY,
      safe.top > 0 ? Math.ceil(safe.top) + 4 : 0,
    );
    const padYBottom = Math.max(
      basePadY,
      38 + Math.ceil(safe.bottom),
    );
    const cw = pw / g.span;
    const mBase = Math.round((cw * (mhPct / 2)) / 100);
    const m = Math.max(mBase, Math.ceil(Math.max(safe.left, safe.right)));
    Object.assign(this, {
      span: g.span, off, m, pw, ph, padY, padYBottom, colH: Math.max(80, ph - padY - padYBottom), cw,
      pair: g.span === 2 && this.imagePages && !this.noPair,
      rev: g.span === 2 && this.book.dir === 'rtl',
    });
  }

  layout() {
    this.measure();
    const { el, pw, cw, ph, m, padY, padYBottom, span, pair, rev, off } = this;
    el.classList.toggle('rp-spread', span === 2);
    el.classList.toggle('rp-pair', pair);
    // The outer blank of a centred spread: a border is outside the overflow clip.
    el.style.borderLeft = el.style.borderRight = off ? `${off}px solid transparent` : '';
    el.style.direction = rev ? 'rtl' : 'ltr';
    el.style.setProperty('--rp-pad-y', `${padY}px`);
    el.parentElement?.style.setProperty('--rp-pad-y', `${padY}px`);
    el.style.setProperty('--rp-margin-x', `${m}px`);
    for (const h of this.panes()) {
      h.classList.toggle('rp-rev', rev && !pair);
      for (const [k, v] of [['--rp-pw', `${pair ? cw : pw}px`], ['--rp-ph', `${ph}px`], ['--rp-m', `${m}px`], ['--rp-pad-y', `${padY}px`], ['--rp-pad-y-bottom', `${padYBottom}px`], ['--rp-span', pair ? 1 : span]]) h.style.setProperty(k, String(v));
      h.style.transform = '';
    }
    const count = (w) => Math.max(1, Math.ceil((w - 1) / cw));
    this.pages = !this.root ? 1 : pair ? 1 : count(el.scrollWidth);
    this.overflow = pair && this.panes().some((h) => h.shadowRoot.firstElementChild && count(h.scrollWidth) > 1);
    const s = this.ctx.style;
    const key = `${span}|${pair}|${Math.round(cw)}|${Math.round(this.colH)}|${m}|${padY}|${padYBottom}|${s.fontSize}|${s.lineHeight}|${s.fontFamily}|${s.letterSpacing}|${s.wordSpacing}|${s.fontWeight}|${s.justify}|${s.maxWidth}|${s.forceColors}`;
    const keyChanged = key !== this.layoutCacheKey;
    if (keyChanged) {
      this.spinePages.clear();
      this.layoutCacheKey = key;
    }
    if (!pair && this.root && Number.isInteger(this.spine) && this.spine >= 0) {
      this.spinePages.set(this.spine, Math.max(1, this.pages || 1));
    }
    if (keyChanged) {
      this.startBackgroundPagination(key);
    }
    this.place();
  }

  stopBackgroundPagination() {
    this.paginationToken++;
    this.paginating = false;
    if (this.measureEl) {
      this.measureEl.remove();
      this.measureEl = null;
    }
  }

  startBackgroundPagination(key) {
    this.stopBackgroundPagination();
    const token = this.paginationToken;
    const spine = this.book?.spine || [];
    const n = spine.length;
    if (this.pair || this.book?.tocPages || this.imagePages || n <= 1) {
      this.paginating = false;
      this.paginationDone = true;
      return;
    }
    const cached = this.ctx.getPageMap?.(key);
    if (Array.isArray(cached) && cached.length === n) {
      for (let i = 0; i < n; i++) {
        if (!this.spinePages.has(i)) this.spinePages.set(i, Math.max(1, Number(cached[i]) || 1));
      }
      this.paginating = false;
      this.paginationDone = true;
      this.ctx.onLayout?.();
      return;
    }
    this.paginating = true;
    this.paginationDone = false;
    this.ctx.onLayout?.();

    const { pw, ph, cw, m, padY, padYBottom, span, rev } = this;
    const measureWrap = document.createElement('div');
    measureWrap.className = 'rp-paged-view';
    if (span === 2) measureWrap.classList.add('rp-spread');
    measureWrap.setAttribute('aria-hidden', 'true');
    measureWrap.style.cssText = `position:fixed;left:0;top:0;z-index:-1;width:${pw}px;height:${ph}px;visibility:hidden;opacity:0;pointer-events:none;overflow:hidden;direction:${rev ? 'rtl' : 'ltr'};`;
    for (const prop of ['--rp-font-size', '--rp-line-height', '--rp-margin', '--rp-margin-x', '--rp-pad-y', '--rp-max-width']) {
      const val = this.el.style.getPropertyValue(prop);
      if (val) measureWrap.style.setProperty(prop, val);
    }
    const mHost = document.createElement('section');
    mHost.className = 'rp-section rp-paged';
    if (rev) mHost.classList.add('rp-rev');
    mHost.attachShadow({ mode: 'open' });
    for (const [k, v] of [['--rp-pw', `${pw}px`], ['--rp-ph', `${ph}px`], ['--rp-m', `${m}px`], ['--rp-pad-y', `${padY}px`], ['--rp-pad-y-bottom', `${padYBottom}px`], ['--rp-span', span]]) {
      mHost.style.setProperty(k, String(v));
    }
    measureWrap.appendChild(mHost);
    (this.el.parentElement || document.body).appendChild(measureWrap);
    this.measureEl = measureWrap;

    (async () => {
      try {
        for (let i = 0; i < n; i++) {
          if (token !== this.paginationToken || !this.host) return;
          if (this.spinePages.has(i)) continue;
          await new Promise((r) => setTimeout(r, 0));
          if (token !== this.paginationToken || !this.host) return;
          const loaded = await this.ctx.load(i);
          if (token !== this.paginationToken || !this.host) return;
          this.fill(mHost, i, loaded);
          void measureWrap.offsetWidth;
          const pg = Math.max(1, Math.ceil((measureWrap.scrollWidth - 1) / cw));
          this.spinePages.set(i, pg);
          mHost.shadowRoot.replaceChildren();
        }
        if (token !== this.paginationToken || !this.host) return;
        const counts = Array.from({ length: n }, (_, i) => this.spinePages.get(i) ?? 1);
        this.paginating = false;
        this.paginationDone = true;
        if (this.measureEl === measureWrap) {
          measureWrap.remove();
          this.measureEl = null;
        }
        this.ctx.setPageMap?.(key, counts);
        this.ctx.onLayout?.();
      } catch {
        if (token === this.paginationToken) {
          this.paginating = false;
          if (this.measureEl === measureWrap) {
            measureWrap.remove();
            this.measureEl = null;
          }
          this.ctx.onLayout?.();
        }
      }
    })();
  }

  place() {
    const x = this.pair ? 0 : this.page * this.cw * (this.rev ? 1 : -1);
    this.host.style.transform = x ? `translateX(${x}px)` : '';
    if (this.el.scrollLeft) this.el.scrollLeft = 0;
  }

  /** Left edge of spread slot j (0 = the spread's first page), from the left of the pages. */
  slotLeft(j) { return (this.rev ? this.span - 1 - j : j) * this.cw; }

  /** Column index of a client rect (by its x) on the current layout. */
  colOf(x) {
    const b = this.root.getBoundingClientRect();
    return Math.floor((this.rev ? b.right - x : x - b.left) / this.cw);
  }

  key() {
    const b = this.root.getBoundingClientRect();
    const y0 = b.top + this.padY;
    const { cw, colH } = this;
    return this.rev
      ? (r) => Math.floor((b.right - r.left - 1) / cw) * colH + Math.min(colH, Math.max(1, r.bottom - y0))
      : (r) => Math.floor((r.right - 1 - b.left) / cw) * colH + Math.min(colH, Math.max(1, r.bottom - y0));
  }

  setPage(p) {
    this.page = spreadStart(Math.min(Math.max(0, p), this.pages - 1), this.span);
    this.place();
  }

  fill(host, spine, { wrap, sheets }) {
    host.dataset.spine = spine;
    host.shadowRoot.adoptedStyleSheets = [...sheets, ...this.ctx.sheets];
    host.shadowRoot.replaceChildren(wrap.cloneNode(true));
    markJustify(host.shadowRoot.firstElementChild);
  }

  /** Lay out the section holding `spine` (in pair mode: its pair). */
  async show(spine) {
    this.measure();
    const base = this.pair ? spine - (spine % 2) : spine;
    const key = `${this.pair ? 'p' : ''}${base}`;
    if (key === this.shown && this.root) return;
    const second = this.pair && base + 1 < this.book.spine.length ? base + 1 : -1;
    const [a, b] = await Promise.all([this.ctx.load(base), second >= 0 ? this.ctx.load(second) : null]);
    if (!this.host) return;
    this.fill(this.host, base, a);
    if (b) {
      this.host2 ??= this.makeHost();
      this.fill(this.host2, second, b);
      this.host.after(this.host2);
    } else { this.host2?.remove(); this.host2 = null; }
    this.spine = base;
    this.shown = key;
    for (const [i, r] of this.sections()) this.ctx.onSection?.(i, r);
    this.page = 0;
    this.layout();
    if (this.overflow) { this.noPair = true; await this.show(spine); }
  }

  pageOf(pos) {
    if (!this.root || this.pair) return 0;
    if (!pos.path) return Math.min(this.pages - 1, Math.floor(clamp01(pos.frac ?? 0) * this.pages));
    const r = locate(this.root, pos);
    if (!r.width && !r.height) return Math.min(this.pages - 1, Math.floor(clamp01(pos.frac ?? 0) * this.pages));
    return this.colOf(this.rev ? r.right - 1 : r.left + 1);
  }

  captureAt() {
    const c = capture(this.root, this.page * this.colH, this.key());
    const atEnd = this.atEnd;
    const spine = atEnd ? this.book.spine.length - 1 : this.spine;
    return { spine, ...c, frac: atEnd ? 1 : this.page / this.pages };
  }

  async relayout() {
    if (!this.root) return;
    const prevSpan = this.span;
    const prevPage = this.page;
    const prevPages = this.pages;
    const before = `${this.span} ${this.page} ${this.pages}`;
    this.measure();
    const spine = this.position.spine;
    // Pairing came or went (resize, setting), or a section turned out too long to pair.
    if (`${this.pair ? 'p' : ''}${this.pair ? spine - (spine % 2) : this.spine}` !== this.shown) await this.show(spine);
    else {
      this.layout();
      if (this.overflow) { this.noPair = true; await this.show(spine); }
    }
    if (!this.host) return;
    const sameGrid = this.span === prevSpan && this.pages === prevPages && this.spine === spine && !this.overflow;
    this.setPage(sameGrid ? prevPage : this.pageOf(this.position));
    if (`${this.span} ${this.page} ${this.pages}` !== before) {
      this.position = this.captureAt();
      this.ctx.emit(this.position);
      this.ctx.onLayout?.();
    }
  }

  async goTo(pos) {
    this.position = pos;
    await this.show(pos.spine);
    if (!this.host) return;
    this.layout();
    if (pos.id) {
      const root = new Map(this.sections()).get(pos.spine) ?? this.root;
      this.position = resolveId(root, pos);
    }
    this.setPage(this.pageOf(this.position));
    if (!this.position.path || this.atEnd) this.position = this.captureAt();
    this.ctx.emit(this.position);
  }

  restyle() { return this.relayout(); }

  get atStart() { return this.spine <= 0 && this.page <= 0; }
  get atEnd() { return this.page + this.span >= this.pages && this.spine + (this.pair ? 2 : 1) >= this.book.spine.length; }

  /** Per-section and total page counts across the whole book for the current paged layout. */
  bookLayout() {
    const spine = this.book?.spine || [];
    const n = spine.length;
    if (!n) return { counts: [], starts: [], total: 1 };
    if (this.pair || this.book.tocPages || this.imagePages) {
      const counts = spine.map(() => 1);
      const starts = spine.map((_, i) => i);
      return { counts, starts, total: n };
    }
    const s = this.ctx.style;
    const fs = Number(s.fontSize ?? 18);
    const lh = Number(s.lineHeight ?? 1.4);
    const textW = Math.max(80, (this.cw || window.innerWidth) - 2 * (this.m || 24));
    const textH = Math.max(80, this.colH || window.innerHeight * 0.8);
    const ls = 1 + Number(s.letterSpacing ?? 0);
    const ws = 1 + Number(s.wordSpacing ?? 0) * 0.25;
    const linesPerCol = Math.max(1, textH / (fs * lh));
    const charsPerLine = Math.max(10, textW / (fs * 0.52 * ls * ws));
    const geomCharsPerPage = Math.max(200, linesPerCol * charsPerLine * 0.88);
    const metrics = this.book._spineMetrics?.length === n ? this.book._spineMetrics : null;

    let obsChars = 0;
    let obsPages = 0;
    for (const [sp, pg] of this.spinePages) {
      const m = metrics?.[sp];
      const ch = m ? m.chars : Math.round((spine[sp]?.size ?? 0) * 0.62);
      if (!m?.imageOnly && ch >= 350 && pg >= 2) {
        obsChars += ch;
        obsPages += pg;
      }
    }
    const charsPerPage = obsPages > 0
      ? Math.min(geomCharsPerPage * 2.5, Math.max(geomCharsPerPage * 0.35, obsChars / obsPages))
      : geomCharsPerPage;

    const counts = new Array(n);
    const starts = new Array(n);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      starts[i] = acc;
      let pg;
      if (i === this.spine && this.root && !this.pair) pg = Math.max(1, this.pages || 1);
      else if (this.spinePages.has(i)) pg = this.spinePages.get(i);
      else if (metrics?.[i]?.imageOnly) pg = 1;
      else {
        const ch = metrics ? metrics[i].chars : (spine[i].size ?? 0) * 0.62;
        pg = Math.max(1, Math.round(ch / charsPerPage));
      }
      counts[i] = pg;
      acc += pg;
    }
    return { counts, starts, total: Math.max(1, acc) };
  }

  bookWeights() { return spineWeightsOf(this.book); }

  /** Current chapter page numbers on screen: [first, last, totalInChapter]. */
  get chapterFolio() {
    if (this.pair) { const n = this.book.spine.length; return [this.spine + 1, Math.min(this.spine + 2, n), n]; }
    return [this.page + 1, Math.min(this.page + this.span, this.pages), this.pages];
  }

  /** Whole-book page numbers on screen: [first, last, totalInBook, true]. */
  get folio() {
    const n = this.book?.spine?.length || 0;
    if (!n) return [1, 1, 1, true];
    const { starts, total } = this.bookLayout();
    const sp = Math.max(0, Math.min(n - 1, this.spine));
    const a = Math.min(total, (starts[sp] ?? 0) + (this.pair ? 0 : this.page) + 1);
    const visCount = this.pair ? (sp + 1 < n ? 2 : 1) : Math.max(1, Math.min(this.page + this.span, this.pages) - this.page);
    const b = Math.min(total, a + visCount - 1);
    return [a, b, total, true];
  }

  get bookProgress() {
    if (this.atStart) return 0;
    if (this.atEnd) return 1;
    return progressOf(this.position, this.bookWeights());
  }

  async goToProgress(f) {
    const frac = clamp01(f);
    if (frac <= 0) return this.goTo(START);
    if (frac >= 0.9995) {
      const last = Math.max(0, (this.book?.spine?.length ?? 1) - 1);
      return this.goTo({ spine: last, path: null, offset: 0, frac: 1 });
    }
    return this.goTo(atProgress(frac, this.bookWeights()));
  }

  async turn(dir) {
    this.fx?.finish(); // a turn during a turn: the running effect ends first
    const within = dir > 0 ? this.page + this.span < this.pages : this.page > 0;
    const next = this.spine + dir * (this.pair ? 2 : 1);
    if (!within && (next < 0 || next >= this.book.spine.length)) return false;
    // The page being left, copied over (or under) the view before anything changes.
    const fx = this.root ? prepareTurn(this.ctx.effect(), dir, this.book.dir === 'rtl', this) : null;
    if (within) this.setPage(this.page + dir * this.span);
    else {
      await this.show(next);
      this.setPage(dir > 0 ? 0 : this.pages - 1);
    }
    this.position = this.captureAt();
    this.ctx.emit(this.position);
    if (fx && this.host) { this.fx = fx; fx.play().then(() => { if (this.fx === fx) this.fx = null; }); } else fx?.finish();
    return true;
  }

  next() { return this.turn(1); }
  prev() { return this.turn(-1); }

  destroy() {
    this.stopBackgroundPagination();
    this.fx?.finish();
    this.ro.disconnect();
    this.el.removeEventListener('scroll', this.onScroll);
    this.el.classList.remove('rp-paged-view', 'rp-spread', 'rp-pair');
    for (const k of ['border-left', 'border-right', 'direction', '--rp-pad-y', '--rp-pad-y-bottom', '--rp-margin-x']) this.el.style.removeProperty(k);
    this.el.replaceChildren();
    this.el.scrollLeft = 0;
    this.host = null;
    this.host2 = null;
  }
}

// ---------------------------------------------------------------------------

/**
 * createView(el, book, loader, { mode: 'scroll'|'paged', style, onPosition(pos, progress), onSection(spine, root), onLayout(), inset })
 * -> { mode, position, progress, goTo(pos), goToHref(path#frag), setMode(m), setStyle(partial),
 *      sections(), next(), prev(), destroy(), impl }
 * onSection: a section's DOM was (re)built (lazy load, mode switch); ranges into the old one are dead.
 * onLayout: paged mode re-paginated without the reader moving (resize, style): page numbers changed.
 * All methods that move are async and resolve once the new place is laid out.
 */
export function createView(el, book, loader, { mode = 'scroll', style = {}, onPosition, onSection, onLayout, getPageMap, setPageMap, inset = 0, effect = 'none' } = {}) {
  ensureViewSheet();
  const sizes = book.spine.map((s) => s.size);
  const cache = new Map(); // spine index -> Promise<loaded section>, small LRU shared by both modes
  const settingsSheet = new CSSStyleSheet();
  const ctx = {
    style: { ...STYLE_DEFAULTS, ...style, justify: normalizeJustify(style.justify ?? STYLE_DEFAULTS.justify) },
    inset, // scroll mode: px below the view's top where the reading edge sits (clear of an overlay bar)
    sheets: [sectionSheet(), ...(book.fixedLayout ? [cssSheet(FXL_CSS)] : []), settingsSheet],
    load(i) {
      if (cache.has(i)) { const p = cache.get(i); cache.delete(i); cache.set(i, p); return p; }
      const p = loader.load(i);
      p.catch(() => cache.delete(i));
      cache.set(i, p);
      if (cache.size > 40) cache.delete(cache.keys().next().value);
      return p;
    },
    emit(pos) {
      const isEnd = impl?.atEnd;
      const p = isEnd ? 1 : (impl?.bookProgress !== undefined ? impl.bookProgress : progressOf(pos, sizes));
      const finalPos = isEnd ? { ...pos, spine: sizes.length - 1, frac: 1 } : pos;
      onPosition?.(finalPos, p);
    },
    effect: () => (reducedMotion() ? 'none' : effect), // page-turn effect (paged mode)
    onSection,
    onLayout,
    getPageMap,
    setPageMap,
  };

  function applyStyle() {
    const s = ctx.style;
    const rawMh = Number(s.marginH ?? 20);
    const mhPct = rawMh > 60 ? 20 : Math.min(60, Math.max(10, rawMh));
    const sideVw = `${mhPct / 2}vw`;
    const rawMv = Number(s.marginV ?? 10);
    const mvPct = (rawMv > 30 || rawMv < 10) ? 10 : rawMv;
    const padYVh = `${mvPct / 2}vh`;
    el.style.setProperty('--rp-font-size', `${s.fontSize}px`);
    el.style.setProperty('--rp-line-height', String(s.lineHeight));
    el.style.setProperty('--rp-margin', sideVw);
    el.style.setProperty('--rp-margin-x', sideVw);
    el.style.setProperty('--rp-pad-y', padYVh);
    el.parentElement?.style.setProperty('--rp-pad-y', padYVh);
    el.style.setProperty('--rp-max-width', `${s.maxWidth ?? 900}px`);
    const fam = FAMILIES[s.fontFamily] ?? CUSTOM_FAMILIES.get(s.fontFamily) ?? (s.fontFamily === 'readable' ? FAMILIES.atkinson : FAMILIES.condensed);
    const text = '.rp-body, .rp-body :not(code, kbd, samp, pre, pre *)';
    const justifyMode = normalizeJustify(s.justify);
    const justifyCss = {
      left: '[data-rp-j] { text-align: left !important; hyphens: none !important; -webkit-hyphens: none !important; }',
      center: '[data-rp-j] { text-align: center !important; hyphens: none !important; -webkit-hyphens: none !important; }',
      right: '[data-rp-j] { text-align: right !important; hyphens: none !important; -webkit-hyphens: none !important; }',
      'justify-hyphen': '[data-rp-j] { text-align: justify !important; hyphens: auto !important; -webkit-hyphens: auto !important; }',
      'justify-no-hyphen': '[data-rp-j] { text-align: justify !important; hyphens: none !important; -webkit-hyphens: none !important; }',
    }[justifyMode];
    settingsSheet.replaceSync([
      `:host, .rp-body { --rp-font-size: ${s.fontSize}px; --rp-line-height: ${s.lineHeight}; }`,
      fam ? `${text} { font-family: ${fam} !important; }` : '',
      s.letterSpacing ? `${text} { letter-spacing: ${s.letterSpacing}em !important; }` : '',
      s.wordSpacing ? `${text} { word-spacing: ${s.wordSpacing}em !important; }` : '',
      Number(s.fontWeight) > 0 ? `${text} { font-weight: ${Math.round(s.fontWeight)} !important; }\n.rp-body :is(b, strong, h1, h2, h3, h4, h5, h6, th), .rp-body :is(b, strong, h1, h2, h3, h4, h5, h6, th) * { font-weight: ${Math.min(900, Math.round(s.fontWeight) + 300)} !important; }` : '',
      justifyCss,
      s.forceColors ? FORCED_COLORS : '',
    ].join('\n'));
  }
  applyStyle();

  let impl = null;
  let currentMode = mode;
  const make = (m) => (m === 'paged' ? new PagedView(el, book, ctx) : new ContinuousView(el, book, ctx));
  impl = make(mode);

  let orientTimer = 0;
  const onOrient = () => {
    clearTimeout(orientTimer);
    applyStyle();
    orientTimer = setTimeout(() => { if (impl) applyStyle(); }, 180);
  };
  window.addEventListener('orientationchange', onOrient, { passive: true });
  screen.orientation?.addEventListener?.('change', onOrient, { passive: true });

  const clean = (pos) => {
    if (pos?.id !== undefined && Number.isInteger(pos.spine)) return { spine: pos.spine, path: null, offset: 0, frac: 0, id: pos.id };
    return normalize(pos, book.spine.length) ?? { ...START };
  };

  return {
    get mode() { return currentMode; },
    get position() {
      if (impl.sync) impl.sync();
      if (impl?.atEnd) return { ...impl.position, spine: sizes.length - 1, frac: 1 };
      return impl.position;
    },
    get progress() {
      if (impl?.atEnd) return 1;
      if (impl?.bookProgress !== undefined) return impl.bookProgress;
      return progressOf(impl.position, sizes);
    },
    get style() { return { ...ctx.style }; },
    get impl() { return impl; },
    get effect() { return effect; },
    /** Page-turn effect for paged mode: none | slide | curl | fade | scroll. */
    setEffect(e) { effect = e; },
    goTo: (pos) => impl.goTo(clean(pos)),
    goToProgress: (fraction) => {
      const f = clamp01(fraction);
      if (impl?.goToProgress) return impl.goToProgress(f);
      return impl.goTo(clean(atProgress(f, impl?.bookWeights?.() ?? sizes)));
    },
    /** Internal link or ToC href ("OEBPS/text/ch3.xhtml#frag"). Returns false if not in the spine. */
    async goToHref(href) {
      const [path, frag = ''] = href.split('#');
      const spine = book.spineIndex.get(path);
      if (spine === undefined) return false;
      await impl.goTo(frag ? { spine, path: null, offset: 0, frac: 0, id: decodeURIComponent(frag) } : { spine, path: [], offset: 0, frac: 0 });
      return true;
    },
    async setMode(m) {
      if (m === currentMode) return;
      const pos = this.position;
      impl.destroy();
      applyStyle();
      currentMode = m;
      impl = make(m);
      await impl.goTo(pos);
    },
    setStyle(partial) {
      const before = ctx.style;
      if (impl.sync) impl.sync();
      ctx.style = { ...before, ...partial };
      ctx.style.justify = normalizeJustify(ctx.style.justify);
      applyStyle();
      const ratio = (ctx.style.fontSize / before.fontSize) * (ctx.style.lineHeight / before.lineHeight);
      return impl.restyle(ratio);
    },
    /** Sections laid out now: [[spine, root]] (root = the chapter's .rp-body inside its shadow root). */
    sections() {
      if (!impl.hosts) return impl.sections();
      return impl.hosts.flatMap((h, i) => (h.rp.live && h.shadowRoot.firstElementChild ? [[i, h.shadowRoot.firstElementChild]] : []));
    },
    next: () => impl.next(),
    prev: () => impl.prev(),
    destroy() {
      clearTimeout(orientTimer);
      window.removeEventListener('orientationchange', onOrient);
      screen.orientation?.removeEventListener?.('change', onOrient);
      impl.destroy();
      cache.clear();
    },
  };
}
