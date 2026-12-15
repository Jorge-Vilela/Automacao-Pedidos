import { config } from '../config.js';
import { getOrOpenPage } from './browser.js';
import { lookupClientCnpjInNexfar } from './nexfar.js';

function normalizeText(str) {
  return (str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function acceptCookiesIfVisible(page) {
  const acceptBtn = page.locator('button:has-text("Aceitar")').first();
  if (await acceptBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await acceptBtn.click().catch(() => {});
    await page.waitForTimeout(400);
  }
}

/**
 * Faz login no Mercado Farma clicando em "Entrar como representante" (sem CAPTCHA).
 */
async function ensureMercadoFarmaLoggedIn(page) {
  await page.waitForTimeout(1500);
  await acceptCookiesIfVisible(page);

  const repBtn = page.locator('button:has-text("Entrar como representante"), a:has-text("Entrar como representante")').first();
  if (await repBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await repBtn.click();
    await page.waitForTimeout(2500);
  }

  const passInput = page.locator('input[type="password"]').first();
  if (await passInput.isVisible({ timeout: 2500 }).catch(() => false)) {
    if (!config.mercadoFarmaUser || !config.mercadoFarmaPassword) {
      throw new Error('Configure MERCADO_FARMA_USER e MERCADO_FARMA_PASSWORD no arquivo .env.');
    }

    const userInput = page
      .locator('input#username, input[name="username"], input[type="email"], input[type="text"]')
      .first();
    await userInput.waitFor({ state: 'visible', timeout: 8000 });
    await userInput.fill(config.mercadoFarmaUser);
    await passInput.fill(config.mercadoFarmaPassword);

    const loginBtn = page.locator('button[type="submit"], input[type="submit"], button:has-text("Entrar")').first();
    await loginBtn.click();
    await page.waitForTimeout(3500);
  }
}

/**
 * Seleciona a loja no Mercado Farma usando o CNPJ completo copiado do Nexfar.
 */
async function selectStoreInMercadoFarma(page, cnpjInfo, fallbackName) {
  const searchStr = cnpjInfo?.cnpj || cnpjInfo?.digits || fallbackName || '';
  if (!searchStr) {
    throw new Error('Nao foi possivel obter o CNPJ nem a razao social do cliente.');
  }

  // Verifica se ja esta logado dentro da loja correta (CNPJ no topo esquerdo)
  if (cnpjInfo?.cnpj) {
    const headerHasCnpj = await page.evaluate((target) => {
      return (document.body.innerText || '').includes(target);
    }, cnpjInfo.cnpj);
    if (headerHasCnpj) {
      return;
    }
  }

  const storeInput = page.locator('input[placeholder*="Digite um CNPJ"], input[placeholder*="CNPJ"]').first();
  if (!(await storeInput.isVisible({ timeout: 2500 }).catch(() => false))) {
    const headerStore = page.locator('header, nav').locator('text=/\\d{2}\\.\\d{3}\\.\\d{3}\\/\\d{4}-\\d{2}/').first();
    if (await headerStore.isVisible({ timeout: 1500 }).catch(() => false)) {
      await headerStore.click().catch(() => {});
      await page.waitForTimeout(1500);
    }
  }

  if (await storeInput.isVisible({ timeout: 5000 }).catch(() => false)) {
    await storeInput.click();
    await storeInput.fill(searchStr);
    await page.waitForTimeout(2200);

    const resultItem = page.locator(`text="${cnpjInfo?.cnpj || ''}"`).first();
    if (cnpjInfo?.cnpj && (await resultItem.isVisible({ timeout: 3000 }).catch(() => false))) {
      await resultItem.click();
    } else {
      await storeInput.press('ArrowDown').catch(() => {});
      await storeInput.press('Enter').catch(() => {});
      await page.waitForTimeout(800);
      const firstOption = page.locator('[role="option"], [role="listbox"] li, button:has-text("Acessar"), button:has-text("Selecionar")').first();
      if (await firstOption.isVisible({ timeout: 2000 }).catch(() => false)) {
        await firstOption.click();
      }
    }

    await page.waitForTimeout(3000);
  }
}

/**
 * Na tela "Pedido massivo" (MULTILAB), marca Mixfarma nas duas opcoes de distribuidores e confirma.
 */
async function selectMixfarmaDistributors(page) {
  const massivoLink = page.locator('a:has-text("Pedido massivo"), button:has-text("Pedido massivo")').first();
  if (
    !(await page.locator('button:has-text("Catálogo A-Z")').first().isVisible({ timeout: 2000 }).catch(() => false)) &&
    (await massivoLink.isVisible({ timeout: 2000 }).catch(() => false))
  ) {
    await massivoLink.click();
    await page.waitForTimeout(2000);
  }

  await page.evaluate(() => {
    const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
    for (const cb of checkboxes) {
      const container = cb.closest('label, div, li');
      const text = (container?.innerText || '').trim();
      if (!text || text.length > 80) continue;

      if (/Mixfarma/i.test(text)) {
        if (!cb.checked) cb.click();
      } else if (/Acripel/i.test(text)) {
        if (cb.checked) cb.click();
      }
    }
  });

  await page.waitForTimeout(600);

  const confirmDistBtn = page.locator('button:has-text("Selecionar distribuidores")').first();
  if (
    (await confirmDistBtn.isVisible({ timeout: 1500 }).catch(() => false)) &&
    (await confirmDistBtn.isEnabled().catch(() => false))
  ) {
    await confirmDistBtn.click();
    await page.waitForTimeout(1500);
  }
}

/**
 * Preenche quantidade e clica no botao do carrinho de um card dentro de `scope` (modal ou pagina).
 */
async function fillCardAndClickCart(page, scopeSelector, btnIdx, qty) {
  const filled = await page.evaluate(
    ({ sel, idx, quantity }) => {
      const root = sel ? (document.querySelector(sel) || document) : document;
      const cartBtns = Array.from(root.querySelectorAll('button')).filter((b) =>
        /R\$\s*[\d.,]+/.test(b.innerText || '')
      );
      const cartBtn = cartBtns[idx];
      if (!cartBtn) return false;

      const card = cartBtn.closest('div[class*="card" i], div[class*="product" i], article') || cartBtn.parentElement?.parentElement;
      const qtyInp = card?.querySelector('input[type="number"], input[type="text"], input:not([type])');

      if (qtyInp) {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (nativeSetter) nativeSetter.call(qtyInp, String(quantity));
        else qtyInp.value = String(quantity);
        qtyInp.dispatchEvent(new Event('input', { bubbles: true }));
        qtyInp.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        const plusBtn = Array.from(card?.querySelectorAll('button') || []).find((b) => (b.innerText || '').trim() === '+');
        if (plusBtn) {
          for (let k = 0; k < quantity; k++) plusBtn.click();
        }
      }
      return true;
    },
    { sel: scopeSelector, idx: btnIdx, quantity: qty }
  );

  await page.waitForTimeout(500);

  const rootLoc = scopeSelector ? page.locator(scopeSelector).last() : page;
  const cartBtnLoc = rootLoc.locator('button').filter({ hasText: /R\$\s*[\d.,]+/ }).nth(btnIdx);
  await cartBtnLoc.click();
  await page.waitForTimeout(1000);
  return filled;
}

/**
 * Fluxo MULTILAB: Pedido massivo -> Mixfarma nas duas opcoes -> Catalogo A-Z (modal) -> fecha X -> rola p/ baixo.
 */
async function addMultilabItems(page, multilabItems) {
  await selectMixfarmaDistributors(page);

  const catalogBtn = page.locator('button:has-text("Catálogo A-Z")').first();
  await catalogBtn.waitFor({ state: 'visible', timeout: 10000 });
  await catalogBtn.click();
  await page.waitForTimeout(2000);

  const searchInp = page.locator('input[placeholder*="Buscar por nome ou EAN"]').first();
  await searchInp.waitFor({ state: 'visible', timeout: 8000 });

  const added = [];
  const pending = [];

  for (const item of multilabItems) {
    if (item.ambiguo || !item.quantidade || item.quantidade <= 0) {
      pending.push({ item, reason: item.motivo_duvida || 'Quantidade invalida' });
      continue;
    }

    try {
      const firstWord = normalizeText(item.termo_busca).split(' ')[0] || item.termo_busca;
      await searchInp.click();
      await searchInp.fill('');
      await searchInp.fill(firstWord);
      await searchInp.press('Enter');
      await page.waitForTimeout(1800);

      const tokens = normalizeText(item.termo_busca).split(' ').filter((t) => t.length >= 2);
      const bestCard = await page.evaluate((searchTokens) => {
        const dialog = document.querySelector('[role="dialog"], .MuiDialog-paper') || document;
        const cartBtns = Array.from(dialog.querySelectorAll('button')).filter((b) =>
          /R\$\s*[\d.,]+/.test(b.innerText || '')
        );

        let best = null;
        for (let i = 0; i < cartBtns.length; i++) {
          const btn = cartBtns[i];
          const card = btn.closest('div[class*="card" i], div[class*="product" i], article') || btn.parentElement?.parentElement;
          if (!card) continue;
          const text = card.innerText || '';
          if (!/un\.\s*dispon/i.test(text)) continue;

          const upper = text
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toUpperCase()
            .replace(/(\d)([A-Z])/g, '$1 $2');

          const hits = searchTokens.filter((t) => upper.includes(t)).length;
          const priceMatch = text.match(/R\$\s*([\d.]+,\d{2})/);
          const price = priceMatch ? Number.parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.')) : 999999;
          const title = (text.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '').slice(0, 90);

          if (!best || hits > best.hits || (hits === best.hits && price < best.price)) {
            best = { btnIdx: i, hits, price, title, distributor: 'Mixfarma - AL' };
          }
        }
        return best;
      }, tokens);

      if (!bestCard || bestCard.hits === 0) {
        pending.push({ item, reason: `Nao encontrei "${item.termo_busca}" disponivel em MULTILAB` });
        continue;
      }

      const ok = await fillCardAndClickCart(page, '[role="dialog"], .MuiDialog-paper', bestCard.btnIdx, item.quantidade);
      if (ok) added.push({ item, matchedTitle: bestCard.title, price: bestCard.price, distributor: bestCard.distributor });
    } catch (err) {
      pending.push({ item, reason: err.message });
    }
  }

  // Fecha o modal Catalogo A-Z no X superior direito
  await closeMercadoFarmaModal(page);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(800);

  return { added, pending };
}

/**
 * Fluxo EMS MARCAS:
 * 1. Clica em "Catalogo A a Z" la em cima no cabecalho
 * 2. Pesquisa na barra "Pesquise um produto da EMS Marcas..."
 * 3. Prioriza SEMPRE Mixfarma - AL (so usa Acripel se nao tiver quantidade suficiente na Mixfarma)
 * 4. Coloca a quantidade e clica no botao do carrinho do card
 * 5. Clica em "Carrinho" la em cima na direita
 */
async function addEmsMarcasItems(page, emsItems) {
  const topCatalogLink = page.locator('a:has-text("Catálogo A a Z"), button:has-text("Catálogo A a Z")').first();
  await topCatalogLink.waitFor({ state: 'visible', timeout: 10000 });
  await topCatalogLink.click();
  await page.waitForTimeout(2200);

  const searchInp = page
    .locator('input[placeholder*="Pesquise um produto"], input[placeholder*="EMS Marcas"]')
    .first();
  await searchInp.waitFor({ state: 'visible', timeout: 10000 });

  const added = [];
  const pending = [];

  for (const item of emsItems) {
    if (item.ambiguo || !item.quantidade || item.quantidade <= 0) {
      pending.push({ item, reason: item.motivo_duvida || 'Quantidade invalida' });
      continue;
    }

    try {
      const firstWord = normalizeText(item.termo_busca).split(' ')[0] || item.termo_busca;
      await searchInp.click();
      await searchInp.fill('');
      await searchInp.fill(firstWord);
      await searchInp.press('Enter');
      await page.waitForTimeout(2000);

      const tokens = normalizeText(item.termo_busca).split(' ').filter((t) => t.length >= 2);
      const bestCard = await page.evaluate(
        ({ searchTokens, wantedQty }) => {
          const cartBtns = Array.from(document.querySelectorAll('button')).filter((b) =>
            /R\$\s*[\d.,]+/.test(b.innerText || '')
          );

          let best = null;
          for (let i = 0; i < cartBtns.length; i++) {
            const btn = cartBtns[i];
            const card = btn.closest('div[class*="card" i], div[class*="product" i], article') || btn.parentElement?.parentElement;
            if (!card) continue;
            const text = card.innerText || '';
            const stockMatch = text.match(/(\d+)\s*un\.\s*dispon/i);
            const stock = stockMatch ? Number.parseInt(stockMatch[1], 10) : 0;
            if (stock <= 0) continue;

            const upper = text
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .toUpperCase()
              .replace(/(\d)([A-Z])/g, '$1 $2');

            const hits = searchTokens.filter((t) => upper.includes(t)).length;
            const isMixfarma = /MIXFARMA/i.test(text);
            const hasEnoughStock = stock >= wantedQty;
            // Prioridade: 1) mais tokens correspondentes, 2) Mixfarma com estoque suficiente, 3) mais barato
            const distPriority = isMixfarma && hasEnoughStock ? 2 : hasEnoughStock ? 1 : 0;
            const priceMatch = text.match(/R\$\s*([\d.]+,\d{2})/);
            const price = priceMatch ? Number.parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.')) : 999999;

            const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
            const title = (lines.find((l) => l.length > 6 && !/^\d+[.,]\d+%$/.test(l)) || lines[0] || '').slice(0, 90);
            const distributor = isMixfarma ? 'Mixfarma - AL' : /ACRIPEL/i.test(text) ? 'Acripel - AL' : 'Distribuidor';

            if (
              !best ||
              hits > best.hits ||
              (hits === best.hits && distPriority > best.distPriority) ||
              (hits === best.hits && distPriority === best.distPriority && price < best.price)
            ) {
              best = { btnIdx: i, hits, distPriority, price, title, distributor, stock };
            }
          }
          return best;
        },
        { searchTokens: tokens, wantedQty: item.quantidade }
      );

      if (!bestCard || bestCard.hits === 0) {
        pending.push({ item, reason: `Nao encontrei "${item.termo_busca}" disponivel em EMS Marcas` });
        continue;
      }

      const ok = await fillCardAndClickCart(page, null, bestCard.btnIdx, item.quantidade);
      if (ok) {
        added.push({
          item,
          matchedTitle: bestCard.title,
          price: bestCard.price,
          distributor: bestCard.distributor,
        });
      }
    } catch (err) {
      pending.push({ item, reason: err.message });
    }
  }

  // Clica em "Carrinho" la em cima na direita para revisar e ficar pronto para enviar
  const topCartBtn = page.locator('a:has-text("Carrinho"), button:has-text("Carrinho")').first();
  if (await topCartBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await topCartBtn.click();
    await page.waitForTimeout(2200);
  }

  return { added, pending };
}

/**
 * Fecha o modal ativo (Catalogo A-Z ou Lista de Combos) clicando exatamente no "X"
 * na mesma barra de titulo de "Lista de Combos" / "Catalogo A-Z" (com fallback para Escape).
 */
async function closeMercadoFarmaModal(page) {
  const closed = await page.evaluate(() => {
    // 1. Procura a barra de cabecalho contendo "Lista de Combos" ou "Catalogo A-Z" ou "Voltar"
    const headers = Array.from(document.querySelectorAll('h1, h2, h3, h4, div, span')).filter((el) => {
      const t = (el.innerText || '').trim();
      return /^(Lista de Combos|Cat[aá]logo A-Z)$/i.test(t) && el.getBoundingClientRect().width > 0;
    });

    for (const h of headers) {
      const hRect = h.getBoundingClientRect();
      let bar = h.parentElement;
      for (let i = 0; i < 3 && bar; i++) {
        const candidates = Array.from(bar.querySelectorAll('button, [role="button"], svg'))
          .map((el) => ({ el, r: el.getBoundingClientRect() }))
          .filter(
            ({ r }) =>
              r.width > 0 &&
              r.height > 0 &&
              r.width < 60 &&
              Math.abs(r.top - hRect.top) < 40 &&
              r.left > hRect.right
          )
          .sort((a, b) => b.r.right - a.r.right);

        if (candidates.length > 0) {
          const target = candidates[0].el.closest('button, [role="button"]') || candidates[0].el;
          target.click();
          return true;
        }
        bar = bar.parentElement;
      }
    }

    // 2. Fallback: botao/icone no canto superior direito do dialog
    const dialog = document.querySelector('[role="dialog"], .MuiDialog-paper');
    if (dialog) {
      const dRect = dialog.getBoundingClientRect();
      const btn = Array.from(dialog.querySelectorAll('button, [role="button"], svg'))
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 0 && r.width < 60 && r.top - dRect.top < 70 && dRect.right - r.right < 70)
        .sort((a, b) => b.r.right - a.r.right)[0];
      if (btn) {
        (btn.el.closest('button, [role="button"]') || btn.el).click();
        return true;
      }
    }

    return false;
  });

  if (!closed) {
    await page.keyboard.press('Escape');
  }
  await page.waitForTimeout(1000);
}

/**
 * Abre "Lista de Combos" em Pedido massivo e mapeia todos os produtos em promocao com
 * preco e quantidade minima (sem adicionar ainda).
 */
async function scanMercadoFarmaCombos(page) {
  const combosBtn = page.locator('button:has-text("Lista de Combos")').first();
  if (!(await combosBtn.isVisible({ timeout: 2500 }).catch(() => false))) {
    return [];
  }

  await combosBtn.click();
  await page.waitForTimeout(1800);

  const comboCount = await page.locator('[role="dialog"] button:has-text("Adicionar"), button:has-text("Adicionar")').count();
  const catalog = [];

  for (let cIdx = 0; cIdx < Math.min(comboCount, 6); cIdx++) {
    const addBtns = page.locator('button:has-text("Adicionar")');
    if ((await addBtns.count()) <= cIdx) break;

    await addBtns.nth(cIdx).click();
    await page.waitForTimeout(1600);

    const comboData = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"], .MuiDialog-paper') || document;
      const bodyText = dialog.innerText || '';
      const headerLine = (bodyText.split('\n').map((l) => l.trim()).find((l) => l.length > 3 && !/^Voltar$/i.test(l)) || 'Combo');
      const comboMinMatch = bodyText.match(/Quantidade m[ií]nima do combo\s*\d+\s*\/\s*(\d+)/i);
      const comboMinQty = comboMinMatch ? Number.parseInt(comboMinMatch[1], 10) : 1;

      const inputs = Array.from(dialog.querySelectorAll('input[type="number"], input[type="text"], input:not([type])'))
        .filter((inp) => {
          const ph = inp.getAttribute('placeholder') || '';
          return !/Buscar|Pesquis/i.test(ph);
        });

      const products = [];
      for (let i = 0; i < inputs.length; i++) {
        const row = inputs[i].closest('div[class*="row" i], div[class*="item" i], div[class*="product" i], li') ||
          inputs[i].parentElement?.parentElement?.parentElement;
        if (!row) continue;
        const text = row.innerText || '';
        const minMatch = text.match(/m[ií]n\.\s*(\d+)\s*un/i);
        const stMatch = text.match(/Pre[cç]o\s*ST:\s*R\$\s*([\d.]+,\d{2})/i);
        const liqMatch = text.match(/Pre[cç]o\s*L[ií]q\.:\s*R\$\s*([\d.]+,\d{2})/i);
        const rawPrice = (stMatch || liqMatch)?.[1] || '';
        const price = rawPrice ? Number.parseFloat(rawPrice.replace(/\./g, '').replace(',', '.')) : 999999;
        const title = (text.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '').slice(0, 100);
        const minQty = Math.max(comboMinQty, minMatch ? Number.parseInt(minMatch[1], 10) : 1);

        if (title) {
          products.push({ prodIdx: i, title, minQty, price });
        }
      }
      return { comboName: headerLine, comboMinQty, products };
    });

    for (const p of comboData.products) {
      catalog.push({
        comboIdx: cIdx,
        comboName: comboData.comboName,
        ...p,
      });
    }

    // Volta para a lista de combos
    const backBtn = page.locator('button:has-text("Voltar"), a:has-text("Voltar")').first();
    if (await backBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(1200);
    } else {
      break;
    }
  }

  await closeMercadoFarmaModal(page);
  return catalog;
}

