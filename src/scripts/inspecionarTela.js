import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const pages = browser.contexts().flatMap((c) => c.pages());

console.log('=== ABAS ABERTAS ===');
pages.forEach((p, idx) => console.log(`[${idx}] ${p.url()}`));

const page = pages.find((p) => p.url().includes('nexfar')) || pages[0];
if (!page) {
  console.log('Nenhuma aba encontrada.');
  process.exit(1);
}

console.log('\n=== INSPECIONANDO ===');
console.log('URL:', page.url());
console.log('TITLE:', await page.title());

const info = await page.evaluate(() => {
  const isVisible = (el) => {
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  };

  const inputs = Array.from(document.querySelectorAll('input, textarea, select'))
    .filter(isVisible)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || '',
      id: el.id || '',
      name: el.getAttribute('name') || '',
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      formControlName: el.getAttribute('formcontrolname') || '',
      ngModel: el.getAttribute('ng-model') || '',
      cls: (el.className || '').toString().slice(0, 80),
    }));

  const buttons = Array.from(document.querySelectorAll('button, a, [role="button"], [ng-click]'))
    .filter(isVisible)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60),
      ariaLabel: el.getAttribute('aria-label') || '',
      title: el.getAttribute('title') || '',
      href: el.getAttribute('href') || '',
      ngClick: el.getAttribute('ng-click') || '',
      cls: (el.className || '').toString().slice(0, 80),
    }))
    .filter((b) => b.text || b.ariaLabel || b.title || b.ngClick)
    .slice(0, 50);

  return { inputs, buttons };
});

console.log('\n=== INPUTS VISIVEIS ===');
console.log(JSON.stringify(info.inputs, null, 2));

console.log('\n=== BOTOES / LINKS VISIVEIS (ate 50) ===');
console.log(JSON.stringify(info.buttons, null, 2));

await browser.close();
