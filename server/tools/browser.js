import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { registerTool } from './registry.js';
import { uploadDir } from './workspace.js';

// Headless browser automation via Playwright. The server ships with zero npm
// deps, so playwright is imported lazily: if it isn't installed (or no
// browser binary exists) the tools return a clear setup hint instead of
// crashing. Enable with:  npm i playwright && npx playwright install chromium
// or point KABAYAN_CHROME at any Chromium-based executable.
// Sessions are per-user and kept alive in-process (cookies/storage persist
// between calls until browser_close or server restart).

const sessions = new Map(); // userId -> { browser, context, pages, els }
let pwModule = null;
let pwChecked = false;

async function getPlaywright() {
  if (pwChecked) return pwModule;
  pwChecked = true;
  for (const name of ['playwright', 'playwright-core']) {
    try { pwModule = await import(name); break; } catch {}
  }
  return pwModule;
}

function browserHint() {
  return 'Browser automation unavailable: playwright is not installed on this server. '
    + 'Run `npm i playwright && npx playwright install chromium` in the server directory, '
    + 'or set KABAYAN_CHROME to a Chromium executable path.';
}

async function getSession(userId) {
  const pw = await getPlaywright();
  if (!pw) throw new Error(browserHint());
  let s = sessions.get(userId);
  if (s && s.context) {
    try { await s.context.pages(); return s; } catch { sessions.delete(userId); s = null; }
  }
  const launchOpts = { headless: true };
  if (process.env.KABAYAN_CHROME) launchOpts.executablePath = process.env.KABAYAN_CHROME;
  const browser = await pw.chromium.launch(launchOpts);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 KabayanBot/1.0',
  });
  s = { browser, context, pages: [], els: [] };
  sessions.set(userId, s);
  return s;
}

async function activePage(s) {
  if (!s.pages.length) s.pages.push(await s.context.newPage());
  return s.pages[s.pages.length - 1];
}

async function snapshotPage(page, s) {
  return await page.evaluate(() => {
    const els = [];
    const sel = 'a,button,input,select,textarea,[role=button],[onclick],[tabindex]';
    document.querySelectorAll(sel).forEach((el, i) => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      const text = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 80);
      if (!text) return;
      els.push({ i: els.length, tag: el.tagName.toLowerCase(), text, href: el.href || null });
      el.setAttribute('data-kabayan-idx', String(els.length - 1));
    });
    return {
      title: document.title,
      url: location.href,
      text: (document.body?.innerText || '').slice(0, 8000),
      elements: els.slice(0, 100),
    };
  }).then(r => { s.els = r.elements.map(e => e.i); return r; });
}

registerTool({
  name: 'browser_navigate',
  description: 'Open a URL in the headless browser (or switch tabs). Returns page title, URL and visible text snapshot.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', required: true },
      new_tab: { type: 'boolean', description: 'Open in a new tab instead of reusing current' },
    },
  },
  handler: async ({ url, new_tab }, { userId }) => {
    const s = await getSession(userId);
    let page;
    if (new_tab) { page = await s.context.newPage(); s.pages.push(page); }
    else page = await activePage(s);
    const resp = await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(e => ({ err: e.message }));
    const status = resp && resp.status ? resp.status() : null;
    const snap = await snapshotPage(page, s).catch(() => null);
    return JSON.stringify({
      ok: !resp?.err, status, title: snap?.title, url: page.url(),
      text: snap?.text?.slice(0, 4000), elements: snap?.elements?.length ?? 0,
      error: resp?.err || undefined,
    });
  },
});

registerTool({
  name: 'browser_snapshot',
  description: 'Get the current page text plus a numbered list of clickable elements (links, buttons, inputs) for use with browser_click/browser_type.',
  parameters: { type: 'object', properties: {} },
  handler: async (_a, { userId }) => {
    const s = sessions.get(userId);
    if (!s?.context) throw new Error('No browser session - call browser_navigate first');
    const page = await activePage(s);
    const snap = await snapshotPage(page, s);
    return JSON.stringify({
      title: snap.title, url: snap.url, text: snap.text.slice(0, 8000),
      elements: snap.elements,
      hint: 'Use browser_click with {"index":N} or {"selector":"css"} or {"text":"visible text"}.',
    });
  },
});

