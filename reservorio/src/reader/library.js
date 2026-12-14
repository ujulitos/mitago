// The library: the reader's home. First run = one big drop zone; afterwards a
// shelf of books (cover, title, author, % read). Failed opens are explained
// here, in place.

import '../lib/chrome-shim.js';
import { icon, logo } from '../lib/icons.js';
import { t, tn, uiLanguage } from '../lib/i18n.js';
import { syncThemeColorMeta } from '../lib/theme.js';
import { showToast } from '../lib/toast.js';
import { $, el, formatSize, hideLoadingOverlay, labelled, setLoadingOverlayText, showLoadingOverlay } from './dom.js';
import { ERROR_FALLBACK, errorCode, percent } from './logic.js';
import { hoursMinutes } from './stats.js';
import { importLibrary } from './libio.js';
import { openAny, extractBookStats, STATS_VERSION } from '../core/formats.js';

var ctx = null; // { store, openBook(id), pickFile() }
let urls = [];
let currentMetaBookId = null;
let currentMetaTrigger = null;
const latestPosByBook = new Map();
const latestStatByBook = new Map();

const selectedBookIds = new Set();
let selectionMode = false;
let allTodosBooks = [];
let currentCategories = {};
let activeLongPressCancel = null;
let drawerOpenState = false;
let scrollLocked = false;
let lockedScrollY = 0;
let celebrationCoverUrl = null;
let celebrationTrigger = null;
let cachedReadCount = 0;

export function getCachedReadCount() {
  return cachedReadCount;
}

function syncHomeScrollLock() {
  const libraryVisible = !($('library')?.hidden);
  const metaOpen = Boolean($('meta-modal') && !$('meta-modal').hidden);
  const batchOpen = Boolean($('batch-confirm-modal') && !$('batch-confirm-modal').hidden);
  const celebrateOpen = Boolean($('read-celebration-modal') && !$('read-celebration-modal').hidden);
  const shouldLock = libraryVisible && (drawerOpenState || metaOpen || batchOpen || celebrateOpen);
  const libMain = document.querySelector('#library .lib-main');
  if (shouldLock && !scrollLocked) {
    scrollLocked = true;
    lockedScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    if (libMain) libMain.style.marginTop = lockedScrollY > 0 ? `-${lockedScrollY}px` : '';
    document.documentElement.classList.add('home-scroll-locked');
    document.body.classList.add('home-scroll-locked');
  } else if (!shouldLock && scrollLocked) {
    scrollLocked = false;
    document.documentElement.classList.remove('home-scroll-locked');
    document.body.classList.remove('home-scroll-locked');
    if (libMain) libMain.style.marginTop = '';
    window.scrollTo(0, lockedScrollY);
  }
}

async function deleteBookRecord(book, categories, persistCategories = true) {
  await ctx.store.deleteBook(book.id);
  if (book.fileName && navigator.onLine !== false) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2000);
    try {
      await fetch(`/api/libros?name=${encodeURIComponent(book.fileName)}`, { method: 'DELETE', signal: ac.signal });
    } catch {} finally {
      clearTimeout(timer);
    }
  }
  if (categories && categories[book.id]) {
    delete categories[book.id];
    if (persistCategories) await ctx.store.setSetting('book_categories', categories);
  }
}

function closeBatchConfirm() {
  const modal = $('batch-confirm-modal');
  if (modal) modal.hidden = true;
  syncHomeScrollLock();
}

function syncBatchSelectionUI() {
  const libraryEl = $('library');
  const todosEl = $('todos');
  const bar = $('batch-bar');
  if (libraryEl) libraryEl.classList.toggle('is-selecting', selectionMode);
  if (todosEl) todosEl.classList.toggle('is-selecting', selectionMode);

  if (todosEl) {
    const items = todosEl.querySelectorAll('.books-all > .book');
    for (const li of items) {
      const id = li.dataset.id;
      const isSelected = selectionMode && selectedBookIds.has(id);
      li.classList.toggle('selected', isSelected);
      li.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    }
  }

  if (!bar) return;
  bar.hidden = !selectionMode;
  if (!selectionMode) {
    closeBatchConfirm();
    return;
  }

  closeBatchConfirm();
  const count = selectedBookIds.size;
  const countEl = $('batch-count');
  if (countEl) countEl.textContent = tn('selected', count);

  const selectAllBtn = $('batch-select-all');
  if (selectAllBtn) {
    const allSelected = allTodosBooks.length > 0 && allTodosBooks.every((b) => selectedBookIds.has(b.id));
    selectAllBtn.textContent = allSelected ? t('deselect_all') : t('select_all');
    selectAllBtn.disabled = allTodosBooks.length === 0;
  }

  const delBtn = $('batch-delete');
  if (delBtn) {
    delBtn.disabled = count === 0;
    delBtn.textContent = count > 0 ? `${t('delete')} (${count})` : t('delete');
  }
}

function closeAllDeleteConfirms() {
  for (const box of document.querySelectorAll('.book .confirm')) {
    box.remove();
  }
  for (const btn of document.querySelectorAll('.book .btn-delete.active')) {
    btn.classList.remove('active');
    btn.setAttribute('aria-pressed', 'false');
  }
}

function enterSelectionMode(bookId) {
  closeAllDeleteConfirms();
  selectionMode = true;
  if (bookId) selectedBookIds.add(bookId);
  try { navigator.vibrate?.(15); } catch {}
  syncBatchSelectionUI();
}

function exitSelectionMode() {
  if (!selectionMode && !selectedBookIds.size) return;
  selectionMode = false;
  selectedBookIds.clear();
  syncBatchSelectionUI();
}

function toggleBookSelection(bookId) {
  if (!selectionMode) return;
  if (selectedBookIds.has(bookId)) selectedBookIds.delete(bookId);
  else selectedBookIds.add(bookId);
  if (selectedBookIds.size === 0) {
    exitSelectionMode();
    return;
  }
  syncBatchSelectionUI();
}

function openBatchConfirm() {
  const count = selectedBookIds.size;
  if (!count) return;
  const selected = allTodosBooks.filter((b) => selectedBookIds.has(b.id));
  const totalBytes = selected.reduce((sum, b) => sum + (b.size ?? 0), 0);
  const modal = $('batch-confirm-modal');
  const heading = $('batch-confirm-heading');
  const text = $('batch-confirm-text');
  if (!modal || !heading || !text) return;
  heading.textContent = tn('delete_selected_q', count);
  text.textContent = t('frees', formatSize(totalBytes, uiLanguage()));
  modal.hidden = false;
  syncHomeScrollLock();
  $('batch-confirm-keep')?.focus();
}

async function executeBatchDelete() {
  const ids = [...selectedBookIds];
  if (!ids.length) return;
  const yesBtn = $('batch-confirm-yes');
  if (yesBtn) yesBtn.disabled = true;
  closeBatchConfirm();
  showLoadingOverlay(ids.length > 1 ? t('deleting_progress', 1, ids.length) : t('deleting_books'));
  await new Promise((r) => requestAnimationFrame(() => r()));
  try {
    const byId = new Map(allTodosBooks.map((b) => [b.id, b]));
    let deletedCount = 0;
    let categoriesChanged = false;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (ids.length > 1) {
        setLoadingOverlayText(t('deleting_progress', i + 1, ids.length));
      }
      const book = byId.get(id);
      if (!book) continue;
      if (currentCategories && currentCategories[id]) categoriesChanged = true;
      await deleteBookRecord(book, currentCategories, false);
      if (currentMetaBookId === id) closeMetadataModal();
      deletedCount++;
    }
    if (categoriesChanged) {
      await ctx.store.setSetting('book_categories', currentCategories);
    }
    exitSelectionMode();
    await renderLibrary();
    if (deletedCount > 0) {
      showToast({ text: tn('deleted_batch', deletedCount) });
    }
    $('lib-menu-btn')?.focus();
  } finally {
    hideLoadingOverlay();
    if (yesBtn) yesBtn.disabled = false;
  }
}

function closeMetadataModal() {
  const modal = $('meta-modal');
  const card = modal?.querySelector('.modal-card');
  const body = $('meta-modal-body');
  if (card) card.scrollTop = 0;
  if (body) body.scrollTop = 0;
  if (modal) modal.hidden = true;
  syncHomeScrollLock();
  for (const btn of document.querySelectorAll('.book .btn-meta.active')) {
    btn.classList.remove('active');
    btn.setAttribute('aria-pressed', 'false');
  }
  if (currentMetaTrigger) {
    currentMetaTrigger.classList.remove('active');
    currentMetaTrigger.setAttribute('aria-pressed', 'false');
    currentMetaTrigger.blur();
  }
  currentMetaBookId = null;
  currentMetaTrigger = null;
}

function formatGenresText(raw) {
  const seen = new Set();
  const tags = [];
  for (const part of String(raw || '').split(/[,;]/)) {
    const clean = part.trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    tags.push(clean);
  }
  return tags.length ? tags.join(', ') : t('no_genre');
}

function renderHtmlSynopsis(container, html) {
  if (!html || !html.trim()) {
    container.textContent = t('no_synopsis');
    return;
  }
  // Si no tiene etiquetas HTML, separamos párrafos por saltos de línea
  if (!/<[a-z][\s\S]*>/i.test(html)) {
    const paras = html.split(/\n\s*\n/).filter(Boolean);
    if (paras.length > 1) {
      container.replaceChildren(...paras.map((p) => el('p', { textContent: p.trim() })));
      return;
    }
  }
  // Parser HTML con sanitización de etiquetas no seguras
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  for (const dangerous of doc.querySelectorAll('script, style, iframe, object, embed, link, meta, form, button, input')) {
    dangerous.remove();
  }
  for (const elNode of doc.querySelectorAll('*')) {
    for (const attr of [...elNode.attributes]) {
      if (/^on/i.test(attr.name) || (/^(src|href)$/i.test(attr.name) && /^javascript:/i.test(attr.value))) {
        elNode.removeAttribute(attr.name);
      }
    }
  }
  container.replaceChildren(...doc.body.childNodes);
}

