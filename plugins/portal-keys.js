// Portal-style keyboard scrolling, visual selection, and copy for ewv/winine.
//
// Works on both normal web pages and the bundled PDF.js viewer (which renders
// a real DOM .textLayer over each page canvas):
//
//   Browsing (in-page focus, outside inputs):
//     h / j / k / l   scroll left / down / up / right
//     C-f / C-b       page down / page up
//     C-b [           enter visual-select (copy) mode
//
//   Visual-select (copy) mode:
//     h / l           move/extend backward / forward by character
//     j / k           move/extend forward / backward by line (with PDF fallback)
//     b / w           move/extend backward / forward by word
//     0 / $           move/extend to start / end of line
//     C-f / C-b       page down / page up keeping caret on screen
//     v               toggle character visual selection
//     V               select current line
//     y               copy selection to Emacs kill ring + clipboard and exit
//     q / Esc / C-g   cancel selection and return focus to Emacs
//
// Emacs can also trigger scrolling and visual-select via web messages:
//   { type: '<prefix>-scroll', key: 'h'|'j'|'k'|'l'|'page-down'|'page-up'|'top'|'bottom' }
//   { type: '<prefix>-visual-select', mode?: 'char'|'line' }
//   { type: '<prefix>-zoom', action: 'in'|'out'|'reset' }

if (window.top !== window) return;

const CFG = typeof EWV !== 'undefined' ? EWV : WININE;
const PREFIX = CFG.prefix || 'ewv';
const webview = window.chrome && window.chrome.webview;
const post = webview ? webview.postMessage.bind(webview) : null;
const send = msg => { if (post) post(Object.assign({ token: CFG.token }, msg)); };

const STEPS = { h: [-48, 0], j: [0, 48], k: [0, -48], l: [48, 0] };
const COPY_PREFIX_DELAY = 500;

function isTyping(event) {
  if (event.isComposing || document.designMode === 'on') return true;
  if (typeof globalThis.__ewvLinkHintsActive === 'function' && globalThis.__ewvLinkHintsActive()) return true;
  return event.composedPath().some(node =>
    node instanceof Element && (
      node.hasAttribute('data-ewv-ui') ||
      node.isContentEditable ||
      node.matches('input,textarea,select,[role="textbox"],[role="combobox"]')
    )
  );
}

function isPlain(event) {
  return event.isTrusted && !event.metaKey && !event.ctrlKey && !event.altKey;
}

function findScrollContainer(axis) {
  const root = document.scrollingElement || document.documentElement;
  const point = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  for (let node = point; node && node !== root; node = node.parentElement) {
    const ov = getComputedStyle(node)['overflow' + axis];
    if (/^(auto|scroll|overlay)$/.test(ov)) {
      const can = axis === 'X'
        ? node.scrollWidth > node.clientWidth + 1
        : node.scrollHeight > node.clientHeight + 1;
      if (can) return node;
    }
  }
  return window;
}

function portalScroll(key) {
  if (key === 'top' || key === 'bottom') {
    const node = findScrollContainer('Y');
    const target = key === 'top'
      ? 0
      : (node === window ? document.documentElement.scrollHeight : node.scrollHeight);
    if (node === window) window.scrollTo({ top: target, behavior: 'instant' });
    else node.scrollTo({ top: target, behavior: 'instant' });
    return true;
  }

  const page = key === 'page-down' || key === 'page-up';
  const step = page ? [0, key === 'page-down' ? 1 : -1] : STEPS[key];
  if (!step) return false;
  const [left, top] = step;
  const axis = left ? 'X' : 'Y';
  const root = document.scrollingElement || document.documentElement;
  const point = document.elementFromPoint(innerWidth / 2, innerHeight / 2);

  function scrollNode(node) {
    let delta = top;
    if (page) {
      const style = getComputedStyle(node === window ? document.documentElement : node);
      const line = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 16) * 1.2;
      const height = node === window ? innerHeight : node.clientHeight;
      delta *= Math.max(height / 2, height - 2 * line);
    }
    const prop = node === window ? (left ? 'scrollX' : 'scrollY') : (left ? 'scrollLeft' : 'scrollTop');
    const before = node[prop];
    node.scrollBy({ left, top: delta, behavior: 'instant' });
    return node[prop] !== before;
  }

  for (let node = point; node && node !== root; node = node.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(node)['overflow' + axis]) && scrollNode(node)) {
      return true;
    }
  }
  return scrollNode(window);
}

