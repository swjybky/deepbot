import { arrayOf, isRecord, number, shape, string } from "../../../../../../packages/agent/src/wire-values";

const textLimit = 50_000;
const styleKeys = [
  "display", "position", "width", "height", "margin", "padding", "gap", "align-items", "justify-content",
  "background-color", "color", "font-family", "font-size", "font-weight", "line-height", "border", "border-radius",
];
const isRect = shape({ x: number, y: number, width: number, height: number });
const isStringList = arrayOf(string);

type BrowserMessage =
  | { kind: "title"; title: string }
  | { kind: "audio"; playing: boolean }
  | { kind: "page" | "selection"; request: string; text: string }
  | { kind: "element"; request: string; selector: string; snippet: string }
  | { kind: "cancel"; request: string };

// A page can post arbitrary JSON. Never pass through its own snippet or extra properties.
export function parseBrowserMessage(data: string): BrowserMessage | null {
  if (data.length > 6 * textLimit + 1024) return null;
  let payload: unknown;
  try { payload = JSON.parse(data); } catch { return null; }
  if (!isRecord(payload)) return null;
  const { kind, request, playing, text } = payload;
  if (kind === "title" && string(payload.title) && payload.title.trim()) return { kind, title: payload.title.trim().slice(0, 64) };
  if (kind === "audio" && typeof playing === "boolean") return { kind, playing };
  if (!string(request) || !request || request.length > 128) return null;
  if (kind === "cancel") return { kind, request };
  if (kind === "selection" || kind === "page") {
    return string(text) ? { kind, request, text: text.trim().slice(0, textLimit) } : null;
  }
  const { selector, tag, id, classes, outerHTML, styles, rect, rules } = payload;
  if (kind !== "element" || !string(selector) || !selector.trim() || selector.length > 1024 || /[\x00-\x1f]/.test(selector)
    || !string(tag) || !tag || tag.length > 80 || !string(id) || id.length > 256
    || !isStringList(classes) || classes.length > 12 || classes.some(c => c.length > 128)
    || !string(outerHTML) || !outerHTML || outerHTML.length > 2048 || !isRecord(styles)
    || !isStringList(rules) || rules.length > 6 || rules.some(rule => rule.length > 320)
    || !isRect(rect) || rect.width < 0 || rect.height < 0) return null;
  const computed: Record<string, string> = {};
  for (const key of styleKeys) {
    const value = styles[key];
    if (value === undefined) continue;
    if (!string(value) || value.length > 160) return null;
    computed[key] = value;
  }
  const { x, y, width, height } = rect;
  const snippet = JSON.stringify({ selector, tag, id, classes, outerHTML, styles: computed, rules, rect: { x, y, width, height } });
  return { kind, request, selector, snippet };
}

export function browserCommand(action: "page" | "selection" | "inspect" | "cancel", request: string) {
  return `window.__deepbotBrowser?.(${JSON.stringify(action)}, ${JSON.stringify(request)});`;
}

