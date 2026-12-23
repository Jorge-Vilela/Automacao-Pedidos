import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const page = browser.contexts()[0].pages().find((x) => x.url().includes('mercadofarma'));
if (!page) {
  console.log('NO_MF_PAGE');
  process.exit(0);
}

const info = await page.evaluate(() => {
  const header = Array.from(document.querySelectorAll('*')).find(
    (el) => el.childElementCount === 0 && (el.textContent || '').trim() === 'Lista de Combos'
  );
  if (!header) return { error: 'NO_HEADER' };
  const hRect = header.getBoundingClientRect();
  let parent = header.parentElement;
  for (let i = 0; i < 3 && parent; i++) {
    const items = Array.from(parent.querySelectorAll('button, svg, span, div, i, a'))
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.textContent || '').trim().slice(0, 20),
          aria: el.getAttribute('aria-label') || '',
          cls: (el.className || '').toString().slice(0, 80),
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      })
      .filter((o) => o.w > 0 && o.w < 60 && o.x > hRect.right);
    if (items.length > 0) return { level: i, hRect: { x: Math.round(hRect.x), y: Math.round(hRect.y) }, items };
    parent = parent.parentElement;
  }
  return { error: 'NO_CLOSE_IN_PARENT', hRect };
});

console.log(JSON.stringify(info, null, 2));
await browser.close();