globalThis.ewvPortalScroll = portalScroll;

// --- Visual-select (copy) mode ---

const visibleRect = rect =>
  rect && rect.width > 0 && rect.height > 0 &&
  rect.right > 0 && rect.bottom > 0 &&
  rect.left < innerWidth && rect.top < innerHeight;

function caretFromPoint(x, y) {
  if (document.caretRangeFromPoint) {
    return document.caretRangeFromPoint(x, y);
  }
  if (document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(x, y);
    if (pos) {
      const r = document.createRange();
      r.setStart(pos.offsetNode, pos.offset);
      r.collapse(true);
      return r;
    }
  }
  return null;
}

function isIgnoredNode(node) {
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if (!el) return true;
  return Boolean(el.closest('[data-ewv-ui], [data-ewv-ignore-select]'));
}

function firstVisibleCharacter() {
  const root = document.body || document.documentElement;
  if (!root) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent || !node.textContent.trim() || isIgnoredNode(node)) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (!visibleRect(rect)) continue;
      const x = Math.max(0, rect.left) + 0.5;
      const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
      const hit = document.elementFromPoint(x, y);
      if (hit && !node.parentElement?.contains(hit) && !hit.contains(node)) continue;
      const caret = caretFromPoint(x, y);
      if (caret && caret.startContainer === node) return caret;
      // Fallback for transparent textLayer spans where caretRangeFromPoint
      // may hit a sibling span.
      const fallback = document.createRange();
      const firstNonSpace = node.textContent.search(/\S/);
      fallback.setStart(node, firstNonSpace >= 0 ? firstNonSpace : 0);
      fallback.collapse(true);
      return fallback;
    }
  }
  return null;
}

function focusCaretRect(selection) {
  if (!selection.rangeCount || !selection.focusNode) return null;
  try {
    const r = document.createRange();
    r.setStart(selection.focusNode, selection.focusOffset);
    r.collapse(true);
    let rect = r.getBoundingClientRect();
    if (rect.height > 0) return rect;
    // Collapsed range at end of a text node can return 0-height in Chromium.
    if (selection.focusNode.nodeType === Node.TEXT_NODE) {
      const len = selection.focusNode.length;
      if (len > 0) {
        const start = Math.min(selection.focusOffset, len - 1);
        r.setStart(selection.focusNode, start);
        r.setEnd(selection.focusNode, Math.min(start + 1, len));
        rect = r.getBoundingClientRect();
        if (rect.height > 0) return rect;
      }
    }
    const fallback = selection.getRangeAt(0).getBoundingClientRect();
    return fallback.height > 0 ? fallback : null;
  } catch {
    return null;
  }
}