export const browserScript = String.raw`(() => {
  if (window.__deepbotBrowser) return;
  const post = message => window.nsh?.postMessage(JSON.stringify(message));
  const styleKeys = ${JSON.stringify(styleKeys)};
  const excerpt = value => value.trim().slice(0, ${textLimit});

  // GTK can report load completion before its navigation title arrives.
  if (document.title) post({ kind: 'title', title: document.title.slice(0, 64) });
  let audio;
  function checkAudio() {
    const playing = Array.from(document.querySelectorAll('audio,video')).some(
      m => !m.paused && !m.ended && !m.muted && m.volume > 0
    );
    if (playing !== audio) post({ kind: 'audio', playing: audio = playing });
  }
  for (const type of ['playing', 'pause', 'ended', 'volumechange', 'emptied']) {
    document.addEventListener(type, checkAudio, true);
  }
  checkAudio();

  // Pressing a native toolbar button can collapse the WebKit selection before the command arrives.
  let selection = '';
  function selected() {
    const el = document.activeElement;
    if (el && el.matches('input,textarea')) {
      if (el.type === 'password' || el.selectionStart == null) return '';
      return excerpt(el.value.slice(el.selectionStart, el.selectionEnd));
    }
    return excerpt(String(window.getSelection() || ''));
  }
  function remember() {
    const value = selected();
    if (value || document.hasFocus()) selection = value;
  }
  document.addEventListener('selectionchange', remember);
  document.addEventListener('select', remember, true);
  document.addEventListener('pointerdown', () => { selection = ''; }, true);

  function selectorFor(el) {
    const path = [];
    for (let node = el; node && path.length < 12; node = node.parentElement) {
      const id = node.id && '#' + CSS.escape(node.id);
      if (id && id.length < 256 && document.querySelectorAll(id).length === 1) {
        path.unshift(id);
        break;
      }
      let index = 1;
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === node.localName) index++;
      }
      path.unshift(CSS.escape(node.localName) + ':nth-of-type(' + index + ')');
    }
    return path.join(' > ');
  }

  // Bound the traversal itself. Cloning a whole application root on click can block the page.
  function structure(el) {
    const inert = document.implementation.createHTMLDocument('');
    let left = 36;
    function copy(node, depth) {
      left--;
      if (node.nodeType === 3) return inert.createTextNode(node.data.slice(0, 240));
      if (node.nodeType !== 1) return;
      const result = inert.createElementNS(node.namespaceURI, node.localName);
      for (const name of ['id', 'class', 'role', 'type', 'aria-label']) {
        if (node.hasAttribute(name)) result.setAttribute(name, node.getAttribute(name).slice(0, 160));
      }
      if (depth && !node.matches('script,style,input,textarea,iframe,template,[hidden]') && !node.isContentEditable) {
        for (const child of node.childNodes) {
          if (!left) break;
          const part = copy(child, depth - 1);
          if (part) result.appendChild(part);
        }
      }
      return result;
    }
    return copy(el, 3).outerHTML.slice(0, 2048);
  }

  function matchingRules(el) {
    const found = [];
    let left = 5000;
    function visit(rules) {
      for (const rule of rules) {
        if (--left <= 0 || found.length === 6) return;
        if (rule.selectorText && el.matches(rule.selectorText)) {
          const declarations = styleKeys.filter(key => rule.style.getPropertyValue(key))
            .map(key => key + ': ' + rule.style.getPropertyValue(key));
          if (declarations.length) found.push((rule.selectorText + ' { ' + declarations.join('; ') + ' }').slice(0, 320));
        } else if (rule.cssRules && (!rule.media || matchMedia(rule.media.mediaText).matches)) visit(rule.cssRules);
      }
    }
    for (const sheet of document.styleSheets) {
      if (left <= 0 || found.length === 6) break;
      // Cross-origin stylesheets can affect computed values without exposing their CSSOM.
      try { if (!sheet.disabled) visit(sheet.cssRules); } catch {}
    }
    return found;
  }

  function describe(el) {
    const { x, y, width, height } = el.getBoundingClientRect();
    const computed = getComputedStyle(el);
    const styles = {};
    for (const key of styleKeys) styles[key] = computed.getPropertyValue(key).slice(0, 160);
    return {
      tag: el.localName, id: el.id.slice(0, 256), selector: selectorFor(el),
      classes: Array.from(el.classList).slice(0, 12).map(name => name.slice(0, 128)),
      outerHTML: structure(el), styles, rules: matchingRules(el), rect: { x, y, width, height }
    };
  }

  let stop;
  function inspect(request) {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;display:none;pointer-events:none;z-index:2147483647;background:#3182e028;outline:2px solid #3182e0';
    document.documentElement.appendChild(box);
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    stop = () => {
      events.abort();
      box.remove();
      stop = undefined;
    };
    const block = e => { e.preventDefault(); e.stopImmediatePropagation(); };
    window.addEventListener('pointermove', e => {
      const { x, y, width, height } = e.target.getBoundingClientRect();
      Object.assign(box.style, { display:'block', left: x+'px', top: y+'px', width: width+'px', height: height+'px' });
    }, options);
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup']) window.addEventListener(type, block, options);
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      block(e);
      stop();
      post({ kind: 'cancel', request });
    }, options);
    window.addEventListener('click', e => {
      block(e);
      stop();
      try { post({ kind: 'element', request, ...describe(e.target) }); }
      catch { post({ kind: 'cancel', request }); }
    }, options);
  }

  window.__deepbotBrowser = (kind, request) => {
    stop?.();
    if (kind === 'inspect') inspect(request);
    if (kind === 'page') post({ kind, request, text: excerpt(document.body?.innerText || '') });
    if (kind === 'selection') post({ kind, request, text: selected() || selection });
  };
})();`;