function openMetadataModal(book, pos, stat, triggerBtn) {
  closeAllDeleteConfirms();
  currentMetaBookId = book.id;
  currentMetaTrigger = triggerBtn;
  for (const btn of document.querySelectorAll(`.book[data-id="${CSS.escape(book.id)}"] .btn-meta`)) {
    btn.classList.add('active');
    btn.setAttribute('aria-pressed', 'true');
  }
  if (triggerBtn) {
    triggerBtn.classList.add('active');
    triggerBtn.setAttribute('aria-pressed', 'true');
  }

  const modalHeading = $('meta-modal-heading');
  if (modalHeading) modalHeading.textContent = t('synopsis_title');

  const body = $('meta-modal-body');
  if (!body) return;

  // Cover column (sin botón de abrir)
  const coverWrap = el('div', { class: 'modal-cover-wrap' }, coverOf(book));
  const coverCol = el('div', { class: 'modal-cover-col' }, coverWrap);

  // Info & metadata column (formato, tamaño, capítulos, páginas, tiempo de lectura y última vez abierto)
  const title = el('h4', { class: 'modal-title', textContent: book.title || t('untitled') });
  const author = el('p', { class: 'modal-author', textContent: book.creator || '—' });

  const hasCurrentStats = (b) => (b.metaVersion ?? 0) >= STATS_VERSION && b.chapterCount != null && b.pageCount != null;
  const formatChapters = (b) => (hasCurrentStats(b) ? String(b.chapterCount) : '…');
  const formatPages = (b) => {
    if (!hasCurrentStats(b)) return '…';
    return b.pageCountExact ? String(b.pageCount) : `~${b.pageCount}`;
  };

  const format = (book.fileName || '').split('.').pop().toUpperCase() || 'EPUB';
  const size = book.size ? formatSize(book.size, uiLanguage()) : '—';
  const chaptersVal = el('dd', { textContent: formatChapters(book) });
  const pagesVal = el('dd', { textContent: formatPages(book) });
  const readingTime = duration(stat?.ms ?? 0, true);
  const wasOpened = Boolean(pos || stat?.lastAt || (book.openedAt && book.addedAt && book.openedAt > book.addedAt));
  const lastOpenedTs = wasOpened ? Math.max(book.openedAt || 0, stat?.lastAt || 0, pos?.updatedAt || 0) : 0;
  const lastOpened = lastOpenedTs
    ? new Intl.DateTimeFormat(uiLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(lastOpenedTs))
    : t('meta_never');

  const techRow = (label, valEl) => {
    valEl.classList.add('modal-meta-tech');
    return [
      el('dt', { class: 'modal-meta-tech', textContent: label }),
      valEl,
    ];
  };

  const seriesLabel = el('dt', { textContent: t('meta_series'), hidden: true });
  const seriesVal = el('dd', { hidden: true });
  const syncSeriesRow = (rawSeries) => {
    const clean = String(rawSeries || '').trim();
    seriesLabel.hidden = !clean;
    seriesVal.hidden = !clean;
    seriesVal.textContent = clean;
  };
  const hasSeries = book.series !== undefined;
  if (hasSeries) syncSeriesRow(book.series);

  const genreLabel = el('dt', { textContent: t('genre') });
  const hasGenre = book.genre !== undefined;
  const genreVal = el('dd', { textContent: hasGenre ? formatGenresText(book.genre) : '…' });

  const metaDivider = (extraClass = '') => el('div', {
    class: extraClass ? `modal-meta-divider ${extraClass}` : 'modal-meta-divider',
    'aria-hidden': 'true',
  });

  const grid = el('dl', { class: 'modal-meta-grid' },
    metaDivider(),
    ...techRow(t('meta_format'), el('dd', { textContent: format })),
    ...techRow(t('meta_size'), el('dd', { textContent: size })),
    ...techRow(t('meta_chapters'), chaptersVal),
    ...techRow(t('meta_pages'), pagesVal),
    ...techRow(t('meta_reading_time'), el('dd', { textContent: readingTime })),
    ...techRow(t('meta_last_opened'), el('dd', { textContent: lastOpened })),
    metaDivider('modal-meta-divider-after'),
    seriesLabel,
    seriesVal,
    genreLabel,
    genreVal
  );

  // Sinopsis en formato HTML
  const synopsisHead = el('h5', { class: 'modal-synopsis-head', textContent: t('synopsis') });
  const synopsisText = el('div', { class: 'modal-synopsis-text' });
  const synopsisSection = el('div', { class: 'modal-synopsis-section' }, synopsisHead, synopsisText);

  if (book.description) {
    renderHtmlSynopsis(synopsisText, book.description);
  } else {
    synopsisText.textContent = t('loading_synopsis');
  }

  const needsBackfill = !hasGenre || !hasSeries || !book.description || !hasCurrentStats(book);
  if (needsBackfill && ctx?.store?.getBook) {
    ctx.store.getBook(book.id).then(async (data) => {
      if (!data) {
        if (currentMetaBookId === book.id) {
          if (book.genre === undefined) genreVal.textContent = formatGenresText('');
          if (book.series === undefined) syncSeriesRow('');
          if (!book.description) synopsisText.textContent = t('no_synopsis');
        }
        return;
      }
      const savedMeta = data.meta || {};
      let updated = false;

      if (book.genre === undefined && savedMeta.genre !== undefined) {
        book.genre = savedMeta.genre;
        if (currentMetaBookId === book.id) genreVal.textContent = formatGenresText(book.genre);
      }
      if (book.series === undefined && savedMeta.series !== undefined) {
        book.series = savedMeta.series;
        if (currentMetaBookId === book.id) syncSeriesRow(book.series);
      }
      if (!book.description && savedMeta.description) {
        book.description = savedMeta.description;
        if (currentMetaBookId === book.id) renderHtmlSynopsis(synopsisText, book.description);
      }
      if (!hasCurrentStats(book) && hasCurrentStats(savedMeta)) {
        Object.assign(book, {
          chapterCount: savedMeta.chapterCount,
          pageCount: savedMeta.pageCount,
          pageCountExact: savedMeta.pageCountExact,
          metaVersion: savedMeta.metaVersion,
        });
        if (currentMetaBookId === book.id) {
          chaptersVal.textContent = formatChapters(book);
          pagesVal.textContent = formatPages(book);
        }
      }

      if ((book.genre === undefined || book.series === undefined || !book.description || !hasCurrentStats(book)) && data.blob) {
        try {
          const opened = await openAny(data.blob, book.fileName);
          const nextMeta = { ...savedMeta };
          if (!hasCurrentStats(book)) {
            const stats = await extractBookStats(opened);
            Object.assign(book, stats);
            Object.assign(nextMeta, stats);
            updated = true;
            if (currentMetaBookId === book.id) {
              chaptersVal.textContent = formatChapters(book);
              pagesVal.textContent = formatPages(book);
            }
          }
          if (book.genre === undefined) {
            const genre = String(opened?.genre || '').trim();
            book.genre = genre;
            nextMeta.genre = genre;
            updated = true;
            if (currentMetaBookId === book.id) genreVal.textContent = formatGenresText(genre);
          }
          if (book.series === undefined) {
            const series = String(opened?.series || '').trim();
            book.series = series;
            nextMeta.series = series;
            updated = true;
            if (currentMetaBookId === book.id) syncSeriesRow(series);
          }
          const desc = (book.description || opened?.description || '').trim();
          if (!book.description && desc) {
            book.description = desc;
            nextMeta.description = desc;
            updated = true;
            if (currentMetaBookId === book.id) renderHtmlSynopsis(synopsisText, desc);
          }
          if (updated) {
            try {
              await ctx.store.putBook(data.blob, { ...nextMeta, preserveOpenedAt: true });
            } catch {}
          }
        } catch (e) {
          console.warn('Error reading book metadata:', e);
        }
      }

      if (currentMetaBookId === book.id) {
        if (book.genre === undefined) genreVal.textContent = formatGenresText('');
        if (book.series === undefined) syncSeriesRow('');
        if (!book.description) synopsisText.textContent = t('no_synopsis');
      }
    }).catch(() => {
      if (currentMetaBookId === book.id) {
        if (book.genre === undefined) genreVal.textContent = formatGenresText('');
        if (book.series === undefined) syncSeriesRow('');
        if (!book.description) synopsisText.textContent = t('no_synopsis');
      }
    });
  } else if (!book.description) {
    synopsisText.textContent = t('no_synopsis');
  }

  const infoCol = el('div', { class: 'modal-info-col' }, title, author, grid, synopsisSection);

  body.replaceChildren(coverCol, infoCol);

  const modal = $('meta-modal');
  const card = modal?.querySelector('.modal-card');
  if (modal) modal.hidden = false;
  if (card) card.scrollTop = 0;
  body.scrollTop = 0;
  syncHomeScrollLock();
  $('meta-modal-close')?.focus({ preventScroll: true });
  requestAnimationFrame(() => {
    if (card) card.scrollTop = 0;
    body.scrollTop = 0;
  });
}

// ---- the drawing in the drop zone: cover art from icons/icon.svg --------
function dropArt() {
  const img = document.createElement('img');
  img.src = 'icons/icon.svg';
  img.alt = '';
  img.className = 'drop-art-img';
  return img;
}

// ---- notices: every failed open says what happened and what to do next -------------
export function showNotice(code, { name = '', level = 'error' } = {}) {
  const notice = $('notice');
  notice.className = `notice ${level}`;
  $('notice-icon').replaceChildren(icon(level === 'error' ? 'alert' : 'info', 20));
  [$('notice-title').textContent, $('notice-next').textContent] = problemText(code, name);
  notice.hidden = false;
  notice.dataset.code = code;
}
export function hideNotice() { $('notice').hidden = true; }

/** The two lines for a code, for toasts in the reading view. */
export function problemText(code, name = '') {
  const key = `err_${code.replace(/-/g, '_')}`;
  if (t(key) !== key) return [t(key, name), t(`${key}_next`, name)];
  return ERROR_FALLBACK[code] ? problemText(ERROR_FALLBACK[code], name) : [t('err_unexpected'), t('err_unexpected_next')];
}

// ---- shelf -----------------------------------------------------------------------
const healingIds = new Set();
async function healBookCover(book) {
  if (!book?.id || healingIds.has(book.id) || !ctx?.store) return;
  healingIds.add(book.id);
  try {
    const rec = await ctx.store.getBook(book.id);
    if (!rec?.blob) return;
    const parsed = await openAny(rec.blob, rec.meta?.fileName || book.fileName);
    if (!parsed?.cover) return;
    const bmp = await createImageBitmap(await parsed.zip.blob(parsed.cover));
    const w = Math.min(320, bmp.width);
    const h = Math.round((bmp.height / bmp.width) * w);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    if (!dataUrl) return;
    await ctx.store.putBook(rec.blob, { ...rec.meta, cover: dataUrl, preserveOpenedAt: true });
    for (const img of document.querySelectorAll(`[data-id="${CSS.escape(book.id)}"] .cover-btn img`)) {
      img.src = dataUrl;
    }
  } catch { /* ignore */ } finally {
    healingIds.delete(book.id);
  }
}

