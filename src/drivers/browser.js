import { chromium } from 'playwright';
import { config } from '../config.js';

let contextPromise = null;
const CDP_PORT = 9222;
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;

/**
 * - Modo nuvem (HEADLESS=true): abre Chromium headless persistente otimizado para Linux/VPS.
 * - Modo local (HEADLESS=false): conecta no Chrome persistente (CDP 9222) ou abre Chrome visivel em tema escuro.
 */
export async function getBrowserContext() {
  if (contextPromise) {
    try {
      const ctx = await contextPromise;
      ctx.pages();
      return ctx;
    } catch {
      contextPromise = null;
    }
  }

  contextPromise = (async () => {
    if (config.headless) {
      return await chromium.launchPersistentContext(config.browserProfileDir, {
        headless: true,
        viewport: { width: 1366, height: 900 },
        colorScheme: 'dark',
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      });
    }

    // 1. Tenta conectar na janela persistente ja aberta (modo local)
    try {
      const browser = await chromium.connectOverCDP(CDP_URL);
      const contexts = browser.contexts();
      if (contexts.length > 0) {
        return contexts[0];
      }
    } catch {
      // Ainda nao ha Chrome aberto na porta 9222; vamos abrir um novo
    }

    const launchOpts = {
      headless: false,
      viewport: null,
      colorScheme: 'dark',
      args: [`--remote-debugging-port=${CDP_PORT}`, '--force-dark-mode'],
    };

    const channelsToTry = ['chrome', 'msedge', undefined];
    let lastErr = null;
    for (const channel of channelsToTry) {
      try {
        return await chromium.launchPersistentContext(config.browserProfileDir, {
          ...launchOpts,
          ...(channel ? { channel } : {}),
        });
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  })();

  const ctx = await contextPromise;
  ctx.on('close', () => {
    contextPromise = null;
  });
  return ctx;
}

const optimizedPages = new WeakSet();
const BLOCKED_DOMAINS = /jivosite|jivochat|google-analytics|googletagmanager|hotjar|facebook\.net|doubleclick|clarity\.ms/i;

async function applyPageOptimizations(page) {
  if (optimizedPages.has(page)) return;
  optimizedPages.add(page);
  try {
    await page.route('**/*', (route) => {
      const req = route.request();
      const url = req.url();
      if (BLOCKED_DOMAINS.test(url)) {
        return route.abort();
      }
      if (config.headless) {
        const type = req.resourceType();
        if (type === 'image' || type === 'media' || type === 'font') {
          return route.abort();
        }
      }
      return route.continue();
    });
  } catch {}
}

/**
 * Retorna uma aba ja aberta contendo `urlSubstring`, ou abre uma nova aba nessa URL.
 */
export async function getOrOpenPage(targetUrl, urlSubstring) {
  const ctx = await getBrowserContext();
  const existing = ctx.pages().find((p) => p.url().includes(urlSubstring));
  if (existing) {
    await applyPageOptimizations(existing);
    if (!config.headless) {
      await existing.bringToFront().catch(() => {});
    }
    return existing;
  }
  const page = ctx.pages().length === 1 && ctx.pages()[0].url() === 'about:blank'
    ? ctx.pages()[0]
    : await ctx.newPage();
  await applyPageOptimizations(page);
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
  return page;
}