// Geometry-based vertical line jump fallback for PDF.js .textLayer spans and
// cross-page boundaries where Selection.modify(..., "line") stops moving.
function jumpLineVisually(selection, dir, preferredX, extending) {
  const curRect = focusCaretRect(selection);
  if (!curRect) return false;
  const curMidY = (curRect.top + curRect.bottom) / 2;
  const minGap = Math.max(4, curRect.height * 0.45);
  const root = document.body || document.documentElement;
  if (!root) return false;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let best = null; // { dy, dx, node, rect }

  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent || !node.textContent.trim() || isIgnoredNode(node)) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      // Only consider text within a reasonable band around the viewport.
      if (rect.bottom < -innerHeight || rect.top > innerHeight * 2) continue;
      const midY = (rect.top + rect.bottom) / 2;
      const dy = dir === 'forward' ? (midY - curMidY) : (curMidY - midY);
      if (dy <= minGap) continue;
      const clampedX = Math.max(rect.left, Math.min(preferredX, rect.right));
      const dx = Math.abs(clampedX - preferredX);
      if (!best) {
        best = { dy, dx, node, rect, midY };
      } else {
        // Same line if vertical centers are within half a line height.
        const sameLine = Math.abs(midY - best.midY) < Math.max(rect.height, best.rect.height) * 0.5;
        if ((!sameLine && dy < best.dy) || (sameLine && dx < best.dx)) {
          best = { dy, dx, node, rect, midY };
        }
      }
    }
  }

  if (!best) return false;

  // Scroll the target line into view if it lies outside the viewport.
  if (best.rect.top < 40 || best.rect.bottom > innerHeight - 40) {
    const scroller = findScrollContainer('Y');
    const shift = best.rect.top < 40
      ? best.rect.top - Math.min(120, innerHeight * 0.25)
      : best.rect.bottom - Math.max(innerHeight - 120, innerHeight * 0.75);
    scroller.scrollBy({ top: shift, behavior: 'instant' });
  }

  // Recompute rect after any scroll.
  range.selectNodeContents(best.node);
  const updatedRect = range.getBoundingClientRect();
  const targetX = Math.max(updatedRect.left + 0.5, Math.min(preferredX, updatedRect.right - 0.5));
  const targetY = (updatedRect.top + updatedRect.bottom) / 2;

  let targetNode = best.node;
  let targetOffset = 0;
  const hit = caretFromPoint(targetX, targetY);
  if (hit && hit.startContainer === best.node) {
    targetOffset = hit.startOffset;
  } else if (updatedRect.width > 0 && best.node.length > 0) {
    const ratio = Math.max(0, Math.min(1, (targetX - updatedRect.left) / updatedRect.width));
    targetOffset = Math.round(ratio * best.node.length);
  }

  if (extending) selection.extend(targetNode, targetOffset);
  else selection.setPosition(targetNode, targetOffset);
  return true;
}