function coverOf(book) {
  if (typeof book.cover === 'string' && book.cover.startsWith('data:')) {
    return el('img', { src: book.cover, alt: '', decoding: 'async', loading: 'lazy' });
  }
  if (book.cover instanceof Blob && book.cover.size > 0) {
    const url = URL.createObjectURL(book.cover);
    urls.push(url);
    const img = el('img', { src: url, alt: '', decoding: 'async', loading: 'lazy' });
    img.addEventListener('error', () => {
      img.src = 'icons/icon.svg';
      healBookCover(book);
    }, { once: true });
    healBookCover(book);
    return img;
  }
  const img = el('img', { src: 'icons/icon.svg', alt: book.title || '', decoding: 'async', loading: 'lazy' });
  healBookCover(book);
  return img;
}

function readLabel(pos) {
  if (!pos) return t('not_started');
  const p = percent(pos.progress ?? 0);
  return p >= 100 ? t('finished') : t('percent', p);
}

/** "3 h 12 min" / "12 min" (null under a minute). */
function duration(ms, zero = false) {
  const { h, m } = hoursMinutes(ms);
  if (!h && !m && !zero) return null;
  return h ? t('time_hm', h, m) : t('time_m', m);
}

function resolveCategory(bookId, pos, categories) {
  const manual = categories?.[bookId];
  if (manual === 'none') return 'all_books';
  if (manual === 'reading') return 'reading';
  if (manual === 'to_read') return 'to_read';
  if (manual === 'read') return 'read';

  if (pos && percent(pos.progress ?? 0) >= 100) {
    return 'read';
  }
  if (pos && (pos.progress ?? 0) > 0) {
    return 'reading';
  }
  return 'all_books';
}

function bookItem(book, pos, stat, category, categories) {
  const title = book.title || t('untitled');
  const label = readLabel(pos);
  const isAllBooks = category === 'all_books';
  const selectBadge = isAllBooks
    ? el('span', { class: 'select-check', 'aria-hidden': 'true' }, icon('check', 14))
    : null;
  const coverChildren = selectBadge ? [coverOf(book), selectBadge] : [coverOf(book)];
  const cover = el('button', {
    type: 'button',
    class: 'cover-btn',
    'aria-label': pos ? t('continue_book', title, label) : t('open_named', title)
  }, ...coverChildren);

  let suppressClickUntil = 0;
  cover.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (isAllBooks && selectionMode) {
      e.preventDefault();
      e.stopPropagation();
      toggleBookSelection(book.id);
      return;
    }
    ctx.openBook(book.id);
  });

  const pct = pos ? percent(pos.progress ?? 0) : 0;
  const hasProg = pct > 0;
  const isDone = pct >= 100;

  const format = (book.fileName || '').split('.').pop().toUpperCase() || 'EPUB';

  const formatSizeEl = el('span', { class: 'format-size' },
    format ? el('span', { class: 'fmt-txt', textContent: format }) : null,
    el('span', { class: 'meta-pct', textContent: `${pct}%` })
  );

  const meta = el('div', { class: 'meta' },
    el('span', { class: 'title', textContent: title }),
    el('span', { class: 'author', textContent: book.creator || '\u00A0' }),
    formatSizeEl
  );

  const readLine = el('div', {
    class: `read-line${hasProg ? ' has-progress' : ''}${isDone ? ' is-complete' : ''}`,
    'aria-hidden': 'true'
  }, el('span', { style: `width:${pct}%` }));

  // Botones de acción: Leyendo, Por leer, Leído, Sinopsis, Eliminar
  const effectiveCat = resolveCategory(book.id, pos, categories);
  const isMeta = currentMetaBookId === book.id;
  const isReading = !isMeta && effectiveCat === 'reading';
  const isToRead = !isMeta && effectiveCat === 'to_read';
  const isRead = !isMeta && effectiveCat === 'read';

  const btnReading = labelled(el('button', {
    type: 'button',
    class: `book-action-btn btn-reading${isReading ? ' active' : ''}`,
    'aria-pressed': String(isReading),
  }, icon('book', 18)), t('btn_reading'));

  btnReading.addEventListener('click', async (e) => {
    e.stopPropagation();
    btnReading.blur();
    closeMetadataModal();
    if (effectiveCat === 'reading') {
      categories[book.id] = 'none';
    } else {
      categories[book.id] = 'reading';
    }
    await ctx.store.setSetting('book_categories', categories);
    await renderLibrary();
  });

  const btnToRead = labelled(el('button', {
    type: 'button',
    class: `book-action-btn btn-to-read${isToRead ? ' active' : ''}`,
    'aria-pressed': String(isToRead),
  }, icon('clock', 18)), t('btn_to_read'));

  btnToRead.addEventListener('click', async (e) => {
    e.stopPropagation();
    btnToRead.blur();
    closeMetadataModal();
    if (effectiveCat === 'to_read') {
      categories[book.id] = 'none';
    } else {
      categories[book.id] = 'to_read';
    }
    await ctx.store.setSetting('book_categories', categories);
    await renderLibrary();
  });

  const btnRead = labelled(el('button', {
    type: 'button',
    class: `book-action-btn btn-read${isRead ? ' active' : ''}`,
    'aria-pressed': String(isRead),
  }, icon('checkDouble', 18)), t('btn_read'));

  btnRead.addEventListener('click', async (e) => {
    e.stopPropagation();
    btnRead.blur();
    closeMetadataModal();
    const markingAsRead = effectiveCat !== 'read';
    if (markingAsRead) {
      categories[book.id] = 'read';
      openReadCelebration(book, { readCount: cachedReadCount + 1 });
      await ctx.store.setSetting('book_categories', categories);
      deferWhileCelebrating(() => renderLibrary());
    } else {
      categories[book.id] = 'none';
      await ctx.store.setSetting('book_categories', categories);
      await renderLibrary();
    }
  });

  const btnMeta = labelled(el('button', {
    type: 'button',
    class: `book-action-btn btn-meta${isMeta ? ' active' : ''}`,
    'aria-pressed': String(isMeta),
  }, icon('info', 18)), t('btn_synopsis'));

  btnMeta.addEventListener('click', (e) => {
    e.stopPropagation();
    if (currentMetaBookId === book.id) {
      closeMetadataModal();
    } else {
      if (currentMetaBookId) closeMetadataModal();
      openMetadataModal(book, latestPosByBook.get(book.id) ?? pos, latestStatByBook.get(book.id) ?? stat, btnMeta);
    }
  });

  const actionBtns = [btnReading, btnToRead, btnRead, btnMeta];
  let btnDel = null;
  if (category === 'all_books') {
    btnDel = labelled(el('button', {
      type: 'button',
      class: 'book-action-btn btn-delete',
      'aria-pressed': 'false',
    }, icon('trash', 18)), t('delete'));
    actionBtns.push(btnDel);
  }

  const actions = el('div', { class: 'book-actions' }, ...actionBtns);

  const li = el('li', { class: 'book', dataset: { id: book.id } },
    cover,
    meta,
    readLine,
    actions
  );

  if (btnDel) {
    btnDel.addEventListener('click', (e) => {
      e.stopPropagation();
      confirmDelete(li, book, btnDel, categories);
    });
  }

  if (isAllBooks) {
    let lpTimer = 0;
    let startX = 0;
    let startY = 0;
    let lastPointerType = '';
    const cancelLongPress = () => {
      if (lpTimer) {
        clearTimeout(lpTimer);
        lpTimer = 0;
      }
      if (activeLongPressCancel === cancelLongPress) activeLongPressCancel = null;
    };

    li.addEventListener('pointerdown', (e) => {
      lastPointerType = e.pointerType || '';
      suppressClickUntil = 0;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target.closest('.confirm')) return;
      if (!selectionMode && e.target.closest('.book-actions')) return;
      if (selectionMode) return;
      cancelLongPress();
      startX = e.clientX;
      startY = e.clientY;
      activeLongPressCancel = cancelLongPress;
      lpTimer = setTimeout(() => {
        lpTimer = 0;
        if (activeLongPressCancel === cancelLongPress) activeLongPressCancel = null;
        suppressClickUntil = Date.now() + 800;
        enterSelectionMode(book.id);
      }, 450);
    });

    li.addEventListener('pointermove', (e) => {
      if (!lpTimer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
        cancelLongPress();
      }
    });

    li.addEventListener('pointerup', cancelLongPress);
    li.addEventListener('pointercancel', cancelLongPress);

    li.addEventListener('contextmenu', (e) => {
      if (lastPointerType !== 'mouse' || selectionMode || Date.now() < suppressClickUntil) {
        e.preventDefault();
      }
    });

    li.addEventListener('click', (e) => {
      if (!selectionMode) return;
      if (e.target.closest('.cover-btn') || e.target.closest('.confirm')) return;
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      toggleBookSelection(book.id);
    });
  }

  return li;
}

/** Inline confirm on the cover itself; Keep is focused (the safe choice). */
function confirmDelete(li, book, del, categories) {
  const wasOpenHere = Boolean(li.querySelector('.confirm'));
  closeAllDeleteConfirms();
  if (wasOpenHere) {
    del.blur();
    return;
  }
  del.classList.add('active');
  del.setAttribute('aria-pressed', 'true');
  const keep = el('button', { type: 'button', class: 'no', textContent: t('keep') });
  const yes = el('button', { type: 'button', class: 'yes', textContent: t('delete') });
  const box = el('div', { class: 'confirm', role: 'group', 'aria-label': t('delete_named', book.title || t('untitled')) },
    el('p', { textContent: t('delete_q') }),
    el('p', { class: 'frees', textContent: t('frees', formatSize(book.size ?? 0, uiLanguage())) }),
    yes, keep);
  const close = () => {
    box.remove();
    del.classList.remove('active');
    del.setAttribute('aria-pressed', 'false');
    del.blur();
  };
  keep.addEventListener('click', close);
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); del.focus(); } });
  yes.addEventListener('click', async () => {
    await deleteBookRecord(book, categories, true);
    selectedBookIds.delete(book.id);
    const next = li.nextElementSibling ?? li.previousElementSibling;
    await renderLibrary();
    const target = next && document.querySelector(`[data-id="${CSS.escape(next.dataset.id)}"] .cover-btn`);
    if (target) target.focus();
    else $('lib-menu-btn')?.focus();
  });
  li.append(box);
  keep.focus();
}

async function renderStorage() {
  const storageEl = $('storage');
  if (!storageEl) return;
  try {
    const { usage } = await navigator.storage.estimate();
    storageEl.textContent = formatSize(usage ?? 0, uiLanguage());
  } catch { storageEl.textContent = '—'; }
}