/**
 * Adiciona 1 item diretamente dentro de um Combo especifico da Lista de Combos.
 */
async function addItemInsideCombo(page, comboEntry, qty) {
  await selectMixfarmaDistributors(page);

  const combosBtn = page.locator('button:has-text("Lista de Combos")').first();
  await combosBtn.waitFor({ state: 'visible', timeout: 8000 });
  await combosBtn.click();
  await page.waitForTimeout(1800);

  const addBtns = page.locator('button:has-text("Adicionar")');
  await addBtns.nth(comboEntry.comboIdx).click();
  await page.waitForTimeout(1600);

  const filled = await page.evaluate(
    ({ prodIdx, quantity }) => {
      const dialog = document.querySelector('[role="dialog"], .MuiDialog-paper') || document;
      const inputs = Array.from(dialog.querySelectorAll('input[type="number"], input[type="text"], input:not([type])'))
        .filter((inp) => !/Buscar|Pesquis/i.test(inp.getAttribute('placeholder') || ''));
      const inp = inputs[prodIdx];
      if (!inp) return false;
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (nativeSetter) nativeSetter.call(inp, String(quantity));
      else inp.value = String(quantity);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    { prodIdx: comboEntry.prodIdx, quantity: qty }
  );

  await page.waitForTimeout(800);

  const addOrderBtn = page.locator('button:has-text("Adicionar ao pedido")').first();
  if (filled && (await addOrderBtn.isVisible({ timeout: 3000 }).catch(() => false)) && (await addOrderBtn.isEnabled().catch(() => false))) {
    await addOrderBtn.click();
    await page.waitForTimeout(1500);
    await closeMercadoFarmaModal(page);
    return true;
  }

  await closeMercadoFarmaModal(page);
  return false;
}

/**
 * Executa o lancamento em RASCUNHO no Mercado Farma (verificando Lista de Combos + EMS MARCAS + MULTILAB).
 */
export async function submitDraftToMercadoFarma(order, mfItems) {
  let cnpjInfo = null;
  try {
    cnpjInfo = await lookupClientCnpjInNexfar(order);
  } catch {}

  const page = await getOrOpenPage(config.mercadoFarmaUrl, 'mercadofarma');
  await ensureMercadoFarmaLoggedIn(page);
  await selectStoreInMercadoFarma(page, cnpjInfo, order.razao_social);
  await acceptCookiesIfVisible(page);
  await selectMixfarmaDistributors(page);

  // 1. Verifica Lista de Combos disponiveis antes de ir ao Catalogo A-Z
  let comboCatalog = [];
  try {
    comboCatalog = await scanMercadoFarmaCombos(page);
  } catch {}

  const added = [];
  const pending = [];
  const comboDecisions = [];
  const remainingItems = [];

  for (const item of mfItems) {
    if (item.ambiguo || !item.quantidade || item.quantidade <= 0) {
      pending.push({ item, reason: item.motivo_duvida || 'Quantidade invalida' });
      continue;
    }

    const tokens = normalizeText(item.termo_busca).split(' ').filter((t) => t.length >= 2);
    const matchingCombos = comboCatalog
      .map((c) => {
        const normTitle = normalizeText(c.title);
        const hits = tokens.filter((t) => normTitle.includes(t)).length;
        return { ...c, hits };
      })
      .filter((c) => c.hits >= Math.min(2, tokens.length))
      .sort((a, b) => (b.hits !== a.hits ? b.hits - a.hits : a.price - b.price));

    const bestCombo = matchingCombos[0];
    if (bestCombo) {
      if (item.quantidade >= bestCombo.minQty) {
        // Ja atinge quantidade minima do combo -> lanca direto no combo!
        const ok = await addItemInsideCombo(page, bestCombo, item.quantidade);
        if (ok) {
          added.push({
            item,
            matchedTitle: `${bestCombo.title} (COMBO: ${bestCombo.comboName})`,
            price: bestCombo.price,
            distributor: 'Mixfarma - AL',
          });
          continue;
        }
      } else {
        // Quantidade menor que o minimo do combo -> pergunta no Telegram!
        comboDecisions.push({
          item,
          order,
          cnpjInfo,
          comboEntry: bestCombo,
        });
        continue;
      }
    }

    remainingItems.push(item);
  }

  const emsItems = remainingItems.filter((i) => /EMS/i.test(i.laboratorio || ''));
  const multilabItems = remainingItems.filter((i) => !/EMS/i.test(i.laboratorio || ''));

  const readCartTotalNumber = async () => {
    return page.evaluate(() => {
      const text = document.body.innerText || '';
      const totalMatch = text.match(/Total[:\s]*R\$\s*([\d.]+,\d{2})/i);
      if (!totalMatch) return { raw: '', value: 0 };
      const val = Number.parseFloat(totalMatch[1].replace(/\./g, '').replace(',', '.'));
      return { raw: `R$ ${totalMatch[1]}`, value: Number.isFinite(val) ? val : 0 };
    });
  };

  let mergedEmsIntoMassivo = false;

  if (multilabItems.length > 0) {
    const res = await addMultilabItems(page, multilabItems);
    added.push(...res.added);
    pending.push(...res.pending);

    // Se o pedido MULTILAB nao atingiu a fatura minima de R$ 50,00 e ha itens EMS MARCAS,
    // adiciona os itens EMS MARCAS na mesma tela do Catalogo A-Z do Pedido Massivo para bater o minimo!
    if (emsItems.length > 0) {
      const currentTotal = await readCartTotalNumber();
      if (currentTotal.value < 50) {
        mergedEmsIntoMassivo = true;
        const emsRes = await addMultilabItems(page, emsItems);
        added.push(...emsRes.added);
        pending.push(...emsRes.pending);
      }
    }
  }

  if (emsItems.length > 0 && !mergedEmsIntoMassivo) {
    const res = await addEmsMarcasItems(page, emsItems);
    added.push(...res.added);
    pending.push(...res.pending);
  }

  const cartSummary = await readCartTotalNumber();

  const lines = [];
  lines.push(`🏥 Cliente: ${order.razao_social || ''}${cnpjInfo?.cnpj ? ` (${cnpjInfo.cnpj})` : ''}`);
  lines.push(`✅ Adicionados no Mercado Farma: ${added.length}/${mfItems.length}`);
  if (mergedEmsIntoMassivo) {
    lines.push('💡 EMS Marcas incluido junto no Pedido Massivo (Multilab) para atingir a fatura minima de R$ 50,00.');
  }
  if (comboDecisions.length > 0) {
    lines.push(`🎁 Aguardando sua decisao em Lista de Combos: ${comboDecisions.length} item(ns) (veja abaixo)`);
  }
  if (cartSummary.raw) {
    lines.push(`💰 Total no carrinho: ${cartSummary.raw}`);
  }
  if (cartSummary.value > 0 && cartSummary.value < 50) {
    lines.push('⚠️ ATENCAO: Valor abaixo da fatura minima de R$ 50,00 do Mercado Farma!');
  }

  if (added.length > 0) {
    lines.push('');
    added.forEach((a, i) => {
      const distLabel = a.distributor ? ` [${a.distributor}]` : '';
      const priceLabel = Number.isFinite(a.price) && a.price < 999999 ? ` (R$ ${a.price.toFixed(2).replace('.', ',')})` : '';
      lines.push(`${i + 1}. ${a.matchedTitle}${distLabel} — Qtd: ${a.item.quantidade}${priceLabel}`);
    });
  }

  if (pending.length > 0) {
    lines.push('');
    lines.push(`⚠️ Pendentes (${pending.length}):`);
    pending.forEach((p, i) => {
      lines.push(`${i + 1}. ${p.item.termo_busca} (Qtd: ${p.item.quantidade}) — ${p.reason}`);
    });
  }

  lines.push('');
  lines.push('🛑 Pedido em RASCUNHO no Mercado Farma. Confira e clique abaixo para enviar!');

  return {
    status: 'draft_ready',
    addedCount: added.length,
    comboDecisions,
    message: lines.join('\n'),
  };
}

/**
 * Executa a decisao do representante no Telegram para um item encontrado na Lista de Combos:
 * - "combo": aumenta para a quantidade minima e lanca dentro do Combo.
 * - "normal": fecha no X e lanca pelo Catalogo A-Z / A a Z no preco normal.
 */
export async function executeMercadoFarmaComboDecision(decision, choice) {
  const page = await getOrOpenPage(config.mercadoFarmaUrl, 'mercadofarma');
  await ensureMercadoFarmaLoggedIn(page);

  if (choice === 'combo') {
    const qty = decision.comboEntry.minQty;
    const ok = await addItemInsideCombo(page, decision.comboEntry, qty);
    if (!ok) {
      return { message: `⚠️ Nao consegui lancar "${decision.comboEntry.title}" no combo. Tente no Catalogo A-Z.` };
    }
    const priceLabel = Number.isFinite(decision.comboEntry.price)
      ? ` (R$ ${decision.comboEntry.price.toFixed(2).replace('.', ',')})`
      : '';
    return {
      message: `✅ Lancado no Combo (${decision.comboEntry.comboName}): ${decision.comboEntry.title} — Qtd: ${qty}${priceLabel}`,
    };
  }

  if (choice === 'normal') {
    await closeMercadoFarmaModal(page).catch(() => {});
    const isEms = /EMS/i.test(decision.item.laboratorio || '');
    const res = isEms
      ? await addEmsMarcasItems(page, [decision.item])
      : await addMultilabItems(page, [decision.item]);

    if (res.added.length > 0) {
      const a = res.added[0];
      const priceLabel = Number.isFinite(a.price) && a.price < 999999 ? ` (R$ ${a.price.toFixed(2).replace('.', ',')})` : '';
      return {
        message: `✅ Lancado fora do combo (Catalogo A-Z): ${a.matchedTitle} — Qtd: ${decision.item.quantidade}${priceLabel}`,
      };
    }
    return {
      message: `⚠️ Nao encontrei "${decision.item.termo_busca}" no Catalogo A-Z.`,
    };
  }

  return { message: '⏭️ Item pulado.' };
}

/**
 * Apos confirmacao do representante no Telegram:
 * Clica em "Enviar pedido", marca "O pedido nao tem ordem de compra" (se aparecer) e confirma o envio.
 */
export async function confirmAndSendMercadoFarmaOrder() {
  const page = await getOrOpenPage(config.mercadoFarmaUrl, 'mercadofarma');

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(500);

  const openSendBtn = page.locator('button:has-text("Enviar pedido")').first();
  await openSendBtn.waitFor({ state: 'visible', timeout: 8000 });
  await openSendBtn.click();
  await page.waitForTimeout(1500);

  // Se abrir o painel "Informacoes de pagamento", marca "O pedido nao tem ordem de compra" e clica em Enviar pedido
  const noPoLabel = page
    .locator('label:has-text("O pedido não tem ordem de compra"), label:has-text("O pedido nao tem ordem de compra")')
    .first();

  if (await noPoLabel.isVisible({ timeout: 3000 }).catch(() => false)) {
    const cb = noPoLabel.locator('input[type="checkbox"]').first();
    const isChecked = (await cb.count()) > 0 ? await cb.isChecked() : false;
    if (!isChecked) {
      await noPoLabel.click();
      await page.waitForTimeout(600);
    }

    const finalSendBtn = page.locator('button:has-text("Enviar pedido")').last();
    if (await finalSendBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await finalSendBtn.click();
      await page.waitForTimeout(2500);
    }
  }

  return {
    message: '✅ Pedido ENVIADO com sucesso no Mercado Farma!',
  };
}