function startVisualSelect(initialMode) {
  globalThis.endEwvVisualSelection?.();

  const selection = getSelection();
  if (!selection.rangeCount || !Array.from(selection.getRangeAt(0).getClientRects()).some(visibleRect)) {
    const caret = firstVisibleCharacter();
    if (!caret) {
      send({ op: 'visual-empty' });
      return;
    }
    selection.setPosition(caret.startContainer, caret.startOffset);
  }
  if (!initialMode) {
    selection.collapseToStart();
  }

  const cursor = document.createElement('span');
  cursor.setAttribute('aria-hidden', 'true');
  cursor.setAttribute('data-ewv-ui', '');
  cursor.style.cssText =
    'all:initial;position:fixed;pointer-events:none;z-index:2147483647;' +
    'width:2px;background:#fff;mix-blend-mode:difference;';

  const hud = document.createElement('div');
  hud.setAttribute('aria-hidden', 'true');
  hud.setAttribute('data-ewv-ui', '');
  hud.style.cssText =
    'all:initial;position:fixed;right:14px;bottom:14px;z-index:2147483647;' +
    'pointer-events:none;padding:5px 10px;border-radius:6px;' +
    'font:12px/1.35 Consolas,"Cascadia Mono",monospace;' +
    'background:rgba(24,24,27,0.88);color:#f4f4f5;' +
    'border:1px solid rgba(255,255,255,0.16);box-shadow:0 4px 14px rgba(0,0,0,0.35);';
  document.documentElement.append(hud);

  let extending = false;
  let lineMode = false;
  let preferredX = null;

  function updateHud() {
    const tag = !extending ? 'COPY' : (lineMode ? 'VISUAL LINE' : 'VISUAL');
    hud.textContent = `${tag}  h/j/k/l w/b 0/$ · C-f/C-b · v/V select · y copy · q/Esc exit`;
  }

  function ensureCaretVisible(rect) {
    if (!rect) return;
    const margin = 48;
    if (rect.top < margin || rect.bottom > innerHeight - margin) {
      const scroller = findScrollContainer('Y');
      const delta = rect.top < margin
        ? rect.top - Math.min(120, innerHeight * 0.25)
        : rect.bottom - Math.max(innerHeight - 120, innerHeight * 0.75);
      scroller.scrollBy({ top: delta, behavior: 'instant' });
    }
  }

  function drawCursor(keepInView) {
    updateHud();
    const rootZoom = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    hud.style.zoom = String(1 / rootZoom);
    const rect = focusCaretRect(selection);
    if (keepInView && rect) {
      ensureCaretVisible(rect);
    }
    const r = focusCaretRect(selection);
    if (extending || !r) {
      cursor.remove();
      return;
    }
    cursor.style.zoom = String(1 / rootZoom);
    cursor.style.left = r.left + 'px';
    cursor.style.top = r.top + 'px';
    cursor.style.height = Math.max(12, r.height) + 'px';
    if (!cursor.isConnected) document.documentElement.append(cursor);
  }

  if (initialMode === 'char') {
    extending = true;
    selection.collapseToStart();
    selection.modify('extend', 'forward', 'character');
  } else if (initialMode === 'line') {
    extending = true;
    lineMode = true;
    selection.collapseToStart();
    selection.modify('move', 'backward', 'lineboundary');
    selection.modify('extend', 'forward', 'lineboundary');
  }

  const startRect = focusCaretRect(selection);
  preferredX = startRect ? startRect.left : 0;
  drawCursor(false);

  const events = new AbortController();
  function end() {
    events.abort();
    cursor.remove();
    hud.remove();
    delete globalThis.endEwvVisualSelection;
    selection.removeAllRanges();
  }
  globalThis.endEwvVisualSelection = end;

  addEventListener('scroll', () => drawCursor(false), { capture: true, signal: events.signal });
  addEventListener('resize', () => drawCursor(false), { signal: events.signal });
  addEventListener('blur', end, { once: true, signal: events.signal });
  addEventListener('pagehide', end, { once: true, signal: events.signal });

  const MOTION = {
    h: ['backward', 'character'],
    l: ['forward', 'character'],
    k: ['backward', 'line'],
    j: ['forward', 'line'],
    b: ['backward', 'word'],
    w: ['forward', 'word'],
    '0': ['backward', 'lineboundary'],
    '$': ['forward', 'lineboundary'],
  };

  addEventListener('keydown', event => {
    if (!event.isTrusted || event.metaKey || event.altKey) return;
    const key = event.key;

    if (event.ctrlKey && !event.shiftKey && (key === 'f' || key === 'b')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const rect = focusCaretRect(selection);
      if (portalScroll(key === 'f' ? 'page-down' : 'page-up')) {
        const x = Math.max(0, Math.min(innerWidth - 1, rect ? rect.left : innerWidth / 2));
        const y = Math.max(0, Math.min(innerHeight - 1, rect ? rect.top + rect.height / 2 : innerHeight / 2));
        const caret = caretFromPoint(x, y) || firstVisibleCharacter();
        if (caret) {
          if (extending) selection.extend(caret.startContainer, caret.startOffset);
          else selection.setPosition(caret.startContainer, caret.startOffset);
        }
        const nr = focusCaretRect(selection);
        if (nr) preferredX = nr.left;
        drawCursor(false);
      }
      return;
    }

    if (event.ctrlKey && key !== 'g') return;
    if (event.isComposing || ['Shift', 'Control', 'Meta', 'Alt'].includes(key)) return;

    event.preventDefault();
    event.stopImmediatePropagation();

    if (key === 'y' || key === 'q' || key === 'Escape' || (event.ctrlKey && key === 'g')) {
      const copied = key === 'y' && (extending || !selection.isCollapsed)
        ? selection.toString()
        : null;
      end();
      if (copied !== null) {
        send({ op: 'visual-copy', text: copied });
      } else {
        send({ op: 'visual-exit' });
      }
      return;
    }

    if (key === 'v') {
      if (extending && !lineMode) {
        extending = false;
        selection.collapseToEnd();
      } else {
        extending = true;
        lineMode = false;
        if (selection.isCollapsed) {
          selection.modify('extend', 'forward', 'character');
        }
      }
      drawCursor(true);
      return;
    }

    if (key === 'V') {
      lineMode = true;
      extending = true;
      selection.collapseToStart();
      selection.modify('move', 'backward', 'lineboundary');
      selection.modify('extend', 'forward', 'lineboundary');
      drawCursor(true);
      return;
    }

    if (Object.prototype.hasOwnProperty.call(MOTION, key)) {
      const [dir, gran] = MOTION[key];
      const prevNode = selection.focusNode;
      const prevOffset = selection.focusOffset;
      const prevRect = focusCaretRect(selection);
      if (gran !== 'line' || preferredX === null) {
        preferredX = prevRect ? prevRect.left : 0;
      }

      selection.modify(extending ? 'extend' : 'move', dir, gran);

      if (gran === 'line' &&
          selection.focusNode === prevNode &&
          selection.focusOffset === prevOffset) {
        jumpLineVisually(selection, dir, preferredX, extending);
      }

      if (gran !== 'line') {
        const nr = focusCaretRect(selection);
        if (nr) preferredX = nr.left;
      }
      drawCursor(true);
    }
  }, { capture: true, signal: events.signal });
}