function enableRowDragScroll(row) {
  let state = null;
  let inertiaRaf = 0;
  let suppressClickUntil = 0;

  const stopInertia = () => {
    if (inertiaRaf) {
      cancelAnimationFrame(inertiaRaf);
      inertiaRaf = 0;
    }
    row.classList.remove('is-dragging');
  };

  row.addEventListener('dragstart', (e) => e.preventDefault());

  row.addEventListener('click', (e) => {
    if (performance.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });

  row.addEventListener('wheel', stopInertia, { passive: true });

  row.addEventListener('pointerdown', (e) => {
    // Only intercept mouse pointers so mobile/touch keeps native momentum scrolling.
    if (e.pointerType === 'touch' || e.button !== 0) return;
    if (e.target.closest('.confirm')) return;
    if (row.scrollWidth <= row.clientWidth + 2) return;

    stopInertia();
    const now = performance.now();
    state = {
      id: e.pointerId,
      startX: e.clientX,
      startLeft: row.scrollLeft,
      lastX: e.clientX,
      lastTime: now,
      vx: 0,
      dragged: false,
    };

    const onMove = (ev) => {
      if (!state || ev.pointerId !== state.id) return;
      const dx = ev.clientX - state.startX;
      if (!state.dragged && Math.abs(dx) >= 6) {
        state.dragged = true;
        row.classList.add('is-dragging');
        try { row.setPointerCapture(state.id); } catch {}
      }
      if (!state.dragged) return;
      const tNow = performance.now();
      const dt = tNow - state.lastTime;
      if (dt > 0) {
        const instV = (state.lastX - ev.clientX) / dt;
        state.vx = state.vx * 0.45 + instV * 0.55;
        state.lastX = ev.clientX;
        state.lastTime = tNow;
      }
      row.scrollLeft = state.startLeft - dx;
    };

    const onEnd = (ev) => {
      if (!state || ev.pointerId !== state.id) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      try { if (row.hasPointerCapture(state.id)) row.releasePointerCapture(state.id); } catch {}

      const wasDragged = state.dragged;
      let v = state.vx;
      const freshVelocity = performance.now() - state.lastTime < 90;
      state = null;
      if (!wasDragged) return;

      suppressClickUntil = performance.now() + 120;
      if (freshVelocity && Math.abs(v) > 0.15) {
        let prev = performance.now();
        const step = (ts) => {
          const dt = Math.min(32, ts - prev);
          prev = ts;
          const prevLeft = row.scrollLeft;
          row.scrollLeft += v * dt;
          v *= Math.pow(0.92, dt / 16);
          if (Math.abs(v) > 0.04 && Math.abs(row.scrollLeft - prevLeft) > 0.1) {
            inertiaRaf = requestAnimationFrame(step);
          } else {
            stopInertia();
          }
        };
        inertiaRaf = requestAnimationFrame(step);
      } else {
        stopInertia();
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  });
}

// ---- book finished celebration modal --------------------------------------------
const CELEBRATE_COLORS = ['#ffd166', '#58c97a', '#ff6b6b', '#4da6ff', '#f4a261', '#c084fc', '#ffe58f', '#2ec4b6'];
let celebrateRaf = 0;
let deferredCelebrationJobs = [];
let deferredCelebrationTimer = 0;

function flushDeferredCelebrationJobs() {
  clearTimeout(deferredCelebrationTimer);
  deferredCelebrationTimer = 0;
  if (!deferredCelebrationJobs.length) return;
  const jobs = deferredCelebrationJobs;
  deferredCelebrationJobs = [];
  for (const fn of jobs) {
    try { fn(); } catch {}
  }
}

/**
 * Defer heavy shelf DOM rebuilds while the celebration entrance/burst is running
 * so iPhone WebKit keeps a 100% idle main thread at 60/120fps.
 */
export function deferWhileCelebrating(fn) {
  const modal = $('read-celebration-modal');
  if (!modal || modal.hidden) {
    fn();
    return;
  }
  deferredCelebrationJobs.push(fn);
  clearTimeout(deferredCelebrationTimer);
  deferredCelebrationTimer = setTimeout(flushDeferredCelebrationJobs, 1500);
}

function stopCelebrationConfetti() {
  if (celebrateRaf) {
    cancelAnimationFrame(celebrateRaf);
    celebrateRaf = 0;
  }
  const canvas = $('read-celebration-canvas');
  if (canvas) {
    const c2d = canvas.getContext('2d');
    if (c2d) c2d.clearRect(0, 0, canvas.width, canvas.height);
  }
}

function startCelebrationConfetti() {
  stopCelebrationConfetti();
  const canvas = $('read-celebration-canvas');
  if (!canvas) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;

  const vw = window.innerWidth || 390;
  const vh = window.innerHeight || 844;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(vw * dpr);
  canvas.height = Math.round(vh * dpr);
  const c2d = canvas.getContext('2d');
  if (!c2d) return;

  const coverRect = $('read-celebration-cover')?.getBoundingClientRect();
  const originX = coverRect && coverRect.width > 0 ? coverRect.left + coverRect.width / 2 : vw / 2;
  const originY = coverRect && coverRect.height > 0 ? coverRect.top + coverRect.height * 0.45 : vh * 0.44;
  const spreadScale = Math.min(1.15, Math.max(0.82, vw / 420));

  const particles = [];
  const spawnWave = (count, delaySec, speedMin, speedMax) => {
    for (let i = 0; i < count; i++) {
      const angle = ((i / count) * Math.PI * 2) + (Math.random() - 0.5) * 0.32;
      const speed = (speedMin + Math.random() * (speedMax - speedMin)) * spreadScale;
      const shape = i % 5 === 0 ? 'dot' : (i % 7 === 0 ? 'star' : 'ribbon');
      particles.push({
        x: originX + Math.cos(angle) * 18,
        y: originY + Math.sin(angle) * 18,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - (120 + Math.random() * 140),
        w: shape === 'ribbon' ? (7 + Math.random() * 5) : (5 + Math.random() * 3.5),
        h: shape === 'ribbon' ? (3.5 + Math.random() * 2.5) : 6,
        color: CELEBRATE_COLORS[(i + Math.floor(Math.random() * 3)) % CELEBRATE_COLORS.length],
        shape,
        rot: Math.random() * Math.PI * 2,
        vRot: (Math.random() > 0.5 ? 1 : -1) * (3.2 + Math.random() * 4.8),
        tiltPhase: Math.random() * Math.PI * 2,
        tiltSpeed: 5.5 + Math.random() * 5.5,
        wobblePhase: Math.random() * Math.PI * 2,
        wobbleSpeed: 2.2 + Math.random() * 2.4,
        wobbleAmp: 18 + Math.random() * 26,
        delay: delaySec + Math.random() * 0.08,
        life: 2.25 + Math.random() * 0.85,
        age: 0,
      });
    }
  };

  spawnWave(38, 0.05, 290, 560);
  spawnWave(18, 0.34, 240, 470);

  let prev = performance.now();
  const drawStar = (r) => {
    c2d.beginPath();
    c2d.moveTo(0, -r);
    c2d.quadraticCurveTo(0, 0, r, 0);
    c2d.quadraticCurveTo(0, 0, 0, r);
    c2d.quadraticCurveTo(0, 0, -r, 0);
    c2d.quadraticCurveTo(0, 0, 0, -r);
    c2d.fill();
  };

  const step = (now) => {
    const dt = Math.min(0.05, Math.max(0.001, (now - prev) / 1000));
    prev = now;
    c2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    c2d.clearRect(0, 0, vw, vh);

    const drag = Math.pow(0.945, dt * 60);
    let alive = 0;

    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (p.delay > 0) {
        p.delay -= dt;
        alive++;
        continue;
      }
      p.age += dt;
      if (p.age >= p.life) continue;
      alive++;

      p.vx *= drag;
      p.vy = p.vy * drag + 235 * dt;
      const sway = Math.sin(p.age * p.wobbleSpeed + p.wobblePhase) * p.wobbleAmp * dt;
      p.x += p.vx * dt + sway;
      p.y += p.vy * dt;
      p.rot += p.vRot * dt;

      const fadeIn = Math.min(1, p.age / 0.1);
      const remain = p.life - p.age;
      const fadeOut = remain < 0.75 ? Math.max(0, remain / 0.75) : 1;
      const alpha = fadeIn * fadeOut * fadeOut;
      if (alpha <= 0.01) continue;

      c2d.save();
      c2d.globalAlpha = alpha;
      c2d.translate(p.x, p.y);
      c2d.rotate(p.rot);
      c2d.fillStyle = p.color;

      if (p.shape === 'dot') {
        c2d.beginPath();
        c2d.arc(0, 0, p.w * 0.45, 0, Math.PI * 2);
        c2d.fill();
      } else if (p.shape === 'star') {
        const s = 0.75 + 0.25 * Math.sin(p.age * 8 + p.tiltPhase);
        c2d.scale(s, s);
        drawStar(p.w * 0.68);
      } else {
        const flip = Math.cos(p.age * p.tiltSpeed + p.tiltPhase);
        c2d.scale(1, Math.max(0.22, Math.abs(flip)));
        c2d.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      }
      c2d.restore();
    }

    if (alive > 0) {
      celebrateRaf = requestAnimationFrame(step);
    } else {
      celebrateRaf = 0;
      c2d.clearRect(0, 0, vw, vh);
    }
  };

  celebrateRaf = requestAnimationFrame(step);
}

function buildCelebrationSparkles(container) {
  const frag = document.createDocumentFragment();
  const sparkles = [
    { x: '-104px', y: '-136px', s: 1.15, d: '120ms' },
    { x: '112px', y: '-118px', s: 1.0, d: '320ms' },
    { x: '-120px', y: '-14px', s: 0.9, d: '500ms' },
    { x: '122px', y: '-22px', s: 1.05, d: '240ms' },
    { x: '-96px', y: '82px', s: 0.85, d: '620ms' },
    { x: '104px', y: '74px', s: 0.95, d: '400ms' },
  ];
  for (const sp of sparkles) {
    frag.append(el('span', {
      class: 'celebrate-sparkle',
      textContent: '✦',
      style: `--sx:${sp.x};--sy:${sp.y};--ss:${sp.s};--sd:${sp.d}`,
    }));
  }
  container.replaceChildren(frag);
}

export function closeReadCelebration() {
  const modal = $('read-celebration-modal');
  if (!modal || modal.hidden) return false;
  stopCelebrationConfetti();
  modal.hidden = true;
  modal.classList.remove('is-open');
  if (celebrationCoverUrl) {
    URL.revokeObjectURL(celebrationCoverUrl);
    celebrationCoverUrl = null;
  }
  $('read-celebration-sparkles')?.replaceChildren();
  syncHomeScrollLock();
  flushDeferredCelebrationJobs();
  const prev = celebrationTrigger;
  celebrationTrigger = null;
  if (prev?.isConnected) prev.focus({ preventScroll: true });
  return true;
}

export function openReadCelebration(book, { readCount = 0 } = {}) {
  const modal = $('read-celebration-modal');
  if (!modal || !book || $('library')?.hidden) return;
  stopCelebrationConfetti();
  if (celebrationCoverUrl) {
    URL.revokeObjectURL(celebrationCoverUrl);
    celebrationCoverUrl = null;
  }
  celebrationTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const title = book.title || t('untitled');
  const author = book.creator || '';
  const coverFrame = $('read-celebration-cover');
  if (coverFrame) {
    let img;
    let isFallback = false;
    if (typeof book.cover === 'string' && book.cover.startsWith('data:')) {
      img = el('img', { src: book.cover, alt: title });
    } else if (book.cover instanceof Blob && book.cover.size > 0) {
      celebrationCoverUrl = URL.createObjectURL(book.cover);
      img = el('img', { src: celebrationCoverUrl, alt: title });
      img.addEventListener('error', () => {
        img.src = 'icons/icon.svg';
        coverFrame.classList.add('is-fallback');
      }, { once: true });
    } else {
      isFallback = true;
      img = el('img', { src: 'icons/icon.svg', alt: title });
    }
    coverFrame.classList.toggle('is-fallback', isFallback);
    coverFrame.replaceChildren(img, el('span', { class: 'celebrate-sheen', 'aria-hidden': 'true' }));
  }

  const checkEl = $('read-celebration-check');
  if (checkEl) checkEl.replaceChildren(icon('checkDouble', 20));
  if ($('read-celebration-badge')) $('read-celebration-badge').textContent = t('celebrate_badge');
  if ($('read-celebration-title')) $('read-celebration-title').textContent = title;
  const authorEl = $('read-celebration-author');
  if (authorEl) {
    authorEl.textContent = author;
    authorEl.hidden = !author;
  }
  const subEl = $('read-celebration-sub');
  if (subEl) {
    subEl.textContent = readCount > 0 ? tn('celebrate_count', readCount) : t('celebrate_sub');
  }
  if ($('read-celebration-ok')) $('read-celebration-ok').textContent = t('celebrate_ok');

  const sparkles = $('read-celebration-sparkles');
  if (sparkles) buildCelebrationSparkles(sparkles);

  modal.classList.remove('is-open');
  modal.hidden = false;
  void modal.offsetWidth;
  modal.classList.add('is-open');
  syncHomeScrollLock();
  startCelebrationConfetti();
  $('read-celebration-ok')?.focus({ preventScroll: true });
}

// ---- library category breakdown (inside hamburger menu drawer) -----------
function renderLibraryInfoCounts(books, posByBook, categories) {
  let reading = 0;
  let toRead = 0;
  let read = 0;
  for (const b of books) {
    const cat = resolveCategory(b.id, posByBook?.get(b.id), categories);
    if (cat === 'reading') reading++;
    else if (cat === 'to_read') toRead++;
    else if (cat === 'read') read++;
  }
  const setCount = (id, count) => {
    const node = $(id);
    if (node) node.textContent = tn('books_count', count);
  };
  setCount('lib-info-books', books.length);
  setCount('lib-info-reading', reading);
  setCount('lib-info-to-read', toRead);
  setCount('lib-info-read', read);
  cachedReadCount = read;
  const celebModal = $('read-celebration-modal');
  const celebSub = $('read-celebration-sub');
  if (celebModal && !celebModal.hidden && celebSub && read > 0) {
    celebSub.textContent = tn('celebrate_count', read);
  }
}

// ---- export / import helper ---------------------------------------------
async function busy(fn) {
  return fn();
}

/** Merge a .readpane file into the library; says what came in, or why nothing did. */
export async function importFile(file) {
  const lang = uiLanguage();
  let estimate = null;
  try { estimate = await navigator.storage.estimate(); } catch { /* unknown: the writes still catch quota */ }
  await busy(async () => {
    try {
      const r = await importLibrary(ctx.store, file, estimate);
      window.__rp.imported = r;
      await renderLibrary();
      const details = [
        r.bookmarks && tn('import_bookmarks', r.bookmarks),
        r.highlights && tn('import_highlights', r.highlights),
        r.kept && tn('import_kept', r.kept),
      ].filter(Boolean);
      showToast({ text: tn('import_books', r.books), details });
    } catch (e) {
      const code = e.code === 'no-room' || e.code === 'newer' ? e.code : errorCode(e) === 'quota' ? 'quota' : 'not-library';
      window.__rp.imported = { error: code };
      if (code === 'quota') await renderLibrary(); // the books written before the disk filled up are in
      const text = {
        'no-room': t('import_no_room', formatSize(e.need ?? 0, lang), formatSize(e.free ?? 0, lang)),
        newer: t('import_newer'),
        quota: t('import_quota'),
        'not-library': t('import_bad', file.name ?? ''),
      }[code];
      showToast({ level: 'error', text, details: [t(code === 'not-library' || code === 'newer' ? 'import_bad_next' : 'import_no_room_next')] });
    }
  });
}

// ---- render ----------------------------------------------------------------------------
let syncDone = false;
async function syncFromLibros(store) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const current = await store.listBooks();
    const alreadySynced = await store.getSetting('libros_synced', false);
    if (current.length > 0 || alreadySynced) {
      if (!alreadySynced && current.length > 0) {
        await store.setSetting('libros_synced', true);
      }
      return false;
    }
  } catch {
    return false;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  try {
    let res = await fetch('/api/libros', { signal: ac.signal });
    if (!res.ok) res = await fetch('/api/books', { signal: ac.signal });
    if (!res.ok) return false;
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) return false;

    const current = await store.listBooks();
    if (current.length > 0) {
      await store.setSetting('libros_synced', true);
      return false;
    }
    const currentIds = new Set(current.map((b) => b.id).filter(Boolean));
    const currentFiles = new Set(current.map((b) => (b.fileName || '').toLowerCase()));
    let anyAdded = false;

    for (const item of list) {
      if ((item.id && currentIds.has(item.id)) || currentFiles.has((item.name || '').toLowerCase())) continue;
      try {
        const fileRes = await fetch(item.url || `/libros/${encodeURIComponent(item.name)}`);
        if (!fileRes.ok) continue;
        const blob = await fileRes.blob();
        const file = new File([blob], item.name, { type: blob.type });
        if (window.__rp?.importBookOnly) {
          const ok = await window.__rp.importBookOnly(file);
          if (ok) {
            anyAdded = true;
            if (item.id) currentIds.add(item.id);
          }
        }
      } catch (e) {
        console.warn('Error syncing book from /libros:', item.name, e);
      }
    }
    await store.setSetting('libros_synced', true);
    return anyAdded;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let currentSortBy = 'date';
let currentSortDir = 'desc';
let sortLoaded = false;

const normSearch = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function sortAllBooks(list, sortBy, sortDir) {
  const lang = uiLanguage();
  const dir = sortDir === 'asc' ? 1 : -1;
  const cmpStr = (a, b) => a.localeCompare(b, lang, { sensitivity: 'base', numeric: true });
  return [...list].sort((a, b) => {
    const titleA = a.title || t('untitled');
    const titleB = b.title || t('untitled');
    if (sortBy === 'title') {
      const c = cmpStr(titleA, titleB) * dir;
      return c !== 0 ? c : ((b.addedAt ?? 0) - (a.addedAt ?? 0));
    }
    if (sortBy === 'author') {
      const authA = (a.creator || '').trim();
      const authB = (b.creator || '').trim();
      if (!authA && authB) return 1;
      if (authA && !authB) return -1;
      const c = cmpStr(authA, authB) * dir;
      return c !== 0 ? c : cmpStr(titleA, titleB);
    }
    // 'date' (fecha de importación)
    const dateA = a.addedAt ?? 0;
    const dateB = b.addedAt ?? 0;
    if (dateA !== dateB) return (dateA - dateB) * dir;
    return cmpStr(titleA, titleB);
  });
}

let renderSeq = 0;
let hasRenderedShelf = false;
const renderedEffectiveCats = new Map();

export async function renderLibrary() {
  const { store } = ctx;
  const seq = ++renderSeq;
  if (!syncDone) {
    syncDone = true;
    const added = await syncFromLibros(store);
    if (added) {
      return renderLibrary();
    }
  }
  if (seq !== renderSeq) return;
  if (!sortLoaded) {
    sortLoaded = true;
    const savedSort = await store.getSetting('books_sort', null);
    if (savedSort && savedSort.sortBy) {
      currentSortBy = savedSort.sortBy;
      currentSortDir = savedSort.sortDir || (currentSortBy === 'date' ? 'desc' : 'asc');
    }
  }
  const [books, positions, stats, categories] = await Promise.all([
    store.listBooks(),
    store.listPositions(),
    store.listStats(),
    store.getSetting('book_categories', {})
  ]);
  if (seq !== renderSeq) return;
  const oldUrls = urls;
  urls = [];
  const byId = new Map(positions.map((p) => [p.bookId, p]));
  const statOf = new Map(stats.map((s) => [s.bookId, s]));
  latestPosByBook.clear();
  for (const [k, v] of byId) latestPosByBook.set(k, v);
  latestStatByBook.clear();
  for (const [k, v] of statOf) latestStatByBook.set(k, v);
  const has = books.length > 0;
  $('first-run').hidden = has;
  $('shelf').hidden = !has;
  if ($('open-top')) $('open-top').hidden = !has;
  if ($('shelf-search-wrap')) $('shelf-search-wrap').hidden = !has;
  $('shelf-count').textContent = has ? tn('books_count', books.length) : '';

  const shelfSections = $('shelf-sections');

  if (!has) {
    hasRenderedShelf = false;
    renderedEffectiveCats.clear();
    allTodosBooks = [];
    currentCategories = {};
    exitSelectionMode();
    if (shelfSections) shelfSections.replaceChildren();
    for (const u of oldUrls) URL.revokeObjectURL(u);
    renderLibraryInfoCounts([], byId, currentCategories);
    await renderStorage();
    window.__rp.libraryReady = true;
    requestAnimationFrame(updateLibScrollbar);
    return;
  }

  const rawQuery = ($('shelf-search')?.value || '').trim();
  const q = normSearch(rawQuery);
  const clearBtn = $('shelf-search-clear');
  if (clearBtn) clearBtn.hidden = !rawQuery;

  const filteredBooks = q
    ? books.filter((b) => normSearch(b.title || t('untitled')).includes(q) || normSearch(b.creator || '').includes(q))
    : books;

  // Organizar libros en las categorías:
  // 1. Leyendo ahora
  // 2. Por leer
  // 3. Leídos
  // 4. Todos (todos los libros, aunque estén en otra categoría)
  const groups = {
    reading: [],
    to_read: [],
    read: [],
    all_books: sortAllBooks(filteredBooks, currentSortBy, currentSortDir)
  };
  allTodosBooks = groups.all_books;
  currentCategories = categories || {};
  const visibleIds = new Set(allTodosBooks.map((b) => b.id));
  for (const id of [...selectedBookIds]) {
    if (!visibleIds.has(id)) selectedBookIds.delete(id);
  }
  if (selectionMode && !selectedBookIds.size) selectionMode = false;

  for (const b of filteredBooks) {
    const cat = resolveCategory(b.id, byId.get(b.id), categories);
    if (cat === 'reading' || cat === 'to_read' || cat === 'read') {
      groups[cat].push(b);
    }
  }

  const CAT_CONFIG = [
    { id: 'reading', label: t('cat_reading'), icon: 'book', emptyKey: 'empty_reading' },
    { id: 'to_read', label: t('cat_to_read'), icon: 'clock', emptyKey: 'empty_to_read' },
    { id: 'read', label: t('cat_read'), icon: 'checkDouble', emptyKey: 'empty_read' },
    { id: 'all_books', label: t('cat_all_books'), icon: 'books', emptyKey: 'empty_all_books' },
  ];

  function buildSortControls() {
    const sortOptions = [
      { id: 'title', label: t('sort_title'), defaultDir: 'asc' },
      { id: 'author', label: t('sort_author'), defaultDir: 'asc' },
      { id: 'date', label: t('sort_date'), defaultDir: 'desc' },
    ];
    return el('div', { class: 'shelf-sort-bar', role: 'group', 'aria-label': t('sort_by') },
      el('span', { class: 'shelf-sort-label', textContent: t('sort_by') }),
      ...sortOptions.map((opt) => {
        const isActive = currentSortBy === opt.id;
        const arrow = isActive ? (currentSortDir === 'asc' ? ' ↑' : ' ↓') : '';
        const btn = el('button', {
          type: 'button',
          class: `shelf-sort-btn${isActive ? ' active' : ''}`,
          'aria-pressed': String(isActive),
          textContent: `${opt.label}${arrow}`
        });
        btn.addEventListener('click', async () => {
          if (currentSortBy === opt.id) {
            currentSortDir = currentSortDir === 'asc' ? 'desc' : 'asc';
          } else {
            currentSortBy = opt.id;
            currentSortDir = opt.defaultDir;
          }
          await store.setSetting('books_sort', { sortBy: currentSortBy, sortDir: currentSortDir });
          await renderLibrary();
        });
        return btn;
      })
    );
  }

  function renderSections() {
    if (!shelfSections) return;
    if (q && filteredBooks.length === 0) {
      shelfSections.replaceChildren(
        el('div', { class: 'shelf-cat-empty' },
          el('p', { class: 'empty-text', textContent: t('no_results', rawQuery) })
        )
      );
      return;
    }

    const sectionElements = [];

    for (const cat of CAT_CONFIG) {
      const catBooks = groups[cat.id];
      if (cat.id !== 'all_books' && !catBooks.length) {
        continue;
      }

      const isAllBooks = cat.id === 'all_books';
      const isRow = !isAllBooks;

      let content;
      let rowNav = null;

      if (catBooks.length > 0) {
        content = el('ul', { class: isRow ? 'books books-row' : 'books books-all' },
          ...catBooks.map((b) => bookItem(b, byId.get(b.id), statOf.get(b.id), cat.id, categories))
        );
        if (isRow) {
          const btnPrev = el('button', {
            type: 'button',
            class: 'icon-btn row-scroll-btn prev',
            'aria-label': t('previous_page'),
            title: t('previous_page')
          }, icon('prev', 16));
          const btnNext = el('button', {
            type: 'button',
            class: 'icon-btn row-scroll-btn next',
            'aria-label': t('next_page'),
            title: t('next_page')
          }, icon('next', 16));

          const updateRowNav = () => {
            const maxScroll = content.scrollWidth - content.clientWidth;
            const canScroll = maxScroll > 4;
            rowNav.hidden = !canScroll;
            if (canScroll) {
              btnPrev.disabled = content.scrollLeft <= 2;
              btnNext.disabled = content.scrollLeft >= maxScroll - 2;
            }
          };

          btnPrev.addEventListener('click', () => {
            content.scrollBy({ left: -Math.max(260, Math.round(content.clientWidth * 0.7)), behavior: 'smooth' });
          });
          btnNext.addEventListener('click', () => {
            content.scrollBy({ left: Math.max(260, Math.round(content.clientWidth * 0.7)), behavior: 'smooth' });
          });
          content.addEventListener('scroll', updateRowNav, { passive: true });
          if (window.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches) {
            enableRowDragScroll(content);
          }
          requestAnimationFrame(updateRowNav);

          rowNav = el('div', { class: 'row-scroll-nav', hidden: true }, btnPrev, btnNext);
        }
      } else {
        content = el('div', { class: 'shelf-cat-empty' },
          el('p', { class: 'empty-text', textContent: t(cat.emptyKey) })
        );
      }

      const headRight = isAllBooks ? buildSortControls() : rowNav;

      const head = el('div', { class: 'shelf-section-head' },
        el('h3', { class: 'shelf-section-title' },
          el('span', { class: 'shelf-section-icon' }, icon(cat.icon, 17)),
          el('span', { textContent: cat.label }),
          el('span', { class: 'shelf-section-count', textContent: String(catBooks.length) })
        ),
        headRight
      );

      const sectionAttrs = {
        class: `shelf-section${isAllBooks ? ' shelf-section-all' : ' shelf-section-row'}`,
        dataset: { cat: cat.id }
      };
      if (isAllBooks) sectionAttrs.id = 'todos';

      sectionElements.push(el('div', sectionAttrs, head, content));
    }

    shelfSections.replaceChildren(...sectionElements);
  }

  renderSections();
  syncBatchSelectionUI();
  for (const u of oldUrls) URL.revokeObjectURL(u);
  renderedEffectiveCats.clear();
  for (const b of filteredBooks) {
    renderedEffectiveCats.set(b.id, resolveCategory(b.id, byId.get(b.id), categories));
  }
  hasRenderedShelf = true;
  renderLibraryInfoCounts(books, byId, currentCategories);
  await renderStorage();
  window.__rp.libraryReady = true;
  requestAnimationFrame(updateLibScrollbar);
}

/** Update only the closed book card's progress in Home when its shelf category didn't change, saving battery & image decodes. */
export async function refreshBookInLibrary(bookId) {
  const { store } = ctx;
  if (!store || !bookId || !hasRenderedShelf || !$('shelf-sections')?.childElementCount) {
    return renderLibrary();
  }
  const [pos, stat, categories] = await Promise.all([
    store.getPosition(bookId),
    store.getStats(bookId),
    store.getSetting('book_categories', {})
  ]);
  if (pos) latestPosByBook.set(bookId, pos); else latestPosByBook.delete(bookId);
  if (stat) latestStatByBook.set(bookId, stat); else latestStatByBook.delete(bookId);
  const nextCat = resolveCategory(bookId, pos, categories);
  if (renderedEffectiveCats.get(bookId) !== nextCat) {
    return renderLibrary();
  }
  const pct = pos ? percent(pos.progress ?? 0) : 0;
  const pctText = `${pct}%`;
  const hasProg = pct > 0;
  const isDone = pct >= 100;
  const label = readLabel(pos);
  const cards = document.querySelectorAll(`#shelf-sections [data-id="${CSS.escape(bookId)}"]`);
  if (!cards.length) return renderLibrary();
  for (const card of cards) {
    const pctEl = card.querySelector('.meta-pct');
    if (pctEl && pctEl.textContent !== pctText) pctEl.textContent = pctText;
    const readLine = card.querySelector('.read-line');
    if (readLine) {
      readLine.classList.toggle('has-progress', hasProg);
      readLine.classList.toggle('is-complete', isDone);
      const fill = readLine.firstElementChild;
      if (fill) fill.style.width = `${pct}%`;
    }
    const coverBtn = card.querySelector('.cover-btn');
    if (coverBtn) {
      const title = card.querySelector('.title')?.textContent || t('untitled');
      coverBtn.setAttribute('aria-label', pos ? t('continue_book', title, label) : t('open_named', title));
    }
    const row = card.closest('.books.books-row');
    if (row) {
      if (row.firstElementChild !== card) row.prepend(card);
      if (row.scrollLeft !== 0) {
        row.scrollLeft = 0;
        row.dispatchEvent(new Event('scroll'));
      }
    }
  }
  window.__rp.libraryReady = true;
  requestAnimationFrame(updateLibScrollbar);
}

let drawerCloseTimer = 0;

function resetDrawerScroll(drawer) {
  if (!drawer) return;
  drawer.scrollTop = 0;
  const panel = drawer.querySelector('.lib-drawer-panel');
  const body = drawer.querySelector('.lib-drawer-body');
  if (panel) panel.scrollTop = 0;
  if (body) body.scrollTop = 0;
}

export function closeLibraryDrawer(immediate = false) {
  const drawer = $('lib-drawer');
  const menuBtn = $('lib-menu-btn');
  drawerOpenState = false;
  syncHomeScrollLock();
  if (!drawer || drawer.hidden) return;
  clearTimeout(drawerCloseTimer);
  drawer.classList.remove('dragging');
  const panel = drawer.querySelector('.lib-drawer-panel');
  const backdrop = drawer.querySelector('.lib-drawer-backdrop');
  const dd = $('lib-theme-dropdown');
  const toggle = $('lib-theme-toggle');
  if (dd) dd.classList.remove('open');
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
  drawer.classList.remove('open');
  if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
  if (immediate) {
    if (panel) panel.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
    resetDrawerScroll(drawer);
    drawer.hidden = true;
    return;
  }
  if (panel && panel.style.transform) {
    void panel.offsetWidth;
    panel.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
  } else if (backdrop) {
    backdrop.style.opacity = '';
  }
  const finish = () => {
    clearTimeout(drawerCloseTimer);
    if (!drawer.classList.contains('open')) {
      resetDrawerScroll(drawer);
      drawer.hidden = true;
      if (!$('library')?.hidden) syncThemeColorMeta();
    }
  };
  panel?.addEventListener('transitionend', finish, { once: true });
  drawerCloseTimer = setTimeout(finish, 260);
}

function openLibraryDrawer() {
  const drawer = $('lib-drawer');
  const menuBtn = $('lib-menu-btn');
  if (!drawer) return;
  clearTimeout(drawerCloseTimer);
  drawer.classList.remove('dragging');
  const panel = drawer.querySelector('.lib-drawer-panel');
  const backdrop = drawer.querySelector('.lib-drawer-backdrop');
  const dd = $('lib-theme-dropdown');
  const toggle = $('lib-theme-toggle');
  if (dd) dd.classList.remove('open');
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
  renderStorage();
  const fromDrag = Boolean(panel && panel.style.transform);
  drawer.hidden = false;
  resetDrawerScroll(drawer);
  if (fromDrag) {
    void panel.offsetWidth;
    drawer.classList.add('open');
    panel.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
  } else {
    requestAnimationFrame(() => requestAnimationFrame(() => drawer.classList.add('open')));
  }
  if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');
  drawerOpenState = true;
  syncHomeScrollLock();
  $('lib-drawer-close')?.focus({ preventScroll: true });
  requestAnimationFrame(() => resetDrawerScroll(drawer));
}

function initDrawerEdgeSwipe() {
  const lib = $('library');
  const drawer = $('lib-drawer');
  if (!lib || !drawer) return;
  const panel = drawer.querySelector('.lib-drawer-panel');
  const backdrop = drawer.querySelector('.lib-drawer-backdrop');
  if (!panel) return;

  const EDGE_ZONE = 36;
  let state = null; // { mode: 'open'|'close', active, pointerId, touchId, startX, startY, lastX, lastAt, prevX, prevAt, panelW, progress }

  const resetInline = () => {
    panel.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
  };

  const canStartOpen = (x, target) => {
    if (lib.hidden || !drawer.hidden) return false;
    if ($('meta-modal') && !$('meta-modal').hidden) return false;
    if ($('loading-overlay') && !$('loading-overlay').hidden) return false;
    if (target?.closest?.('input, textarea, select, .lib-scrollbar')) return false;
    const safeLeft = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-left')) || 0;
    return x <= EDGE_ZONE + safeLeft;
  };

  const startTrack = (x, y, mode, ids, target) => {
    if (mode === 'open' && !canStartOpen(x, target)) return false;
    if (mode === 'close' && (drawer.hidden || !drawer.classList.contains('open'))) return false;
    if (mode === 'close' && target?.closest?.('input, textarea, select')) return false;
    const now = performance.now();
    state = {
      mode,
      active: false,
      pointerId: ids.pointerId ?? null,
      touchId: ids.touchId ?? null,
      startX: x,
      startY: y,
      lastX: x,
      lastAt: now,
      prevX: x,
      prevAt: now,
      panelW: panel.offsetWidth || 300,
      progress: mode === 'open' ? 0 : 1,
    };
    return true;
  };

  const updateTrack = (x, y, prevent) => {
    if (!state) return;
    const dx = x - state.startX;
    const dy = y - state.startY;
    if (!state.active) {
      if (Math.hypot(dx, dy) < 8) return;
      const validDir = state.mode === 'open' ? dx > 0 : dx < 0;
      if (!validDir || Math.abs(dy) >= Math.abs(dx) * 0.9) {
        state = null;
        return;
      }
      state.active = true;
      activeLongPressCancel?.();
      clearTimeout(drawerCloseTimer);
      if (state.mode === 'open') {
        renderStorage();
        drawer.hidden = false;
        resetDrawerScroll(drawer);
      }
      state.panelW = panel.offsetWidth || 300;
      drawer.classList.add('dragging');
    }
    prevent?.();
    const now = performance.now();
    if (now - state.lastAt > 12) {
      state.prevX = state.lastX;
      state.prevAt = state.lastAt;
      state.lastX = x;
      state.lastAt = now;
    }
    const base = state.mode === 'open' ? 0 : 1;
    const progress = Math.max(0, Math.min(1, base + dx / state.panelW));
    state.progress = progress;
    const tx = (progress - 1) * state.panelW;
    panel.style.transform = `translate3d(${tx.toFixed(1)}px, 0, 0)`;
    if (backdrop) backdrop.style.opacity = String(progress.toFixed(3));
  };

  const finishTrack = () => {
    if (!state) return;
    const cur = state;
    state = null;
    if (!cur.active) return;
    const dt = Math.max(1, performance.now() - cur.prevAt);
    const vx = (cur.lastX - cur.prevX) / dt; // px/ms
    const shouldOpen = cur.mode === 'open'
      ? (cur.progress >= 0.3 || (vx > 0.35 && cur.progress > 0.06))
      : !(cur.progress <= 0.7 || (vx < -0.35 && cur.progress < 0.94));
    drawer.classList.remove('dragging');
    if (shouldOpen) {
      openLibraryDrawer();
    } else {
      closeLibraryDrawer();
    }
  };

  const findTouch = (list, tid) => {
    for (let i = 0; list && i < list.length; i++) {
      if (list[i].identifier === tid) return list[i];
    }
    return null;
  };

  const onWinTouchMove = (e) => {
    if (!state || state.touchId === null) return;
    const t0 = findTouch(e.changedTouches, state.touchId) || findTouch(e.touches, state.touchId);
    if (!t0) return;
    updateTrack(t0.clientX, t0.clientY, () => {
      if (e.cancelable) e.preventDefault();
    });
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

  window.addEventListener('touchstart', (e) => {
    if (state || e.touches.length > 1) return;
    const t0 = e.changedTouches?.[0] || e.touches?.[0];
    if (!t0) return;
    const mode = (!drawer.hidden && drawer.classList.contains('open')) ? 'close' : 'open';
    if (startTrack(t0.clientX, t0.clientY, mode, { touchId: t0.identifier }, e.target)) {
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

  // Mouse / stylus drag support from left edge
  window.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || e.button !== 0 || state) return;
    const mode = (!drawer.hidden && drawer.classList.contains('open')) ? 'close' : 'open';
    startTrack(e.clientX, e.clientY, mode, { pointerId: e.pointerId }, e.target);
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
    if (state?.active) {
      drawer.classList.remove('dragging');
      resetInline();
      closeLibraryDrawer(true);
    }
    state = null;
  });
}

function updateLibScrollbar() {
  const sb = $('lib-scrollbar');
  const track = $('lib-scrollbar-track');
  const thumb = $('lib-scrollbar-thumb');
  const libEl = $('library');
  if (!sb || !track || !thumb || !libEl || libEl.hidden) {
    if (sb) sb.hidden = true;
    return;
  }
  const head = libEl.querySelector('.lib-head');
  if (head) {
    const h = Math.round(head.getBoundingClientRect().height);
    if (h > 0) sb.style.setProperty('--lib-head-h', `${h}px`);
  }
  const doc = document.scrollingElement || document.documentElement;
  const viewH = window.innerHeight || doc.clientHeight;
  const scrollH = doc.scrollHeight;
  const maxScroll = Math.max(0, scrollH - viewH);
  if (maxScroll <= 16) {
    sb.hidden = true;
    return;
  }
  sb.hidden = false;
  const trackH = track.clientHeight;
  if (trackH <= 0) return;
  const ratio = viewH / scrollH;
  const thumbH = Math.max(30, Math.min(Math.round(trackH * 0.65), Math.round(trackH * ratio)));
  const maxThumbTop = Math.max(1, trackH - thumbH);
  const currentScroll = window.scrollY || doc.scrollTop || 0;
  const progress = Math.max(0, Math.min(1, currentScroll / maxScroll));
  const thumbTop = progress * maxThumbTop;
  thumb.style.height = `${thumbH}px`;
  thumb.style.transform = `translate3d(0, ${thumbTop.toFixed(2)}px, 0)`;
}

function initLibScrollbar() {
  const sb = $('lib-scrollbar');
  const track = $('lib-scrollbar-track');
  const thumb = $('lib-scrollbar-thumb');
  if (!sb || !track || !thumb) return;

  let dragging = false;
  let dragMode = null; // 'touch' | 'pointer'
  let activePointerId = null;
  let activeTouchId = null;
  let grabOffset = 0;
  let dragMetrics = null;
  let pendingClientY = null;
  let rafId = 0;

  const findTouchById = (touchList, targetId) => {
    if (!touchList || targetId === null) return null;
    for (let i = 0; i < touchList.length; i++) {
      if (touchList[i].identifier === targetId) return touchList[i];
    }
    return null;
  };

  const applyScrollClientY = (clientY) => {
    const doc = document.scrollingElement || document.documentElement;
    const m = dragMetrics;
    const trackTop = m ? m.trackTop : track.getBoundingClientRect().top;
    const travel = m ? m.travel : Math.max(1, track.clientHeight - (thumb.offsetHeight || 30));
    const maxScroll = m ? m.maxScroll : Math.max(0, doc.scrollHeight - (window.innerHeight || doc.clientHeight));
    if (maxScroll <= 0) return;
    const thumbTop = Math.max(0, Math.min(travel, clientY - trackTop - grabOffset));
    const frac = thumbTop / travel;
    const targetTop = frac * maxScroll;
    thumb.style.transform = `translate3d(0, ${thumbTop.toFixed(2)}px, 0)`;
    doc.scrollTop = targetTop;
    try {
      window.scrollTo({ top: targetTop, behavior: 'instant' });
    } catch {
      window.scrollTo(0, targetTop);
    }
  };

  const flushScheduledMove = () => {
    rafId = 0;
    if (!dragging || pendingClientY === null) return;
    const y = pendingClientY;
    pendingClientY = null;
    applyScrollClientY(y);
  };

  const scheduleMove = (clientY) => {
    pendingClientY = clientY;
    if (!rafId) {
      rafId = requestAnimationFrame(flushScheduledMove);
    }
  };

  const beginDrag = (clientY, mode, { pointerId = null, touchId = null } = {}) => {
    const doc = document.scrollingElement || document.documentElement;
    const trackRect = track.getBoundingClientRect();
    const thumbRect = thumb.getBoundingClientRect();
    const thumbH = thumbRect.height || thumb.offsetHeight || 30;
    const viewH = window.innerHeight || doc.clientHeight;
    const maxScroll = Math.max(0, doc.scrollHeight - viewH);
    if (maxScroll <= 0 || trackRect.height <= 0) return;

    dragging = true;
    dragMode = mode;
    activePointerId = pointerId;
    activeTouchId = touchId;
    dragMetrics = {
      trackTop: trackRect.top,
      travel: Math.max(1, trackRect.height - thumbH),
      maxScroll
    };

    sb.classList.add('dragging');
    document.body?.classList.add('lib-scroll-dragging');

    if (clientY >= thumbRect.top - 16 && clientY <= thumbRect.bottom + 16) {
      grabOffset = Math.max(0, Math.min(thumbH, clientY - thumbRect.top));
    } else {
      grabOffset = thumbH / 2;
      applyScrollClientY(clientY);
    }
  };

  const finishDrag = () => {
    if (!dragging) return;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (pendingClientY !== null) {
      applyScrollClientY(pendingClientY);
      pendingClientY = null;
    }
    dragging = false;
    dragMode = null;
    activeTouchId = null;
    dragMetrics = null;
    if (activePointerId !== null) {
      try { sb.releasePointerCapture?.(activePointerId); } catch {}
      activePointerId = null;
    }
    sb.classList.remove('dragging');
    document.body?.classList.remove('lib-scroll-dragging');
    requestAnimationFrame(updateLibScrollbar);
  };

  const onTouchMove = (e) => {
    if (!dragging || dragMode !== 'touch') return;
    const touch = findTouchById(e.changedTouches, activeTouchId) || findTouchById(e.touches, activeTouchId);
    if (!touch) return;
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    scheduleMove(touch.clientY);
  };

  let winTouchMoveAttached = false;
  const attachWinTouchMove = () => {
    if (winTouchMoveAttached) return;
    winTouchMoveAttached = true;
    window.addEventListener('touchmove', onTouchMove, { passive: false });
  };
  const detachWinTouchMove = () => {
    if (!winTouchMoveAttached) return;
    winTouchMoveAttached = false;
    window.removeEventListener('touchmove', onTouchMove);
  };

  const onTouchEnd = (e) => {
    if (dragMode !== 'touch') return;
    if (activeTouchId !== null && !findTouchById(e.changedTouches, activeTouchId)) return;
    detachWinTouchMove();
    finishDrag();
  };

  // Native touch listeners with passive:false on the rail only (window listener attached only during active drag)
  sb.addEventListener('touchstart', (e) => {
    const touch = e.changedTouches?.[0] || e.touches?.[0];
    if (!touch) return;
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    beginDrag(touch.clientY, 'touch', { touchId: touch.identifier });
    if (dragging) attachWinTouchMove();
  }, { passive: false });

  sb.addEventListener('touchmove', onTouchMove, { passive: false });
  sb.addEventListener('touchend', onTouchEnd, { passive: true });
  window.addEventListener('touchend', onTouchEnd, { passive: true });
  sb.addEventListener('touchcancel', onTouchEnd, { passive: true });
  window.addEventListener('touchcancel', onTouchEnd, { passive: true });

  // Pointer events for mouse / stylus / hybrid browsers
  sb.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || dragging) return;
    e.preventDefault();
    sb.setPointerCapture?.(e.pointerId);
    beginDrag(e.clientY, 'pointer', { pointerId: e.pointerId });
  });

  window.addEventListener('pointermove', (e) => {
    if (!dragging || dragMode !== 'pointer' || e.pointerId !== activePointerId) return;
    e.preventDefault();
    scheduleMove(e.clientY);
  });

  window.addEventListener('pointerup', (e) => {
    if (dragMode === 'pointer' && e.pointerId === activePointerId) finishDrag();
  });

  window.addEventListener('pointercancel', (e) => {
    if (dragMode === 'pointer' && e.pointerId === activePointerId) finishDrag();
  });

  window.addEventListener('scroll', () => {
    if (activeLongPressCancel) activeLongPressCancel();
    if (!dragging) requestAnimationFrame(updateLibScrollbar);
  }, { passive: true });
  window.addEventListener('resize', () => requestAnimationFrame(updateLibScrollbar), { passive: true });
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (!dragging) requestAnimationFrame(updateLibScrollbar);
    });
    const libMain = document.querySelector('#library .lib-main');
    if (libMain) ro.observe(libMain);
  }
}