registerTool({
  name: 'browser_click',
  description: 'Click an element on the current page. Provide index (from browser_snapshot), a CSS selector, or visible text.',
  parameters: {
    type: 'object',
    properties: {
      index: { type: 'integer', description: 'Element index from browser_snapshot' },
      selector: { type: 'string', description: 'CSS selector' },
      text: { type: 'string', description: 'Visible text to click' },
    },
  },
  handler: async ({ index, selector, text }, { userId }) => {
    const s = sessions.get(userId);
    if (!s?.context) throw new Error('No browser session');
    const page = await activePage(s);
    try {
      if (index != null) {
        const el = page.locator(`[data-kabayan-idx="${Number(index)}"]`).first();
        await el.click({ timeout: 8000 });
      } else if (selector) {
        await page.locator(String(selector)).first().click({ timeout: 8000 });
      } else if (text) {
        await page.getByText(String(text), { exact: false }).first().click({ timeout: 8000 });
      } else throw new Error('Provide index, selector, or text');
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      const snap = await snapshotPage(page, s).catch(() => null);
      return JSON.stringify({ ok: true, url: page.url(), title: snap?.title, text: snap?.text?.slice(0, 3000), elements: snap?.elements?.length ?? 0 });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String(e.message).slice(0, 300), url: page.url() });
    }
  },
});

registerTool({
  name: 'browser_type',
  description: 'Type text into an input/textarea. Provide index (from snapshot), CSS selector, or visible label; optionally press Enter after.',
  parameters: {
    type: 'object',
    properties: {
      index: { type: 'integer' },
      selector: { type: 'string' },
      text: { type: 'string', description: 'Label/placeholder text of the field' },
      value: { type: 'string', required: true },
      submit: { type: 'boolean', description: 'Press Enter after typing' },
    },
    required: ['value'],
  },
  handler: async ({ index, selector, text, value, submit }, { userId }) => {
    const s = sessions.get(userId);
    if (!s?.context) throw new Error('No browser session');
    const page = await activePage(s);
    let loc;
    if (index != null) loc = page.locator(`[data-kabayan-idx="${Number(index)}"]`).first();
    else if (selector) loc = page.locator(String(selector)).first();
    else if (text) loc = page.getByLabel(String(text), { exact: false }).or(page.getByPlaceholder(String(text), { exact: false })).first();
    else throw new Error('Provide index, selector, or text');
    await loc.fill(String(value), { timeout: 8000 });
    if (submit) await loc.press('Enter');
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    return JSON.stringify({ ok: true, url: page.url() });
  },
});

registerTool({
  name: 'browser_screenshot',
  description: 'Capture a screenshot of the current page. Saves a PNG to uploads and returns its path.',
  parameters: { type: 'object', properties: { full_page: { type: 'boolean' } } },
  handler: async ({ full_page }, { userId }) => {
    const s = sessions.get(userId);
    if (!s?.context) throw new Error('No browser session');
    const page = await activePage(s);
    const buf = await page.screenshot({ fullPage: !!full_page, type: 'png' });
    const dir = uploadDir(userId);
    await fs.mkdir(dir, { recursive: true });
    const name = `browser-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`;
    await fs.writeFile(path.join(dir, name), buf);
    return JSON.stringify({ ok: true, path: `@uploads/${name}`, size: buf.length, url: page.url() });
  },
});

registerTool({
  name: 'browser_tabs',
  description: 'Manage browser tabs: list open tabs, open a new one, switch to one by index, or close one.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'new', 'switch', 'close'], required: true },
      index: { type: 'integer' },
      url: { type: 'string' },
    },
    required: ['action'],
  },
  handler: async ({ action, index, url }, { userId }) => {
    const s = sessions.get(userId);
    if (!s?.context) throw new Error('No browser session');
    s.pages = s.context.pages();
    if (action === 'list') {
      const infos = await Promise.all(s.pages.map(async (p, i) => ({ index: i, url: p.url(), title: await p.title().catch(() => '') })));
      return JSON.stringify({ tabs: infos });
    }
    if (action === 'new') {
      const p = await s.context.newPage();
      s.pages.push(p);
      if (url) await p.goto(String(url), { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      return JSON.stringify({ ok: true, index: s.pages.length - 1 });
    }
    if (action === 'switch') {
      const p = s.pages[Number(index)];
      if (!p) return JSON.stringify({ ok: false, error: 'No such tab' });
      await p.bringToFront();
      return JSON.stringify({ ok: true, url: p.url() });
    }
    if (action === 'close') {
      const i = index != null ? Number(index) : s.pages.length - 1;
      const p = s.pages[i];
      if (!p) return JSON.stringify({ ok: false, error: 'No such tab' });
      await p.close().catch(() => {});
      s.pages.splice(i, 1);
      return JSON.stringify({ ok: true });
    }
    return JSON.stringify({ ok: false, error: 'Unknown action' });
  },
});

registerTool({
  name: 'browser_close',
  description: 'Close the browser session entirely (all tabs, cookies cleared).',
  parameters: { type: 'object', properties: {} },
  handler: async (_a, { userId }) => {
    const s = sessions.get(userId);
    if (s) {
      sessions.delete(userId);
      await s.browser.close().catch(() => {});
    }
    return JSON.stringify({ ok: true });
  },
});