globalThis.ewvStartVisualSelect = startVisualSelect;

// --- In-page browsing shortcuts (Portal browsing.js equivalent) ---

let ctrlBTimer = null;

function cancelCtrlB() {
  if (ctrlBTimer !== null) {
    clearTimeout(ctrlBTimer);
    ctrlBTimer = null;
    return true;
  }
  return false;
}

addEventListener('keydown', event => {
  if (!event.isTrusted || globalThis.endEwvVisualSelection) return;

  // Handle `[` right after C-b to enter visual-select mode.
  if (ctrlBTimer !== null) {
    if (event.key === '[' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      cancelCtrlB();
      event.preventDefault();
      event.stopImmediatePropagation();
      startVisualSelect();
      return;
    }
    // Any other key (including a second C-b): fire the pending page-up first.
    cancelCtrlB();
    portalScroll('page-up');
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === 'b') {
      event.preventDefault();
      event.stopImmediatePropagation();
      portalScroll('page-up');
      return;
    }
  }

  // C-f / C-b paging (and C-b [ copy mode prefix)
  const paging = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
    (event.key === 'f' || event.key === 'b');
  if (paging && !isTyping(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === 'f') {
      portalScroll('page-down');
    } else {
      ctrlBTimer = setTimeout(() => {
        ctrlBTimer = null;
        portalScroll('page-up');
      }, COPY_PREFIX_DELAY);
    }
    return;
  }

  // Portal-style `;` prefix: hand `;` back to Emacs so `; p f`, `; p [`, etc.
  // work seamlessly even while the webview/PDF has keyboard focus.
  if (isPlain(event) && event.key === ';' && !event.defaultPrevented && !isTyping(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    send({ op: 'prefix-key', key: ';' });
    return;
  }

  // Plain h/j/k/l scrolling when outside inputs.
  if (isPlain(event) && !event.defaultPrevented &&
      Object.prototype.hasOwnProperty.call(STEPS, event.key) &&
      !isTyping(event)) {
    event.preventDefault();
    portalScroll(event.key);
  }
}, true);

// --- Messages from Emacs ---

if (webview) {
  webview.addEventListener('message', e => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === `${PREFIX}-scroll` && typeof m.key === 'string') {
      portalScroll(m.key);
    } else if (m.type === `${PREFIX}-visual-select`) {
      startVisualSelect(m.mode);
    } else if (m.type === `${PREFIX}-zoom` && typeof m.action === 'string') {
      if (typeof globalThis.__ewvClearLinkHints === 'function') {
        globalThis.__ewvClearLinkHints();
      }
      if (typeof globalThis.ewvPdfZoom === 'function') {
        globalThis.ewvPdfZoom(m.action);
      } else {
        const cur = parseFloat(document.documentElement.style.zoom || '1') || 1;
        const next = m.action === 'reset' ? 1
          : m.action === 'in' ? Math.min(3, cur * 1.1)
          : Math.max(0.3, cur / 1.1);
        document.documentElement.style.zoom = String(next);
      }
    }
  });
}