export function initLibrary(c) {
  ctx = c;
  window.addEventListener('rp-book-saved', () => { syncDone = false; renderLibrary(); });
  window.addEventListener('rp-reload-library', () => { syncDone = false; renderLibrary(); });
  const brand = $('brand'); if (brand) brand.prepend(logo(28));
  const appVerEl = $('app-version'); if (appVerEl && window.APP_VERSION) appVerEl.textContent = window.APP_VERSION;
  const dropArtEl = $('drop-art'); if (dropArtEl) dropArtEl.append(dropArt());

  const searchIconEl = $('shelf-search-icon');
  if (searchIconEl) searchIconEl.replaceChildren(icon('search', 16));
  const searchInput = $('shelf-search');
  const searchClear = $('shelf-search-clear');
  if (searchClear) {
    searchClear.replaceChildren(icon('close', 14));
    searchClear.addEventListener('click', () => {
      if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
      }
      renderLibrary();
    });
  }
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      renderLibrary();
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && searchInput.value) {
        e.stopPropagation();
        searchInput.value = '';
        renderLibrary();
      }
    });
  }
  const firstRun = $('first-run');
  if (firstRun) {
    firstRun.tabIndex = 0;
    firstRun.style.cursor = 'pointer';
    firstRun.addEventListener('click', () => ctx.pickFile());
    firstRun.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        ctx.pickFile();
      }
    });
  }
  const noticeClose = $('notice-close'); if (noticeClose) { noticeClose.append(icon('close', 16)); noticeClose.addEventListener('click', hideNotice); }
  const menuBtn = $('lib-menu-btn');
  if (menuBtn) {
    menuBtn.addEventListener('click', () => openLibraryDrawer());
  }
  const drawerClose = $('lib-drawer-close');
  if (drawerClose) {
    drawerClose.addEventListener('click', () => closeLibraryDrawer());
  }
  const drawerBackdrop = $('lib-drawer-backdrop');
  if (drawerBackdrop) {
    drawerBackdrop.addEventListener('click', () => closeLibraryDrawer());
    drawerBackdrop.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
    drawerBackdrop.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
  }
  const drawerAddIcon = $('lib-drawer-add-icon');
  if (drawerAddIcon) drawerAddIcon.replaceChildren(icon('plus', 18));
  const drawerAdd = $('lib-drawer-add');
  if (drawerAdd) {
    drawerAdd.addEventListener('click', () => {
      closeLibraryDrawer(true);
      ctx.pickFile();
    });
    drawerAdd.addEventListener('dragenter', (e) => {
      if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
      e.preventDefault();
      drawerAdd.classList.add('drag-over');
    });
    drawerAdd.addEventListener('dragover', (e) => {
      if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
      e.preventDefault();
      drawerAdd.classList.add('drag-over');
    });
    drawerAdd.addEventListener('dragleave', (e) => {
      if (!drawerAdd.contains(e.relatedTarget)) drawerAdd.classList.remove('drag-over');
    });
    drawerAdd.addEventListener('drop', async (e) => {
      e.preventDefault();
      drawerAdd.classList.remove('drag-over');
      const files = e.dataTransfer?.files;
      if (files && files.length && ctx.addFiles) {
        closeLibraryDrawer();
        await ctx.addFiles(files);
      }
    });
  }
  initLibScrollbar();
  initDrawerEdgeSwipe();

  // Batch selection bar listeners
  const batchCancel = $('batch-cancel');
  if (batchCancel) {
    batchCancel.replaceChildren(icon('close', 16));
    batchCancel.addEventListener('click', () => exitSelectionMode());
  }
  const batchSelectAll = $('batch-select-all');
  if (batchSelectAll) {
    batchSelectAll.addEventListener('click', () => {
      if (!allTodosBooks.length) return;
      const allSelected = allTodosBooks.every((b) => selectedBookIds.has(b.id));
      if (allSelected) {
        selectedBookIds.clear();
        syncBatchSelectionUI();
      } else {
        for (const b of allTodosBooks) selectedBookIds.add(b.id);
        syncBatchSelectionUI();
      }
    });
  }
  const batchDelete = $('batch-delete');
  if (batchDelete) {
    batchDelete.addEventListener('click', openBatchConfirm);
  }
  const closeBatchModal = () => {
    closeBatchConfirm();
    $('batch-delete')?.focus();
  };
  const batchConfirmClose = $('batch-confirm-close');
  if (batchConfirmClose) {
    batchConfirmClose.replaceChildren(icon('close', 16));
    batchConfirmClose.addEventListener('click', closeBatchModal);
  }
  const batchConfirmBackdrop = $('batch-confirm-backdrop');
  if (batchConfirmBackdrop) {
    batchConfirmBackdrop.addEventListener('click', closeBatchModal);
  }
  const batchConfirmKeep = $('batch-confirm-keep');
  if (batchConfirmKeep) {
    batchConfirmKeep.addEventListener('click', closeBatchModal);
  }
  const batchConfirmYes = $('batch-confirm-yes');
  if (batchConfirmYes) {
    batchConfirmYes.addEventListener('click', executeBatchDelete);
  }

  // Read celebration modal dismiss listeners
  $('read-celebration-backdrop')?.addEventListener('click', closeReadCelebration);
  $('read-celebration-ok')?.addEventListener('click', closeReadCelebration);

  // Metadata modal dismiss listeners
  const metaModalClose = $('meta-modal-close');
  if (metaModalClose) {
    metaModalClose.replaceChildren(icon('close', 16));
    metaModalClose.addEventListener('click', closeMetadataModal);
  }
  const metaModalBackdrop = $('meta-modal-backdrop');
  if (metaModalBackdrop) {
    metaModalBackdrop.addEventListener('click', closeMetadataModal);
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('read-celebration-modal') && !$('read-celebration-modal').hidden) {
      e.stopPropagation();
      closeReadCelebration();
      return;
    }
    if (e.key === 'Escape' && $('lib-drawer') && !$('lib-drawer').hidden) {
      e.stopPropagation();
      closeLibraryDrawer();
      $('lib-menu-btn')?.focus();
      return;
    }
    if (e.key === 'Escape' && $('batch-confirm-modal') && !$('batch-confirm-modal').hidden) {
      e.stopPropagation();
      closeBatchModal();
      return;
    }
    if (e.key === 'Escape' && $('meta-modal') && !$('meta-modal').hidden) {
      e.stopPropagation();
      closeMetadataModal();
      return;
    }
    if (e.key === 'Escape' && selectionMode) {
      e.stopPropagation();
      exitSelectionMode();
    }
  });
}
