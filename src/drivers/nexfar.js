import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { getOrOpenPage } from './browser.js';
import { resolveFromNexfarCatalog, resolveExactEanForLab, correctProductNameFromCatalog } from '../data/nexfarCatalogIndex.js';
import { resolveClientFromStoreTable } from '../data/storeTable18.js';

function stripAccents(str) {
  return (str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeText(str) {
  return stripAccents(str)
    .toUpperCase()
    // Junta separador de milhar (ex: "50.000UI" -> "50000UI", "7.000UI" -> "7000UI")
    .replace(/(\d)\.(\d{3})\b/g, '$1$2')
    // Separa numero de unidade (ex: "100MG" -> "100 MG", "500ML" -> "500 ML")
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseBrlNumber(raw) {
  if (!raw) return Number.POSITIVE_INFINITY;
  const val = Number.parseFloat(raw.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(val) && val > 0 ? val : Number.POSITIVE_INFINITY;
}

function parseBrlPrice(text) {
  if (!text) return Number.POSITIVE_INFINITY;
  const finalMatches = [...text.matchAll(/Final:\s*R\$\s*([\d.]+,\d{2})/gi)];
  const candidates = finalMatches.length > 0
    ? finalMatches.map((m) => m[1])
    : [...text.matchAll(/R\$\s*([\d.]+,\d{2})/gi)].map((m) => m[1]);

  const values = candidates.map(parseBrlNumber).filter(Number.isFinite);
  return values.length > 0 ? Math.min(...values) : Number.POSITIVE_INFINITY;
}

/**
 * Extrai preco normal e eventual "Melhor condicao (R$ X a partir de N un)" do texto do card.
 */
function parseCardPricing(fullText) {
  const text = fullText || '';

  // Remove o bloco "Melhor condicao ... a partir de N un" para ler o preco normal unitario
  const bestCondRegex = /Melhor condi[cç][aã]o[\s\S]{0,140}?R\$\s*([\d.]+,\d{2})[\s\S]{0,60}?a partir de\s*(\d+)\s*un/i;
  const bestMatch = text.match(bestCondRegex);

  let bestCondPrice = Number.POSITIVE_INFINITY;
  let bestCondMinQty = 0;
  if (bestMatch) {
    bestCondPrice = parseBrlNumber(bestMatch[1]);
    bestCondMinQty = Number.parseInt(bestMatch[2], 10) || 0;
    // Verifica se ha "Final: R$ X,XX" logo dentro do bloco da melhor condicao
    const afterBest = text.slice(bestMatch.index, bestMatch.index + 220);
    const bestFinal = afterBest.match(/Final:\s*R\$\s*([\d.]+,\d{2})/i);
    if (bestFinal) {
      bestCondPrice = parseBrlNumber(bestFinal[1]);
    }
  }

  const textWithoutBest = bestMatch
    ? text.slice(0, bestMatch.index) + text.slice(bestMatch.index + bestMatch[0].length + 40)
    : text;

  // Preco normal: primeiro "Final: R$ X,XX" antes da tabela/melhor condicao, ou primeiro "R$ X,XX"
  const normalFinal = textWithoutBest.match(/Final:\s*R\$\s*([\d.]+,\d{2})/i);
  const normalRaw = normalFinal || textWithoutBest.match(/R\$\s*([\d.]+,\d{2})/i);
  const normalPrice = normalRaw ? parseBrlNumber(normalRaw[1]) : parseBrlPrice(text);

  return {
    normalPrice,
    bestCondPrice,
    bestCondMinQty,
    effectivePrice: Math.min(normalPrice, bestCondPrice),
  };
}

function buildSearchParam(textSearch, isProduct = false, overrides = {}) {
  const payload = isProduct
    ? {
        textSearch,
        page: overrides.page || 1,
        pageSize: 36,
        advancedTextSearch: true,
        sort: overrides.sort || { reverse: true, property: 'topProducts' },
        activeFilterList: overrides.activeFilterList || {},
        autoCompleteObject: { property: null, value: null, value2: null },
      }
    : {
        textSearch,
        page: 1,
        pageSize: 36,
        advancedTextSearch: true,
        sort: { property: 'name', direction: 'ASC', reverse: false },
        activeFilterList: {},
        autoCompleteObject: { property: null, value: null, value2: null },
      };

  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  return encodeURIComponent(b64);
}

function getBaseOrigin() {
  const url = new URL(config.nexfarUrl);
  return url.origin;
}

/**
 * Se o Nexfar redirecionar para a tela de login (ex: sessao expirada na nuvem),
 * faz login automaticamente usando NEXFAR_EMAIL e NEXFAR_PASSWORD do .env.
 */
async function ensureNexfarLoggedIn(page) {
  const isLoginUrl = /login|auth/i.test(page.url());
  const passwordInput = page.locator('input[type="password"]').first();
  const hasPasswordField = await passwordInput.isVisible({ timeout: 1500 }).catch(() => false);

  if (!isLoginUrl && !hasPasswordField) {
    return;
  }

  if (!config.nexfarEmail || !config.nexfarPassword) {
    throw new Error(
      'Sessao expirada no Nexfar. Faca login no Chrome aberto (ou configure NEXFAR_EMAIL e NEXFAR_PASSWORD no .env para login automatico).'
    );
  }

  const emailInput = page
    .locator('input[type="email"], input[name*="email" i], input[name*="user" i], input[name*="login" i], input[type="text"]')
    .first();

  await emailInput.waitFor({ state: 'visible', timeout: 8000 });
  await emailInput.fill(config.nexfarEmail);
  await passwordInput.fill(config.nexfarPassword);

  const submitBtn = page
    .locator('button[type="submit"], button:has-text("ENTRAR"), button:has-text("ACESSAR"), button:has-text("LOGIN")')
    .first();

  if (await submitBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await submitBtn.click();
  } else {
    await passwordInput.press('Enter');
  }

  await page.waitForURL(/#\/seller\//, { timeout: 20000 });
  await page.waitForTimeout(1500);
}

function buildClientSearchQueries(razaoClean, cnpjRaw, cnpjDigits) {
  if (cnpjDigits.length === 14) {
    return [cnpjDigits];
  }

  if (!razaoClean) {
    return cnpjRaw ? [cnpjRaw] : [];
  }

  if (normalizeText(razaoClean) === 'JIE' || normalizeText(razaoClean) === 'J I E') {
    return ['J I E'];
  }

  const words = stripAccents(razaoClean)
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !/^(DE|DA|DO|DOS|DAS|E|LTDA|ME|EPP|EIRELI|S\/A|SA)$/i.test(w));

  const queries = [];
  const genericFirst = /^(FARMACIA|DROGARIA|COMERCIO|DISTRIBUIDORA|REDE|LOJA|LJ)$/i;

  if (words.length >= 1) {
    if (genericFirst.test(words[0]) && words.length >= 2) {
      // Ex: "Farmacia Simoes Ltda" -> pesquisa "Simoes" ou "Farmacia Simoes"
      queries.push(words[1]);
      queries.push(`${words[0]} ${words[1]}`);
    } else {
      // Ex: "ERICO LUCENA DE ARAUJO" -> 1º tenta "ERICO", variacao PH->F ("RAPHAEL"->"RAFAEL"), 2º "LUCENA"
      queries.push(words[0]);
      if (/PH/i.test(words[0])) {
        queries.push(words[0].replace(/PH/gi, 'F'));
      }
      if (words.length >= 2) {
        queries.push(words[1]);
        queries.push(`${words[0]} ${words[1]}`);
      }
    }
  }

  queries.push(razaoClean);
  if (cnpjRaw) {
    queries.push(cnpjRaw);
  }
  return [...new Set(queries.filter(Boolean))];
}

/**
 * Seleciona o cliente no Nexfar, clica em "INICIAR PEDIDO" e trata o modal de notificacoes.
 */
async function selectClientAndStartOrder(page, order) {
  const resolved = resolveClientFromStoreTable(order);
  const cnpjRaw = (resolved.cnpj || '').trim();
  const cnpjDigits = cnpjRaw.replace(/\D/g, '');
  let razaoClean = stripAccents(resolved.razao_social || '');

  if (normalizeText(razaoClean) === 'JIE') {
    razaoClean = 'J I E';
  }

  const queries = buildClientSearchQueries(razaoClean, cnpjRaw, cnpjDigits);
  if (queries.length === 0) {
    throw new Error('Razao social ou CNPJ nao informados. Use /editar para informar o cliente.');
  }

  const origin = getBaseOrigin();
  const targetNorm = normalizeText(razaoClean || cnpjRaw);
  const targetWords = targetNorm
    .split(' ')
    .filter((w) => w.length >= 2 && !/^(DE|DA|DO|DOS|DAS|LTDA|ME|EPP)$/i.test(w));

  let chosenIndex = -1;
  let lastError = '';

  for (const query of queries) {
    const clientUrl = `${origin}/#/seller/client-selector?search=${buildSearchParam(query, false)}`;
    await page.goto(clientUrl, { waitUntil: 'domcontentloaded' });

    if (page.url().includes('login')) {
      await ensureNexfarLoggedIn(page);
      await page.goto(clientUrl, { waitUntil: 'domcontentloaded' });
    }

    const startButtons = page.locator('button:has-text("INICIAR PEDIDO")');
    await startButtons.first().waitFor({ state: 'visible', timeout: 7000 }).catch(() => {});
    await page.waitForTimeout(800);

    const count = await startButtons.count();
    if (count === 0) {
      lastError = `Nenhum cliente encontrado para "${query}".`;
      continue;
    }

    const cards = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button')).filter((b) =>
        (b.innerText || '').toUpperCase().includes('INICIAR PEDIDO')
      );
      return btns.map((btn, idx) => {
        const box = btn.closest('.MuiCard-root, .MuiPaper-root') || btn.parentElement;
        return { idx, text: (box?.innerText || '').slice(0, 700) };
      });
    });

    // 1. Se houver final de CNPJ (ex: "0003-51", "0001-78", "0001", "0002"), filtra por ele
    let filteredCards = cards;
    if (cnpjRaw) {
      const suffixMatch = cards.filter((c) => {
        const textUpper = c.text.toUpperCase();
        const textDigits = c.text.replace(/\D/g, '');
        return (
          textUpper.includes(cnpjRaw.toUpperCase()) ||
          textUpper.includes(`/${cnpjRaw.toUpperCase()}`) ||
          (cnpjDigits.length >= 4 && textDigits.includes(cnpjDigits))
        );
      });
      if (suffixMatch.length === 1) {
        chosenIndex = suffixMatch[0].idx;
        break;
      }
      if (suffixMatch.length > 1) {
        filteredCards = suffixMatch;
      } else if (queries.length > 1) {
        // Nao bateu o final do CNPJ nessa busca — tenta a proxima query (ex: segundo nome)
        lastError = `Nao encontrei o final de CNPJ "${cnpjRaw}" na busca por "${query}".`;
        continue;
      }
    }

    if (filteredCards.length === 1) {
      chosenIndex = filteredCards[0].idx;
      break;
    }

    // 2. Desempata pelas palavras da razao social
    let bestScore = -1;
    let bestIdx = -1;
    let tied = false;
    for (const card of filteredCards) {
      const cardNorm = normalizeText(card.text);
      const score = targetWords.filter((w) => cardNorm.includes(w)).length;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = card.idx;
        tied = false;
      } else if (score === bestScore) {
        tied = true;
      }
    }

    if (bestScore > 0 && !tied) {
      chosenIndex = bestIdx;
      break;
    }

    const names = filteredCards
      .slice(0, 4)
      .map((c) => c.text.split('\n')[0]?.trim())
      .filter(Boolean)
      .join(', ');
    lastError = `Encontrei ${filteredCards.length} clientes parecidos para "${query}" (${names}).`;
  }

  if (chosenIndex < 0) {
    throw new Error(
      `${lastError || `Nenhum cliente encontrado para "${razaoClean || cnpjRaw}".`} ` +
      `Use /editar para informar a Razao Social ou o final do CNPJ.`
    );
  }

  const startButtons = page.locator('button:has-text("INICIAR PEDIDO")');
  await startButtons.nth(chosenIndex).click();

  // Trata os modais de "Carrinho Ativo" e "Notificacoes" (ex: titulos vencidos/a vencer)
  let clientNotice = '';
  let continuedActiveCart = false;
  const continueCartBtn = page.locator('button:has-text("CONTINUAR CARRINHO")').first();
  const okButton = page.locator('button:has-text("OK, ESTOU CIENTE")').first();

  try {
    await Promise.race([
      page.waitForURL(/#\/seller\/product/, { timeout: 10000 }),
      continueCartBtn.waitFor({ state: 'visible', timeout: 10000 }),
      okButton.waitFor({ state: 'visible', timeout: 10000 }),
    ]);

    if (await continueCartBtn.isVisible().catch(() => false)) {
      continuedActiveCart = true;
      await continueCartBtn.click();
      await Promise.race([
        page.waitForURL(/#\/seller\/product/, { timeout: 8000 }),
        okButton.waitFor({ state: 'visible', timeout: 8000 }),
      ]).catch(() => {});
    }

    if (await okButton.isVisible().catch(() => false)) {
      clientNotice = await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"], .MuiDialog-paper');
        return dialog ? (dialog.innerText || '').replace(/Notificações|OK, ESTOU CIENTE/gi, '').trim().replace(/\s+/g, ' ') : '';
      });
      await okButton.click();
    }
  } catch {
    // Segue para aguardar a tela de produtos
  }

  await page.waitForURL(/#\/seller\/product/, { timeout: 15000 });
  await page.waitForTimeout(1200);
  return { clientNotice, continuedActiveCart };
}

/**
 * Abre o carrinho ativo no Nexfar, le os itens ja lancados (titulo, quantidade e preco)
 * e volta para a tela de produtos para reaproveitar itens identicos sem redigitar.
 */
async function readActiveCartItems(page) {
  try {
    const cartBtn = page.locator('.cart-list-slider button').first();
    if (!(await cartBtn.isVisible({ timeout: 3000 }).catch(() => false))) return [];

    await cartBtn.click();
    await page.waitForURL(/#\/seller\/cart/, { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1000);

    const prodTab = page.locator('[role="tab"]:has-text("PRODUTOS"), button:has-text("PRODUTOS")').first();
    if (await prodTab.isVisible({ timeout: 4000 }).catch(() => false)) {
      await prodTab.click();
      await page.waitForTimeout(1000);
    }

    const items = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="number"]'));
      const results = [];
      for (const inp of inputs) {
        const qty = Number.parseInt(inp.value || '0', 10);
        if (!Number.isFinite(qty) || qty <= 0) continue;
        const card = inp.closest('.MuiCard-root, .MuiPaper-root, tr') || inp.parentElement?.parentElement?.parentElement;
        if (!card) continue;
        const fullText = (card.innerText || '').trim();
        const lines = fullText.split('\n').map((l) => l.trim()).filter(Boolean);
        const title = lines.find((l) => l.length >= 6 && !/^\d+$/.test(l) && !/^R\$/.test(l) && !/^ALAGOAS$/i.test(l)) || lines[0] || '';
        const priceMatches = [...fullText.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) => m[1]);
        results.push({
          title,
          qty,
          priceRaw: priceMatches[0] || '',
          fullText: fullText.slice(0, 500),
        });
      }
      return results;
    });

    // Volta para a tela de produtos
    const backBtn = page.locator('button:has-text("VOLTAR")').first();
    if (await backBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
      await backBtn.click();
      await page.waitForURL(/#\/seller\/product/, { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(800);
    } else {
      await page.goto(`${getBaseOrigin()}/#/seller/product`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1000);
    }

    return items.map((it) => ({
      ...it,
      titleNorm: normalizeText(it.title),
      price: parseBrlNumber(it.priceRaw),
    }));
  } catch {
    return [];
  }
}

function findMatchingCartItem(item, cartItems) {
  if (!cartItems || cartItems.length === 0) return null;
  const constraints = extractStrictConstraints(item.termo_busca);
  const termNorm = normalizeText(item.termo_busca);
  const skipPrefixes = new Set([
    'GEN', 'GENERICO', 'CLOR', 'CLORIDRATO', 'MAL', 'MALEATO', 'SULF', 'SULFATO',
    'ACIDO', 'DIPROPIONATO', 'BESILATO', 'SUCCINATO', 'COLIRIO', 'NEO', 'ENAN', 'DE', 'DA', 'DO',
  ]);
  const mainWord = termNorm.split(' ').find((w) => w.length >= 4 && !/^\d+$/.test(w) && !skipPrefixes.has(w)) || '';
  const mainPrefix = mainWord.length <= 7 ? mainWord : mainWord.slice(0, 7);

  for (const c of cartItems) {
    if (constraints.isCombo && constraints.comboPrefixes.length >= 2) {
      if (!constraints.comboPrefixes.every((p) => c.titleNorm.includes(p))) continue;
    } else if (mainPrefix && !c.titleNorm.includes(mainPrefix)) {
      continue;
    }
    if (constraints.dosages.length > 0 && !constraints.dosages.every((d) => new RegExp(`\\b${d}\\b`).test(c.titleNorm))) {
      continue;
    }
    if (constraints.packCount && !matchesPackCount(c.title, c.titleNorm, constraints.packCount)) {
      continue;
    }
    if (constraints.form && !matchesFormConstraint(c.titleNorm, constraints.form)) {
      continue;
    }
    if (item.laboratorio && !matchesLabName(c.lab, item.laboratorio, c.fullText)) {
      continue;
    }
    return c;
  }
  return null;
}

function stripLabGroupSuffix(rawLab) {
  return String(rawLab || '').replace(/\s*-\s*GRUPO\b.*$/i, '').trim();
}

function matchesLabName(candidateLab, requestedLab, fallbackText = '') {
  const req = normalizeText(stripLabGroupSuffix(requestedLab));
  if (!req) return true;
  const primary = normalizeText(stripLabGroupSuffix(candidateLab));
  if (primary) {
    if (req.length <= 4) {
      return new RegExp(`\\b${req}\\b`).test(primary);
    }
    return primary.includes(req);
  }
  const cleanFallback = normalizeText(String(fallbackText || '').replace(/\s*-\s*GRUPO\s+[A-Z0-9\s]+/gi, ' '));
  if (req.length <= 4) {
    return new RegExp(`\\b${req}\\b`).test(cleanFallback);
  }
  return cleanFallback.includes(req);
}

/**
 * Ativa "ESTOQUE DISPONIVEL" e ordenacao "Melhor Condicao" na tela de produtos
 * e retorna o estado de filtro/ordenacao gerado na URL para reutilizar em cada busca.
 */
async function setSidebarManufacturerFilter(page, manufacturerName, shouldCheck) {
  if (!manufacturerName) return false;
  try {
    const labNorm = normalizeText(manufacturerName);
    const toggleLabel = async () =>
      page.evaluate(
        ({ targetLab, wantChecked }) => {
          const labels = Array.from(document.querySelectorAll('label'));
          const match = labels.find((l) => {
            const t = (l.innerText || '')
              .replace(/\s*-\s*GRUPO\b.*$/i, '')
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .toUpperCase()
              .trim();
            if (!t || t.length >= 40 || !l.querySelector('input[type="checkbox"]')) return false;
            return targetLab.length <= 4 ? new RegExp(`\\b${targetLab}\\b`).test(t) : t.includes(targetLab);
          });
          if (!match) return { found: false, changed: false };
          const cb = match.querySelector('input[type="checkbox"]');
          if (!cb) return { found: false, changed: false };
          if (Boolean(cb.checked) !== Boolean(wantChecked)) {
            match.click();
            return { found: true, changed: true };
          }
          return { found: true, changed: false };
        },
        { targetLab: labNorm, wantChecked: shouldCheck }
      );

    // Tenta localizar diretamente antes de digitar no campo de busca de fabricantes
    let res = await toggleLabel();
    const fabInput = page.locator('input[placeholder*="Pesquisar"]').last();
    const hasFabInput = await fabInput.isVisible({ timeout: 2000 }).catch(() => false);

    if (!res.found && hasFabInput) {
      await fabInput.scrollIntoViewIfNeeded();
      await fabInput.click();
      await fabInput.fill('');
      await fabInput.fill(manufacturerName.toLowerCase());
      await page.waitForTimeout(900);
      res = await toggleLabel();
    }

    if (res.changed) {
      await page.waitForTimeout(1000);
    }

    // Ao destravar o fabricante, limpa tambem o campo de busca da lateral direita
    if (!shouldCheck && hasFabInput) {
      await fabInput.fill('').catch(() => {});
      await page.waitForTimeout(400);
    }

    return res.found;
  } catch {
    return false;
  }
}

async function applyCatalogFilters(page, onlyManufacturer = '') {
  // 1. Marca o filtro "ESTOQUE DISPONIVEL" na lateral direita
  try {
    const stockFilter = page.locator('label:has-text("ESTOQUE DISPONÍVEL"), label:has-text("ESTOQUE DISPONIVEL")').first();
    if (await stockFilter.isVisible({ timeout: 3000 })) {
      const checkbox = stockFilter.locator('input[type="checkbox"]').first();
      const isChecked = (await checkbox.count()) > 0 ? await checkbox.isChecked() : false;
      if (!isChecked) {
        await stockFilter.click();
        await page.waitForTimeout(800);
      }
    }
  } catch {
    // Continua mesmo se o filtro ja estiver ativo ou oculto
  }

  // 1b. Se o pedido pediu "SO NEO" / "SO EMS" / etc., pesquisa o fabricante na lateral direita e marca a caixa!
  if (onlyManufacturer) {
    try {
      const fabInput = page.locator('input[placeholder*="Pesquisar"]').last();
      if (await fabInput.isVisible({ timeout: 2500 }).catch(() => false)) {
        await fabInput.scrollIntoViewIfNeeded();
        await fabInput.click();
        await fabInput.fill('');
        await fabInput.fill(onlyManufacturer.toLowerCase());
        await page.waitForTimeout(1000);

        const labNorm = normalizeText(onlyManufacturer);
        const checked = await page.evaluate((targetLab) => {
          const labels = Array.from(document.querySelectorAll('label'));
          const match = labels.find((l) => {
            const t = (l.innerText || '')
              .replace(/\s*-\s*GRUPO\b.*$/i, '')
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .toUpperCase()
              .trim();
            if (!t || t.length >= 40 || !l.querySelector('input[type="checkbox"]')) return false;
            return targetLab.length <= 4 ? new RegExp(`\\b${targetLab}\\b`).test(t) : t.includes(targetLab);
          });
          if (!match) return false;
          const cb = match.querySelector('input[type="checkbox"]');
          if (cb && !cb.checked) match.click();
          return true;
        }, labNorm);

        if (checked) {
          await page.waitForTimeout(1000);
        }
      }
    } catch {
      // Continua com filtro por card como fallback
    }
  }

  // 2. Seleciona "Melhor Condicao" no dropdown "Ordenar por"
  try {
    const sortSelect = page.locator('.search-option-sort [role="combobox"], .search-option-sort [role="button"], .search-option-sort .MuiSelect-select').first();
    if (await sortSelect.isVisible({ timeout: 3000 })) {
      const currentText = (await sortSelect.innerText()).trim();
      if (!/Melhor Condi/i.test(currentText)) {
        await sortSelect.click();
        const bestCondOption = page.locator('li[role="option"]:has-text("Melhor Condição"), li[role="option"]:has-text("Melhor Condicao")').first();
        await bestCondOption.waitFor({ state: 'visible', timeout: 3000 });
        await bestCondOption.click();
        await page.waitForTimeout(1000);
      }
    }
  } catch {
    // Continua mesmo se o dropdown nao abrir
  }

  // 2b. Seleciona "36" no dropdown "Exibicao"
  try {
    const sizeSelect = page.locator('.search-option-item:has-text("Exibição") [role="combobox"], .search-option-item:has-text("Exibição") .MuiSelect-select').first();
    if (await sizeSelect.isVisible({ timeout: 3000 })) {
      const currentSize = (await sizeSelect.innerText()).trim();
      if (currentSize !== '36') {
        await sizeSelect.click();
        const opt36 = page.locator('li[role="option"]:has-text("36")').first();
        await opt36.waitFor({ state: 'visible', timeout: 3000 });
        await opt36.click();
        await page.waitForTimeout(800);
      }
    }
  } catch {
    // Continua (pageSize: 36 tambem e enviado direto na URL de busca)
  }

  // 3. Le o `sort` e `activeFilterList` reais que o Nexfar gravou na URL
  const state = await page.evaluate(() => {
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    const raw = params.get('search');
    if (!raw) return {};
    try {
      const parsed = JSON.parse(atob(decodeURIComponent(raw)));
      return {
        sort: parsed.sort,
        activeFilterList: parsed.activeFilterList,
      };
    } catch {
      return {};
    }
  });

  return state;
}

/**
 * Extrai a lista de termos de pesquisa a tentar no Nexfar.
 * - Medicamento simples: pesquisa somente o primeiro nome (ex: "NIMESULIDA").
 * - Associacao (contem "+"): tenta primeiro os nomes da associacao sem dosagem
 *   (ex: "AMOXICILINA CLAVULANATO") e, como fallback, o segundo principio ativo ("CLAVULANATO").
 */
const COMBO_ABBREV_MAP = {
  CETO: 'CETOCONAZOL',
  BETA: 'BETAMETASONA',
  NEOM: 'NEOMICINA',
  NEO: 'NEOMICINA',
  BACI: 'BACITRACINA',
  DEXCLOR: 'DEXCLORFENIRAMINA',
  CLAV: 'CLAVULANATO',
  HCTZ: 'HIDROCLOROTIAZIDA',
  HIDRO: 'HIDROCLOROTIAZIDA',
  PARAC: 'PARACETAMOL',
  OXIDO: 'OXIDO',
};

const COMBO_SALT_SKIP = new Set([
  'ENANTATO', 'ENAN', 'VALERATO', 'VAL', 'ACETATO', 'ACETOFENIDA',
  'CLORIDRATO', 'CLOR', 'MALEATO', 'MAL', 'SULFATO', 'SULFOMATO', 'SULFAT', 'SULF',
  'DIPROPIONATO', 'DIPRO', 'DIPR', 'FOSFATO', 'FOSF', 'BESILATO', 'SUCCINATO',
  'TARTARATO', 'MESILATO', 'HEMIFUMARATO', 'BROMIDRATO', 'PROPIONATO',
  'NITRATO', 'ACIDO', 'DISSODICO', 'SODICO', 'POTASSICO', 'DE', 'DA', 'DO', 'COM', 'EM',
]);

function expandComboPart(part) {
  const words = normalizeText(part).split(' ').filter((t) => /^[A-Z]{3,}$/.test(t));
  const w = words.find((t) => !COMBO_SALT_SKIP.has(t)) || words[0] || '';
  return COMBO_ABBREV_MAP[w] || w;
}

function buildSearchQueries(termoBusca) {
  const raw = (termoBusca || '').trim();
  const norm = normalizeText(raw);

  // Apelidos especiais que no Nexfar so aparecem por termo/EAN especifico
  if (norm.includes('NEOLEFRIN') && /\bNOITE\b/.test(norm)) {
    return ['7896714265933'];
  }
  if (norm.includes('COLIRIO TEUTO')) {
    return ['7896112141655', 'COLIRIO TEUTO'];
  }
  if (norm.includes('COLEGORIC')) {
    return ['COLEGORICO'];
  }
  if (norm.includes('CICLOPIROX')) {
    return ['CICLOPIROX'];
  }
  if (norm.includes('DIETILAMON')) {
    return ['DIETILAMONIO'];
  }
  if (norm.includes('HISTAMIN')) {
    return ['HISTAMIN'];
  }
  if (norm.includes('DORONA')) {
    return ['DORONA'];
  }
  if (norm.includes('VALERATO') && norm.includes('BETAMETASONA')) {
    return ['VALERATO'];
  }
  if (norm.includes('ASSEPTCARE')) {
    return ['ASSEPTCARE'];
  }
  if (norm.includes('ACEBROFILINA')) {
    return ['ACEBROFILINA'];
  }
  if (norm.includes('AZITROMICINA')) {
    return ['AZITROMICINA'];
  }
  if (norm.includes('DIPIRONA') && /\b(10|20|100)\s*ML\b/.test(norm)) {
    return ['DIPIRONA'];
  }
  if (/\bRESFEGRIP[EA]?\b/.test(norm)) {
    return ['RESFEGRIPE'];
  }
  if (/\bAG[IL]{1,2}GRIP\b/.test(norm)) {
    return ['AGIIGRIP DUO'];
  }
  if (/\b(VITAMINA\s+D(?:\s*3)?|VIT\s+D(?:\s*3)?|COLECALCIFEROL|D\s*3)\b/.test(norm)) {
    return ['D3'];
  }
  if (/\bOLMESA(?:RTANA)?\b/.test(norm)) {
    return ['OLMESARTANA'];
  }
  if (norm.includes('ATORVASTATINA')) {
    return ['ATORVASTATINA'];
  }
  if (norm.includes('NORETIST')) {
    return ['NORETIST', 'NORETISTERONA'];
  }
  const isDiprospanQuery =
    norm.includes('DIPROSPAN') ||
    (/\bBETA(?:METASONA)?\b/.test(norm) &&
      (/\bDIPROPIONATO\b/.test(norm) ||
        /\bFOSFATO\b/.test(norm) ||
        /\bBETA(?:METASONA)?\s*\+\s*BETA(?:METASONA)?\b/.test(raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()) ||
        /\b(INJ|INJETAVEL|AMP|AMPOLA)\b/.test(norm)) &&
      !norm.includes('CETOCONAZOL') &&
      !norm.includes('NEOMICIN') &&
      !norm.includes('GENTAMICIN') &&
      !norm.includes('SALICIL') &&
      !norm.includes('VALERATO') &&
      !/\b(CREME|CR|POMADA|POM|GEL|TOPICO|DERMAT|CAPILAR)\b/.test(norm));
  if (isDiprospanQuery) {
    return ['DIPROSPAN'];
  }
  if (norm.includes('NEO BRASIL')) {
    return ['NEO BRASIL'];
  }
  if (norm.includes('NEO FOLICO') || norm === 'FOLICO') {
    return ['FOLICO'];
  }
  if (norm.includes('NEOGERMINA')) {
    return ['NEOGERMINA'];
  }
  if (norm.includes('NEOPIRIDIN')) {
    return ['NEOPIRIDIN'];
  }
  if (norm.includes('RIFOTRAT') || norm.includes('RIFORTRAT')) {
    return ['RIFOTRAT'];
  }
  if (norm.includes('DECONGEX') || /\b(BRONF|BROMF|BROFEN|BRONFENIRAMINA|BROMFENIRAMINA)\b/.test(norm)) {
    return ['DECONGEX'];
  }
  if (/\bAMOX/.test(norm) && /\bCLAV/.test(norm)) {
    return ['CLAVUL', 'AMOX'];
  }

  const hasCombo = raw.includes('+');

  if (hasCombo) {
    const parts = raw.split('+').map(expandComboPart).filter(Boolean);
    const queries = [];
    // Se tiver NEOMICINA na associacao (ex: CETO+BETA+NEOM), pesquisa "NEOM" primeiro (poucos resultados e direto no alvo)
    if (parts.includes('NEOMICINA')) {
      queries.push('NEOM');
    }
    // Pesquisa pelo primeiro nome expandido (ex: "CETOCONAZOL", "DEXCLORFENIRAMINA")
    if (parts.length >= 1) {
      queries.push(parts[0]);
    }
    if (parts.length >= 2) {
      queries.push(`${parts[0]} ${parts[1]}`);
    }
    return [...new Set(queries)];
  }

  const saltPrefixes = new Set([
    'CLORIDRATO', 'CLOR', 'MALEATO', 'MAL', 'SULFATO', 'SULF', 'BESILATO',
    'SUCCINATO', 'DIPROPIONATO', 'FOSFATO', 'ACIDO', 'TARTARATO', 'MESILATO',
    'HEMIFUMARATO', 'BROMIDRATO', 'PROPIONATO', 'VALERATO', 'ACETATO', 'NITRATO',
    'DE', 'DA', 'DO', 'GEN', 'GENERICO', 'GENERICA',
  ]);

  const words = norm.split(' ').filter((w) => /^[A-Z]{2,}$/.test(w));
  if (words[0] === 'NEO' && words.length >= 2) {
    return [`NEO ${words[1]}`, words[1]];
  }
  const mainWord = words.find((w) => w.length >= 4 && !saltPrefixes.has(w)) || words[0] || raw.split(/\s+/)[0] || raw;
  if (/\b(CREME|CR)\b/.test(norm) && mainWord !== 'CREME') {
    return [`${mainWord} CR`, mainWord];
  }
  if (/\b(POMADA|POM)\b/.test(norm) && mainWord !== 'POMADA') {
    return [`${mainWord} POM`, mainWord];
  }
  return [mainWord];
}

/**
 * Extrai dosagens obrigatorias (ex: 875, 500, 100), palavras de associacao (ex: CETO+BETA+NEOM)
 * e forma farmaceutica / variante (CP, GTS, XRP/LIQUIDO, NOITE/DIA, ADULTO/INFANTIL).
 */
function extractStrictConstraints(termoBusca) {
  const norm = normalizeText(termoBusca);

  // Dosagens seguidas de unidade (MG, ML, MCG, G, UI)
  const dosageMatches = [...norm.matchAll(/\b(\d+)\s*(MG|ML|MCG|G|UI)\b/g)].map((m) => m[1]);

  // Equivalencia Diosmina + Hesperidina (Flavonid / Venaflon): 500mg = 450+50mg, 1000mg = 900+100mg
  if (/\b(FLAVONID|VENAFLON|DIOSMINA)\b/.test(norm)) {
    for (let i = 0; i < dosageMatches.length; i++) {
      if (dosageMatches[i] === '500') dosageMatches[i] = '450';
      if (dosageMatches[i] === '1000') dosageMatches[i] = '900';
    }
  }

  const rawUpFull = stripAccents(termoBusca || '').toUpperCase();
  const isDiprospan =
    norm.includes('DIPROSPAN') ||
    (/\bBETA(?:METASONA)?\b/.test(norm) &&
      (/\bDIPROPIONATO\b/.test(norm) ||
        /\bFOSFATO\b/.test(norm) ||
        /\bBETA(?:METASONA)?\s*\+\s*BETA(?:METASONA)?\b/.test(rawUpFull) ||
        /\b(INJ|INJETAVEL|AMP|AMPOLA)\b/.test(norm)) &&
      !norm.includes('CETOCONAZOL') &&
      !norm.includes('NEOMICIN') &&
      !norm.includes('GENTAMICIN') &&
      !norm.includes('SALICIL') &&
      !norm.includes('VALERATO') &&
      !/\b(CREME|CR|POMADA|POM|GEL|TOPICO|DERMAT|CAPILAR)\b/.test(norm));
  const isHistamin = norm.includes('HISTAMIN');
  const isDorona = norm.includes('DORONA');
  const isAsseptcare = norm.includes('ASSEPTCARE');
  const isAcebrofilina = norm.includes('ACEBROFILINA');
  const isDipironaMl = norm.includes('DIPIRONA') && /\b(10|20|100)\s*ML\b/.test(norm);
  const isAzitromicinaSusp =
    /\bAZITROMICINA\b/.test(norm) &&
    (/\b(600|900|1500)\b/.test(norm) || /\b(SUSP|SUSPENSAO|SUS|LIQ|PO)\b/.test(norm));
  const isValeratoBeta = norm.includes('VALERATO') && norm.includes('BETAMETASONA');
  const isNeogermina = norm.includes('NEOGERMINA');
  const isNeopiridin = norm.includes('NEOPIRIDIN');
  const isRifotrat = norm.includes('RIFOTRAT') || norm.includes('RIFORTRAT');
  const isDecongex = norm.includes('DECONGEX') || /\b(BRONF|BROMF|BROFEN|BRONFENIRAMINA|BROMFENIRAMINA)\b/.test(norm);
  const isAmoxClav = /\bAMOX/.test(norm) && /\bCLAV/.test(norm);
  const isOlmesartana = /\bOLMESA(?:RTANA)?\b/.test(norm);
  const isOlmesartanaCombo =
    isOlmesartana &&
    (termoBusca.includes('+') || /\b(HCTZ|HIDRO|HIDROCLOROTIAZIDA|ANLO|ANLODIPINO)\b/.test(norm));

  // Dosagens em associacoes de Olmesartana (ex: "20/12,5", "40+12,5mg", "40/25", "20/5", "40+10mg")
  const olmesartanaDosageRegexes = [];
  if (isOlmesartanaCombo) {
    const rawUp = stripAccents(termoBusca).toUpperCase();
    // 1o numero: 20 ou 40
    if (/\b40\b/.test(norm)) olmesartanaDosageRegexes.push(/\b40\b/);
    else if (/\b20\b/.test(norm)) olmesartanaDosageRegexes.push(/\b20\b/);
    // 2o numero: 12,5 | 25 | 10 | 5 (sem confundir 5 com 12,5 ou 25)
    if (/12[.,\s]+5\b/.test(rawUp) || /\b12\s+5\b/.test(norm)) {
      olmesartanaDosageRegexes.push(/\b12\s+5\b/);
    } else if (/\b25\b/.test(norm)) {
      olmesartanaDosageRegexes.push(/\b25\b/);
    } else if (/\b10\b/.test(norm)) {
      olmesartanaDosageRegexes.push(/\b10\b/);
    } else if (/(?:[+/]\s*5\b|\b5\s*MG\b|\b5\b)/.test(rawUp)) {
      olmesartanaDosageRegexes.push(/(?<!\b12\s)\b5\b/);
    }
  }
  const olmesartanaPartner = isOlmesartanaCombo
    ? /\b(ANLO|ANLODIPINO)\b/.test(norm)
      ? 'ANLO'
      : /\b(HCTZ|HIDRO|HIDROCLOROTIAZIDA)\b/.test(norm)
        ? 'HCTZ'
        : null
    : null;

  // Se for associacao com "+" (ou amoxicilina+clavulanato mesmo sem "+"), exige prefixo (4 letras) de CADA componente
  const comboParts = isAmoxClav
    ? ['AMOXICILINA', 'CLAVULANATO']
    : !isDiprospan && !isDecongex && !isDorona && !isOlmesartanaCombo && termoBusca.includes('+')
      ? termoBusca.split('+').map(expandComboPart).filter(Boolean)
      : [];
  const comboPrefixes = comboParts.map((w) => w.slice(0, 4));

  // Forma farmaceutica
  let form = null;
  if (norm.includes('CICLOPIROX') && /\b(SOL|SOLUCAO|15\s*ML|TOPICA|GTS|GOTAS)\b/.test(norm)) form = 'CICLOPIROX_SOL';
  else if (isNeogermina && /\b(FLACONETE|FLACONETES|FR|5\s*ML|SUSP|2\s*BI|4\s*BI|BILH)\b/.test(norm)) form = 'NEOGERMINA_FR';
  else if (isNeogermina && /\b(CAP|CAPS|CAPSULA|CAPSULAS|FLORA)\b/.test(norm)) form = 'COMPRIMIDO';
  else if (isNeopiridin && /\bSPRAY\b/.test(norm)) form = 'SPRAY';
  else if (isNeopiridin && /\b(PAST|PASTILHA|PASTILHAS|C\s*12)\b/.test(norm)) form = 'PASTILHA';
  else if (isValeratoBeta && /\b(CAPILAR|SOL|SOLUCAO|50\s*ML)\b/.test(norm)) form = 'CAPILAR';
  else if (/\b(COL|COLIRIO|OFT|OFTALMICO)\b/.test(norm)) form = 'COLIRIO';
  else if (/\b(GTS|GOT|GOTA|GOTAS)\b/.test(norm)) form = 'GOTAS';
  else if (/\b(XRP|XPE|XP|XAROPE|LIQUIDO|LIQ|SOLUCAO|SOL|SUSPENSAO|SUSP|SUS)\b/.test(norm)) form = 'XAROPE';
  else if (/\b(SACHE|SACHES|PO)\b/.test(norm)) form = 'SACHE';
  else if (/\b(CREME|CR)\b/.test(norm)) form = 'CREME';
  else if (/\b(POMADA|POM)\b/.test(norm)) form = 'POMADA';
  else if (/\bGEL\b/.test(norm)) form = 'GEL';
  else if (/\b(INJ|INJETAVEL|AMP|AMPOLA|AMPOLAS)\b/.test(norm)) form = 'INJETAVEL';
  else if (/\b(CP|COMP|COMPRIMIDO|COMPRIMIDOS|CPRS|CAP|CAPS|CAPSULA|CAPSULAS)\b/.test(norm)) form = 'COMPRIMIDO';

  // Azitromicina 200mg/5ml (suspensao pediatrica): no Nexfar vem como 600MG / 900MG / 1500MG SUSP (padrao 600MG)
  if (/\bAZITROMICINA\b/.test(norm) && dosageMatches.includes('200') && dosageMatches.includes('5')) {
    form = 'XAROPE';
    const filtered = dosageMatches.filter((d) => d !== '200' && d !== '5');
    dosageMatches.length = 0;
    dosageMatches.push(...(filtered.length > 0 ? filtered : ['600']));
  }

  // Regra especifica Decongex / Bronfeniramina+Fenilefrina:
  // C/12 = comprimido, 20ML = gotas/gts, 120ML = xarope/xrp
  if (isDecongex) {
    if (form === 'GOTAS' && !dosageMatches.includes('20')) {
      dosageMatches.push('20');
    } else if (form === 'XAROPE' && !dosageMatches.includes('120')) {
      dosageMatches.push('120');
    }
  }

  // Dipirona em ML (10ml, 20ml, 100ml): foca na dosagem em ML (500mg/ml e padrao e as vezes nao vem igual no titulo)
  if (isDipironaMl) {
    const mlOnly = [...norm.matchAll(/\b(10|20|100)\s*ML\b/g)].map((m) => m[1]);
    if (mlOnly.length > 0) {
      dosageMatches.length = 0;
      dosageMatches.push(...mlOnly);
    }
  }

  // Acebrofilina: Adulto = 50mg/5ml OU 10mg/ml (mesmo xarope!), Infantil = 25mg/5ml OU 5mg/ml
  let acebroType = null;
  if (isAcebrofilina) {
    if (/\b(INF|INFANTIL|PED|PEDIATRICO|25|5)\b/.test(norm) && !/\b(50|AD|ADT|ADULTO)\b/.test(norm)) {
      acebroType = 'INF';
    } else if (/\b(AD|ADT|ADULTO|50|10)\b/.test(norm)) {
      acebroType = 'AD';
    }
    // Remove 50/10/25/5/120 da trava rigida de dosagem (cada lab cadastra 10MG ou 50MG pro mesmo xarope adulto!)
    dosageMatches.length = 0;
  }

  // Variantes especificas (NOITE vs DIA, ADULTO vs INFANTIL, CARTELA/HOSPITALAR 25X4/20X10/25X6, DISPLAY)
  const wantNoite = /\bNOITE\b/.test(norm);
  const wantDia = /\bDIA\b/.test(norm);
  const wantAdulto = /\b(ADULTO|ADT|AD)\b/.test(norm);
  const wantInfantil = /\b(INFANTIL|INF|PEDIATRICO|PED)\b/.test(norm);
  const isResfegripe = /\bRESFEGRIP[EA]?\b/.test(norm);
  const isAgiigripDuo = /\bAG[IL]{1,2}GRIP\b/.test(norm);
  const isColegorico = norm.includes('COLEGORIC');
  const wantDisplay = isColegorico && !/\b(CARTONAGEM|AVULSO|UNITARIO)\b/.test(norm);
  const isResfegripeHosp = isResfegripe && (/\b(C\s*10|HOSP|HOSPITALAR|20\s*X\s*10|C\s*200)\b/.test(norm) || /\bC\s*\/\s*10\b/i.test(termoBusca));
  const wantHospitalar25x4 =
    isResfegripeHosp ||
    /\b(CARTELA|HOSPITALAR|HOSP)\b/.test(norm) ||
    /\b(50|25)\s*X\s*4\b/.test(norm) ||
    /\b20\s*X\s*10\b/.test(norm) ||
    /\b25\s*X\s*6\b/.test(norm) ||
    /\bC\s*(?:150|200)\b/.test(norm);
  const isNeolefrinNoite = norm.includes('NEOLEFRIN') && wantNoite;

  // Regra especifica Ciprofloxacino: sempre 500mg c/14 cprs (a menos que peca outra qtd de cprs ou colirio/oftalmico)
  const isCiproDefault =
    /\bCIPROFLOXACIN[OA]?\b/.test(norm) &&
    !/\b(OFT|COLIRIO|GTS|GOTAS|POMADA|OTOLOGIC)\b/.test(norm);
  if (isCiproDefault && dosageMatches.length === 0) {
    dosageMatches.push('500');
  }

  // Quantidade de comprimidos/unidades na caixa ou cartela (ex: "C/4", "C/10", "COM 30CP")
  // Evita confundir dosagem como "FLOMICIN 200 CAPS" (200 >= 60 sem C/ ou COM) com tamanho de caixa
  const explicitPack =
    termoBusca.match(/\bC\s*\/\s*(\d{1,3})\b/i) ||
    norm.match(/\b(?:C|COM)\s+(\d{1,3})\b/);
  const implicitPack = norm.match(/\b(\d{1,2})\s*(?:CP|CPR|CPRS|COMP|COMPRIMIDO|COMPRIMIDOS|CAP|CAPS|CAPSULA|CAPSULAS|AMP|AMPOLA|AMPOLAS)\b/);
  const implicitNum = implicitPack ? Number.parseInt(implicitPack[1], 10) : 0;
  const packCount = explicitPack
    ? explicitPack[1]
    : implicitPack && implicitNum > 0 && implicitNum <= 60
      ? implicitPack[1]
      : isDiprospan
        ? '1'
        : isDecongex && form === 'COMPRIMIDO'
          ? '12'
          : isCiproDefault
            ? '14'
            : null;

  return {
    dosages: isOlmesartanaCombo || isHistamin || isDorona || isAsseptcare || isAcebrofilina || isNeogermina || isNeopiridin || isRifotrat ? [] : [...new Set(dosageMatches)],
    olmesartanaDosageRegexes,
    isOlmesartanaCombo,
    olmesartanaPartner,
    comboPrefixes: [...new Set(comboPrefixes)],
    isCombo: isAmoxClav || (!isDiprospan && !isDecongex && !isDorona && !isOlmesartanaCombo && termoBusca.includes('+')),
    isDiprospan,
    isHistamin,
    isDorona,
    isAsseptcare,
    isAcebrofilina,
    acebroType,
    isAzitromicinaSusp,
    isValeratoBeta,
    isNeogermina,
    isNeopiridin,
    isRifotrat,
    form: isNeolefrinNoite ? 'COMPRIMIDO' : isAsseptcare || isRifotrat ? null : form,
    packCount,
    wantNoite,
    wantDia,
    wantAdulto,
    wantInfantil,
    wantHospitalar25x4,
    wantDisplay,
    isColegorico,
    isAgiigripDuo,
    isNeolefrinNoite,
  };
}

function matchesPackCount(title, titleNorm, packCount) {
  if (!packCount) return true;
  const rxRaw = new RegExp(`(?:\\bC\\s*/\\s*${packCount}\\b|\\bCOM\\s+${packCount}\\b|\\b${packCount}\\s*(?:CPRS|CPR|CP|COMP|CAP|CAPS|ENV|SACHE|FLAC|AMP)\\b|\\bX\\s*${packCount}\\b)`, 'i');
  const rxNorm = new RegExp(`(?:\\bC\\s+${packCount}\\b|\\bCOM\\s+${packCount}\\b|\\b${packCount}\\s*(?:CPRS|CPR|CP|COMP|CAP|CAPS|ENV|SACHE|FLAC|AMP)\\b|\\bX\\s*${packCount}\\b)`, 'i');
  return rxRaw.test(title || '') || rxNorm.test(titleNorm || '');
}

function matchesFormConstraint(titleNorm, form) {
  if (!form) return true;
  if (form === 'COMPRIMIDO') {
    return /\b(CPRS|CPR|COMP|CAP|CAPS|DRG|DRAGEA)\b/.test(titleNorm) &&
      !/\b(GTS|GOTA|GOTAS|XRP|XPE|XAROPE|SOL|SUSP|CREME|POMADA|SACHE)\b/.test(titleNorm);
  }
  if (form === 'GOTAS') {
    return (
      /\b(GTS|GOT|GOTA|GOTAS)\b/.test(titleNorm) ||
      (/\b(SOL\s*ORAL|SOL|SUSP)\b/.test(titleNorm) && /\b(10|15|20|30)\s*ML\b/.test(titleNorm)) ||
      (/\b(10|15|20|30)\s*ML\b/.test(titleNorm) && !/\b(XRP|XPE|XAROPE|AMP|AMPOLA|INJ|SPRAY|CREME|POMADA)\b/.test(titleNorm))
    );
  }
  if (form === 'XAROPE') {
    return /\b(XRP|XPE|XP|XAROPE|SOL|SUSP|SUS|ML|LIQ)\b/.test(titleNorm) &&
      !/\b(CPRS|CPR|COMP|CAP|CAPS|GTS|GOT|GOTA|GOTAS)\b/.test(titleNorm);
  }
  if (form === 'SACHE') {
    return /\b(SACHE|SACHES|PO)\b/.test(titleNorm);
  }
  if (form === 'CICLOPIROX_SOL') {
    return /\b(15\s*ML|SOL|SOLUCAO|GTS|GOTAS)\b/.test(titleNorm) && !/\b(CREME|CR|ESM|ESMALTE)\b/.test(titleNorm);
  }
  if (form === 'CAPILAR') {
    return /\b(CAPILAR|SOL|SOLUCAO|50\s*ML)\b/.test(titleNorm) && !/\b(CREME|CR|POMADA|POM|GEL)\b/.test(titleNorm);
  }
  if (form === 'NEOGERMINA_FR') {
    return /\b(FR|5\s*ML|SUSP)\b/.test(titleNorm) && !/\b(CAPS|FLORA)\b/.test(titleNorm);
  }
  if (form === 'SPRAY') {
    return /\bSPRAY\b/.test(titleNorm);
  }
  if (form === 'PASTILHA') {
    return /\b(PAST|PASTILHA|C\s+12)\b/.test(titleNorm) && !/\bSPRAY\b/.test(titleNorm);
  }
  if (form === 'CREME') {
    return /\b(CREME|CR)\b/.test(titleNorm) && !/\b(POMADA|POM|GEL)\b/.test(titleNorm);
  }
  if (form === 'POMADA') {
    return /\b(POMADA|POM)\b/.test(titleNorm) && !/\b(CREME|CR|GEL)\b/.test(titleNorm);
  }
  if (form === 'GEL') {
    return /\bGEL\b/.test(titleNorm) && !/\b(CREME|CR|POMADA|POM)\b/.test(titleNorm);
  }
  if (form === 'INJETAVEL') {
    return /\b(INJ|INJETAVEL|AMP|AMPOLA|SERINGA|APLIC|ML)\b/.test(titleNorm) &&
      !/\b(CPRS|CPR|COMP|CAP|CAPS|GTS|GOTA|GOTAS|XRP|XPE|XAROPE|CREME|POMADA)\b/.test(titleNorm);
  }
  if (form === 'COLIRIO') {
    return /\b(OFT|COLIRIO|SOL\s*OFT|5\s*ML|10\s*ML|15\s*ML)\b/.test(titleNorm) &&
      !/\b(CPRS|CPR|COMP|CAP|CAPS|CREME|POMADA|XRP|XPE|XAROPE)\b/.test(titleNorm);
  }
  return true;
}

async function ensureCatalogFiltersActive(page) {
  // Checagem instantanea em 1 chamada (evita gastar segundos esperando dropdowns que ja estao certos!)
  const status = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll('label, span, div'));
    const stockEl = labels.find((el) => {
      const t = (el.innerText || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
      return t === 'ESTOQUE DISPONIVEL';
    });
    let clickedStock = false;
    if (stockEl) {
      const container = stockEl.closest('label') || stockEl.parentElement;
      const cb = container?.querySelector('input[type="checkbox"]');
      if (cb && !cb.checked) {
        (stockEl.closest('label') || cb).click();
        clickedStock = true;
      }
    }
    const sortText = (document.querySelector('.search-option-sort .MuiSelect-select, .search-option-sort [role="combobox"]')?.innerText || '').trim();
    const sizeText = (
      Array.from(document.querySelectorAll('.search-option-item')).find((el) => /Exibi/i.test(el.innerText || ''))
        ?.querySelector('.MuiSelect-select, [role="combobox"]')?.innerText || ''
    ).trim();

    return {
      clickedStock,
      needSort: Boolean(sortText && !/Melhor Condi/i.test(sortText)),
      needSize: Boolean(sizeText && sizeText !== '36'),
    };
  });

  if (status.clickedStock) {
    await page.waitForTimeout(700);
  }

  if (status.needSort) {
    try {
      const sortSelect = page.locator('.search-option-sort [role="combobox"], .search-option-sort [role="button"], .search-option-sort .MuiSelect-select').first();
      await sortSelect.click();
      const bestCondOption = page.locator('li[role="option"]:has-text("Melhor Condição"), li[role="option"]:has-text("Melhor Condicao")').first();
      if (await bestCondOption.isVisible({ timeout: 1500 }).catch(() => false)) {
        await bestCondOption.click();
        await page.waitForTimeout(600);
      }
    } catch {}
  }

  if (status.needSize) {
    try {
      const sizeSelect = page.locator('.search-option-item:has-text("Exibição") [role="combobox"], .search-option-item:has-text("Exibição") .MuiSelect-select').first();
      await sizeSelect.click();
      const opt36 = page.locator('li[role="option"]:has-text("36")').first();
      if (await opt36.isVisible({ timeout: 1500 }).catch(() => false)) {
        await opt36.click();
        await page.waitForTimeout(600);
      }
    } catch {}
  }
}

async function fetchProductCards(page, searchQuery, filterState, pageNum = 1) {
  if (pageNum === 1) {
    let searchedInPlace = false;

    // Otimizacao #1 + #2: se ja esta na tela de produtos, reutiliza a tela se a mesma busca ja esta aberta na pagina 1;
    // senao pesquisa direto na barra sem disparar 2 requisicoes (Enter + clique duplicado)!
    if (page.url().includes('#/seller/product')) {
      const topSearchInput = page.locator('input[placeholder="Pesquisar"]').first();
      if (await topSearchInput.isVisible({ timeout: 800 }).catch(() => false)) {
        const screenBefore = await page
          .evaluate((targetQ) => {
            const inp = document.querySelector('input[placeholder="Pesquisar"]');
            const curVal = (inp?.value || '').trim().toUpperCase();
            const cards = document.querySelectorAll('.MuiCardContent-root');
            const firstCard = (cards[0]?.innerText || '').slice(0, 80);
            const showingEl = Array.from(document.querySelectorAll('div, span, p')).find((el) =>
              /Mostrando\s+aproximadamente|Mostrando\s+\d+|NENHUM PRODUTO/i.test(el.innerText || '')
            );
            const showingTxt = (showingEl?.innerText || '').trim().slice(0, 60);
            const activePageBtn = document.querySelector(
              '.MuiPagination-root button.Mui-selected, nav[aria-label*="pagination" i] button[aria-current="true"]'
            );
            const activePage = activePageBtn ? (activePageBtn.innerText || '').trim() : '1';
            const sameQuery = curVal === targetQ.trim().toUpperCase() && cards.length > 0 && activePage === '1';
            return { sameQuery, sig: `${firstCard}||${showingTxt}` };
          }, searchQuery)
          .catch(() => ({ sameQuery: false, sig: '' }));

        if (screenBefore.sameQuery) {
          searchedInPlace = true;
        } else {
          await topSearchInput.fill(searchQuery);
          await topSearchInput.press('Enter');
          // Poll rapido (100ms) ate a tela atualizar os cards ou exibir "nenhum produto" (sem travar 3.5s esperando URL)
          for (let w = 0; w < 24; w++) {
            await page.waitForTimeout(100);
            const stateNow = await page
              .evaluate(() => {
                const cards = document.querySelectorAll('.MuiCardContent-root');
                const firstCard = (cards[0]?.innerText || '').slice(0, 80);
                const bodyTxt = document.body.innerText || '';
                const isEmpty = /NENHUM PRODUTO ENCONTRADO|0 resultados/i.test(bodyTxt);
                const showingEl = Array.from(document.querySelectorAll('div, span, p')).find((el) =>
                  /Mostrando\s+aproximadamente|Mostrando\s+\d+|NENHUM PRODUTO/i.test(el.innerText || '')
                );
                const showingTxt = (showingEl?.innerText || '').trim().slice(0, 60);
                return { count: cards.length, isEmpty, sig: `${firstCard}||${showingTxt}` };
              })
              .catch(() => ({ count: 0, isEmpty: false, sig: '' }));
            if (stateNow.isEmpty) break;
            if (stateNow.count > 0 && stateNow.sig !== screenBefore.sig) break;
          }
          searchedInPlace = true;
        }
      }
    }

    if (!searchedInPlace) {
      const origin = getBaseOrigin();
      const productUrl = `${origin}/#/seller/product?search=${buildSearchParam(searchQuery, true, { ...filterState, page: 1 })}`;
      const respPromise = page
        .waitForResponse((r) => /\/api\/product\/search/i.test(r.url()) && r.status() === 200, { timeout: 4000 })
        .catch(() => null);
      await page.goto(productUrl, { waitUntil: 'domcontentloaded' });
      await respPromise;
      await page.waitForTimeout(220);
    }

    await ensureCatalogFiltersActive(page);
  } else {
    // Rola ate o final da pagina e clica no botao exato da proxima pagina (suporta MUI Pagination e paginacao customizada do Nexfar)
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(250);

    const firstCardBefore = await page
      .evaluate(() => (document.querySelector('.MuiCardContent-root')?.innerText || '').slice(0, 80))
      .catch(() => '');

    const respPromise = page
      .waitForResponse((r) => /\/api\/product\/search/i.test(r.url()) && r.status() === 200, { timeout: 4500 })
      .catch(() => null);

    const clicked = await page.evaluate((targetPage) => {
      const targetStr = String(targetPage);
      const prevStr = String(targetPage - 1);

      const isEnabled = (el) => {
        if (!el || el.disabled) return false;
        const cls = String(el.className || '');
        if (cls.includes('Mui-disabled') || cls.includes('disabled')) return false;
        if (el.getAttribute('aria-disabled') === 'true') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      // 1. MUI Pagination / nav[aria-label*="pagination"] com texto EXATO do numero da pagina
      const muiBtns = Array.from(
        document.querySelectorAll('.MuiPagination-root button, nav[aria-label*="pagination" i] button')
      );
      const exactMui = muiBtns.find((b) => (b.innerText || '').trim() === targetStr && isEnabled(b));
      if (exactMui) {
        exactMui.scrollIntoView({ block: 'center' });
        exactMui.click();
        return true;
      }

      // 2. Paginacao customizada (< 1 2 3 4 5 >): procura elemento clicavel com texto exato da pagina
      // dentro de um container que tambem contenha a pagina anterior (ex: "1" ao lado de "2")
      const allClickable = Array.from(document.querySelectorAll('button, a, [role="button"], li'));
      const exactNumEl = allClickable.find((el) => {
        if ((el.innerText || '').trim() !== targetStr || !isEnabled(el)) return false;
        const container = el.closest('nav, ul, [class*="paginat" i]') || el.parentElement?.parentElement || el.parentElement;
        if (!container) return false;
        const siblings = Array.from(container.querySelectorAll('button, a, [role="button"], li, span'));
        return siblings.some((s) => s !== el && (s.innerText || '').trim() === prevStr);
      });
      if (exactNumEl) {
        exactNumEl.scrollIntoView({ block: 'center' });
        exactNumEl.click();
        return true;
      }

      // 3. Botao de "proxima pagina" (seta ">")
      const nextBtn = document.querySelector(
        'button[aria-label="Go to next page"], button[aria-label*="próxima" i], button[aria-label*="proxima" i], .MuiPagination-root button[aria-label*="next" i]'
      );
      if (nextBtn && isEnabled(nextBtn)) {
        nextBtn.scrollIntoView({ block: 'center' });
        nextBtn.click();
        return true;
      }

      return false;
    }, pageNum);

    if (!clicked) {
      return { cards: [], hasNextPage: false };
    }

    await respPromise;
    // Aguarda os cards da nova pagina renderizarem (ate 1.5s)
    for (let w = 0; w < 6; w++) {
      await page.waitForTimeout(250);
      const firstCardAfter = await page
        .evaluate(() => (document.querySelector('.MuiCardContent-root')?.innerText || '').slice(0, 80))
        .catch(() => '');
      if (firstCardAfter && firstCardAfter !== firstCardBefore) break;
    }
  }

  return page.evaluate((currentPage) => {
    const els = Array.from(document.querySelectorAll('.MuiCardContent-root'));
    const nextStr = String(currentPage + 1);
    const currStr = String(currentPage);

    const isEnabled = (el) => {
      if (!el || el.disabled) return false;
      const cls = String(el.className || '');
      if (cls.includes('Mui-disabled') || cls.includes('disabled')) return false;
      if (el.getAttribute('aria-disabled') === 'true') return false;
      return true;
    };

    const nextBtn = document.querySelector(
      'button[aria-label="Go to next page"], button[aria-label*="próxima" i], button[aria-label*="proxima" i], .MuiPagination-root button[aria-label*="next" i]'
    );
    const nextPageNumBtn = Array.from(document.querySelectorAll('.MuiPagination-root button, nav[aria-label*="pagination" i] button')).find(
      (b) => (b.innerText || '').trim() === nextStr && isEnabled(b)
    );
    const customNextNumBtn = Array.from(document.querySelectorAll('button, a, [role="button"], li')).find((el) => {
      if ((el.innerText || '').trim() !== nextStr || !isEnabled(el)) return false;
      const container = el.closest('nav, ul, [class*="paginat" i]') || el.parentElement?.parentElement || el.parentElement;
      if (!container) return false;
      const siblings = Array.from(container.querySelectorAll('button, a, [role="button"], li, span'));
      return siblings.some((s) => s !== el && (s.innerText || '').trim() === currStr);
    });
    const hasNextPage = Boolean(nextPageNumBtn || customNextNumBtn || (nextBtn && isEnabled(nextBtn)));

    const cards = els
      .map((el, idx) => {
        const inp = el.querySelector('input[type="number"]');
        if (!inp || inp.disabled) return null;
        const lines = (el.innerText || '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);

        let lastFinalIdx = -1;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (/^Final:/i.test(lines[i])) {
            lastFinalIdx = i;
            break;
          }
        }
        const footerTags = lastFinalIdx >= 0 ? lines.slice(lastFinalIdx + 1) : lines.slice(-3);
        const category = footerTags[0] || '';
        const lab = footerTags[1] || '';

        const hasBluePromo = Boolean(el.querySelector('.promotion-badge.combo'));
        const hasYellowOffer = Boolean(
          el.querySelector('.promotion-badge:not(.combo), [class*="offer" i]') ||
          /Ofertas|Melhor condi/i.test(el.innerText || '')
        );

        return {
          idx,
          title: lines[1] || lines[0] || '',
          category,
          lab,
          footerTags,
          hasBluePromo,
          hasYellowOffer,
          fullText: (el.innerText || '').slice(0, 650),
        };
      })
      .filter(Boolean);

    return { cards, hasNextPage };
  }, pageNum);
}

/**
 * Clica no "X" do canto superior direito do modal mais recente no Nexfar.
 */
async function clickTopRightDialogX(page) {
  const clicked = await page.evaluate(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .MuiDialog-paper'));
    const topDialog = dialogs[dialogs.length - 1] || document;
    const dRect = topDialog.getBoundingClientRect();
    const btns = Array.from(topDialog.querySelectorAll('button, [role="button"], svg'));
    const topRight = btns
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.height > 0 && r.width < 60 && r.top - dRect.top < 90 && dRect.right - r.right < 120)
      .sort((a, b) => b.r.right - a.r.right)[0];
    if (topRight) {
      (topRight.el.closest('button, [role="button"]') || topRight.el).click();
      return true;
    }
    return false;
  });
  if (!clicked) await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
}

/**
 * Inspeciona o modal amarelo de Ofertas / Escalonamento (ex: 30-119 -> R$ 3,23; 120-9999999 -> R$ 2,69).
 * Retorna lista de faixas mais baratas que o preco normal, deduplicadas pela menor oferta de cada quantidade minima.
 */
async function inspectYellowOffers(page, cardLocator, chosen, targetQty) {
  const yellowBadge = cardLocator
    .locator('.promotion-badge:not(.combo), [class*="offer" i], button:has-text("Oferta"), button:has-text("CONDI")')
    .first();

  let opened = false;
  if (await yellowBadge.isVisible({ timeout: 600 }).catch(() => false)) {
    await yellowBadge.click().catch(() => {});
    await page.waitForTimeout(450);
    opened = await page.locator('[role="dialog"], .MuiDialog-paper').last().isVisible({ timeout: 1200 }).catch(() => false);
  }

  if (!opened) {
    const metFromCard =
      chosen.bestCondMinQty > 0 &&
      targetQty >= chosen.bestCondMinQty &&
      Number.isFinite(chosen.bestCondPrice)
        ? chosen.bestCondPrice
        : Infinity;
    const higherTiers =
      chosen.bestCondMinQty > targetQty &&
      Number.isFinite(chosen.bestCondPrice) &&
      Number.isFinite(chosen.normalPrice) &&
      chosen.bestCondPrice < chosen.normalPrice
        ? [
            {
              minQty: chosen.bestCondMinQty,
              price: chosen.bestCondPrice,
              finalPrice: null,
              discount: '',
              rowIdx: -1,
            },
          ]
        : [];
    return { higherTiers, bestMetPrice: metFromCard };
  }

  const rawRows = await page.evaluate(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .MuiDialog-paper'));
    const dlg = dialogs[dialogs.length - 1] || document;
    const trs = Array.from(dlg.querySelectorAll('tbody tr, table tr'));
    const out = [];
    for (let i = 0; i < trs.length; i++) {
      const text = (trs[i].innerText || '').trim();
      const qtyMatch = text.match(/(\d+)\s*-\s*\d+/);
      const prices = [...text.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) => m[1]);
      if (!qtyMatch || prices.length === 0) continue;
      const minQty = Number.parseInt(qtyMatch[1], 10);
      const discMatch = text.match(/([\d.,]+%)/);
      out.push({
        rowIdx: i,
        minQty,
        priceRaw: prices[0],
        finalPriceRaw: prices[prices.length - 1],
        discount: discMatch ? discMatch[1] : '',
      });
    }
    return out;
  });

  await clickTopRightDialogX(page);

  let bestMetPrice =
    chosen.bestCondMinQty > 0 &&
    targetQty >= chosen.bestCondMinQty &&
    Number.isFinite(chosen.bestCondPrice)
      ? chosen.bestCondPrice
      : Infinity;

  for (const r of rawRows) {
    const price = parseBrlNumber(r.priceRaw);
    if (!Number.isFinite(price)) continue;
    if (r.minQty <= targetQty && price < bestMetPrice) {
      bestMetPrice = price;
    }
  }

  const currentBest = Math.min(
    Number.isFinite(chosen.normalPrice) ? chosen.normalPrice : Infinity,
    bestMetPrice
  );

  const byMinQty = new Map();
  for (const r of rawRows) {
    const price = parseBrlNumber(r.priceRaw);
    const finalPrice = parseBrlNumber(r.finalPriceRaw);
    if (!Number.isFinite(price)) continue;
    if (Number.isFinite(currentBest) && price >= currentBest) continue;
    // Se a quantidade que o cliente pediu JA atinge ou passa o minimo da oferta (ex: pediu 120 e min e 120 -> R$ 2,69),
    // o Nexfar ja aplica automatico — NAO precisa perguntar!
    if (r.minQty <= targetQty) continue;

    const existing = byMinQty.get(r.minQty);
    if (!existing || price < existing.price) {
      byMinQty.set(r.minQty, {
        minQty: r.minQty,
        price,
        finalPrice: Number.isFinite(finalPrice) ? finalPrice : null,
        discount: r.discount,
        rowIdx: r.rowIdx,
      });
    }
  }

  if (
    chosen.bestCondMinQty > targetQty &&
    Number.isFinite(chosen.bestCondPrice) &&
    Number.isFinite(currentBest) &&
    chosen.bestCondPrice < currentBest &&
    !byMinQty.has(chosen.bestCondMinQty)
  ) {
    byMinQty.set(chosen.bestCondMinQty, {
      minQty: chosen.bestCondMinQty,
      price: chosen.bestCondPrice,
      finalPrice: null,
      discount: '',
      rowIdx: -1,
    });
  }

  return {
    higherTiers: Array.from(byMinQty.values()).sort((a, b) => a.minQty - b.minQty),
    bestMetPrice,
  };
}

/**
 * Inspeciona TODAS as promocoes azuis ("Promocoes" / Rebaixa / Combos) de um card.
 * - Se houver mais de 1 promocao azul (ex: Dipirona com 3 promocoes), inspeciona TODAS e pergunta no Telegram.
 * - Se `forceRowIdx != null`, executa diretamente aquela linha especifica da tabela.
 */
async function inspectOrBuyInBluePromo(
  page,
  cardLocator,
  chosen,
  qty,
  { addIfMeetsMin = true, forceQty = null, forceRowIdx = null, hasCheaperYellow = false, effectiveNormalPrice = null } = {}
) {
  const promoBadge = cardLocator.locator('.promotion-badge.combo').first();
  if (!(await promoBadge.isVisible({ timeout: 1500 }).catch(() => false))) {
    return null;
  }

  await promoBadge.click();
  const modal = page.locator('[role="dialog"]').first();
  if (!(await modal.isVisible({ timeout: 4000 }).catch(() => false))) {
    return null;
  }
  await page.waitForTimeout(900);

  const clickTopRightX = () => clickTopRightDialogX(page);

  // Le TODAS as linhas da tabela "Promocoes disponiveis"
  const promoRows = await modal.evaluate((el) => {
    const trs = Array.from(el.querySelectorAll('tbody tr, table tr'));
    const out = [];
    for (let i = 0; i < trs.length; i++) {
      const text = (trs[i].innerText || '').trim();
      const priceMatch = text.match(/R\$\s*([\d.]+,\d{2})/);
      const hasDetails = /VER DETALHES/i.test(text);
      const hasSelect = /SELECIONAR PRODUTOS/i.test(text);
      if (!hasDetails && !hasSelect) continue;
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
      const name =
        lines.find((l) => /^[A-Z]\s*-/.test(l)) ||
        lines.find((l) => l.length > 5 && !/^\d{6,}$/.test(l) && !/^(COMBO|FLEX[ÍI]VEL|R\$|\+)/i.test(l)) ||
        'Promocao';
      out.push({
        rowIdx: i,
        name,
        isComboDetail: hasDetails,
        tablePriceRaw: priceMatch ? priceMatch[1] : '',
      });
    }
    return out;
  });

  if (promoRows.length === 0) {
    await clickTopRightX();
    return null;
  }

  const processRow = async (rowInfo, shouldBuy) => {
    const tablePrice = parseBrlNumber(rowInfo.tablePriceRaw);
    const tr = modal.locator('tbody tr, table tr').nth(rowInfo.rowIdx);

    if (rowInfo.isComboDetail) {
      const detailsBtn = tr.locator('button:has-text("VER DETALHES")').first();
      if (!(await detailsBtn.isVisible({ timeout: 2000 }).catch(() => false))) return null;
      await detailsBtn.click();
      await page.waitForTimeout(1500);

      const comboSummary = await page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .MuiDialog-paper'));
        const comboRoot = dialogs[dialogs.length - 1] || document;
        const text = comboRoot.innerText || '';
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const items = [];
        for (let i = 0; i < lines.length; i++) {
          if (/^\d{4,7}$/.test(lines[i]) && lines[i + 1]) {
            const itemTitle = lines[i + 1];
            const slice = lines.slice(i, i + 12).join(' ');
            const finalPrice = slice.match(/Final:\s*(R\$\s*[\d.]+,\d{2})/i)?.[1] || '';
            const units = slice.match(/(\d+\s*UNIDADES)/i)?.[1] || '';
            items.push(`${itemTitle}${units ? ` (${units})` : ''}${finalPrice ? ` — ${finalPrice}` : ''}`);
          }
        }
        return items.join('\n  • ');
      });

      if (shouldBuy && forceQty) {
        const comboDialog = page.locator('[role="dialog"], .MuiDialog-paper').last();
        const comboQtyInp = comboDialog.locator('input[type="number"]').last();
        if (await comboQtyInp.isVisible({ timeout: 3000 }).catch(() => false)) {
          await comboQtyInp.click();
          await comboQtyInp.fill(String(forceQty));
          await comboQtyInp.press('Enter');
          await comboQtyInp.blur();
          await page.waitForTimeout(1200);
        }
        await clickTopRightX();
        return {
          addedInPromo: true,
          isComboDetail: true,
          rowIdx: rowInfo.rowIdx,
          name: rowInfo.name,
          price: tablePrice,
          minQty: forceQty,
          qtyUsed: forceQty,
        };
      }

      await clickTopRightX();
      return {
        addedInPromo: false,
        isComboDetail: true,
        rowIdx: rowInfo.rowIdx,
        name: rowInfo.name,
        price: tablePrice,
        minQty: 1,
        comboSummary,
      };
    }

    const selectBtn = tr.locator('button:has-text("SELECIONAR PRODUTOS")').first();
    if (!(await selectBtn.isVisible({ timeout: 2000 }).catch(() => false))) return null;

    await selectBtn.click();
    await page.waitForTimeout(1600);

    try {
      const stockOpt = page.locator('label:has-text("ESTOQUE DISPONÍVEL"), label:has-text("ESTOQUE DISPONIVEL")').last();
      if (await stockOpt.isVisible({ timeout: 2000 }).catch(() => false)) {
        await stockOpt.click();
        await page.waitForTimeout(500);
      }
    } catch {}

    try {
      const advLabel = page.locator('label:has-text("Pesquisa Avançada"), label:has-text("Pesquisa Avancada")').last();
      if (await advLabel.isVisible({ timeout: 2000 }).catch(() => false)) {
        const cb = advLabel.locator('input[type="checkbox"]').first();
        const checked = (await cb.count()) > 0 ? await cb.isChecked() : false;
        if (!checked) {
          await advLabel.click();
          await page.waitForTimeout(500);
        }
      }
    } catch {}

    const firstWord = normalizeText(chosen.title).split(' ')[0] || '';
    const searchInp = page.locator('input[placeholder="Pesquisar"]').last();
    if (await searchInp.isVisible({ timeout: 2500 }).catch(() => false)) {
      await searchInp.click();
      await searchInp.fill(firstWord);
      await searchInp.press('Enter');
      const searchBtn = page.locator('button:has-text("PESQUISAR")').last();
      if (await searchBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await searchBtn.click();
      }
      await page.waitForTimeout(1600);
    }

    const targetTokens = normalizeText(chosen.title).split(' ').filter((t) => t.length >= 2).slice(0, 5);
    const promoCard = await page.evaluate((tokens) => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .MuiDialog-paper'));
      const mixRoot = dialogs[dialogs.length - 1] || document;
      const inputs = Array.from(mixRoot.querySelectorAll('input[type="number"]'));

      let best = null;
      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i];
        if (inp.disabled) continue;
        const card = inp.closest('.MuiCard-root, .MuiPaper-root, .MuiCardContent-root') || inp.parentElement?.parentElement;
        if (!card) continue;
        const text = card.innerText || '';
        const upper = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
        const hits = tokens.filter((t) => upper.includes(t)).length;
        if (!best || hits > best.hits) {
          const minMatch = text.match(/Qtd\s*M[ií]nima\s*(\d+)\s*un/i);
          const baseMatch = text.match(/R\$\s*([\d.]+,\d{2})/i);
          const finalMatch = text.match(/Final:\s*R\$\s*([\d.]+,\d{2})/i);
          const priceMatch = finalMatch || baseMatch;
          best = {
            inpIdx: i,
            hits,
            minQty: minMatch ? Number.parseInt(minMatch[1], 10) : 1,
            basePriceRaw: baseMatch ? baseMatch[1] : '',
            priceRaw: priceMatch ? priceMatch[1] : '',
          };
        }
      }
      return best;
    }, targetTokens);

    if (!promoCard || promoCard.hits < 2) {
      await clickTopRightX();
      return {
        addedInPromo: false,
        isComboDetail: false,
        rowIdx: rowInfo.rowIdx,
        name: rowInfo.name,
        price: tablePrice,
        minQty: 1,
      };
    }

    const promoPrice = parseBrlNumber(promoCard.priceRaw) || tablePrice;
    const basePrice = parseBrlNumber(promoCard.basePriceRaw) || promoPrice;

    // Detecta Valor Minimo em R$ no nome da promocao (ex: "R - (MIN 100,00) CESTAO SNC")
    const minValInName = rowInfo.name.match(/MIN\s*(?:R\$\s*)?(\d+(?:\.\d{3})*,\d{2})/i);
    const minValueFromName = minValInName ? parseBrlNumber(minValInName[1]) : 0;
    const minQtyForNameVal =
      Number.isFinite(minValueFromName) && minValueFromName > 0 && Number.isFinite(basePrice) && basePrice > 0
        ? Math.ceil(minValueFromName / basePrice)
        : 1;

    let minQty = Math.max(promoCard.minQty || 1, minQtyForNameVal);
    const finalQty = forceQty || qty;

    if (shouldBuy && finalQty >= minQty) {
      const mixDialog = page.locator('[role="dialog"], .MuiDialog-paper').last();
      const qtyInp = mixDialog.locator('input[type="number"]').nth(promoCard.inpIdx);
      await qtyInp.scrollIntoViewIfNeeded();
      await qtyInp.click();
      await qtyInp.fill(String(finalQty));
      await qtyInp.press('Enter');
      await qtyInp.blur();
      await page.waitForTimeout(1200);

      // Verifica se o rodape do MIX DE PRODUTOS avisou "REGRAS PENDENTES: Adicione mais R$ X,XX para atingir o Valor Minimo"
      const pendingRule = await mixDialog.evaluate((dlg) => {
        const text = dlg.innerText || '';
        const missMatch = text.match(/Adicione mais\s*R\$\s*([\d.]+,\d{2})\s*para atingir o\s*Valor M[ií]nimo/i);
        const totMatch = text.match(/Total adicionado[\s\S]{0,30}?R\$\s*([\d.]+,\d{2})/i);
        if (!missMatch) return null;
        return {
          missingRaw: missMatch[1],
          totalAddedRaw: totMatch ? totMatch[1] : '',
        };
      });

      if (pendingRule && !forceQty) {
        // Zera a quantidade para nao deixar promocao incompleta pendente no carrinho e pergunta no Telegram!
        await qtyInp.click();
        await qtyInp.fill('0');
        await qtyInp.press('Enter');
        await qtyInp.blur();
        await page.waitForTimeout(600);

        const missingVal = parseBrlNumber(pendingRule.missingRaw);
        const totalAddedVal = parseBrlNumber(pendingRule.totalAddedRaw);
        const neededTotalVal =
          Number.isFinite(missingVal) && Number.isFinite(totalAddedVal)
            ? missingVal + totalAddedVal
            : minValueFromName || 0;
        const unitVal = Number.isFinite(basePrice) && basePrice > 0 ? basePrice : promoPrice;
        const neededQty =
          Number.isFinite(missingVal) && Number.isFinite(unitVal) && unitVal > 0
            ? finalQty + Math.ceil(missingVal / unitVal)
            : minQty;

        await clickTopRightX();
        return {
          addedInPromo: false,
          isComboDetail: false,
          rowIdx: rowInfo.rowIdx,
          name: rowInfo.name,
          price: promoPrice,
          minQty: neededQty,
          minValue: neededTotalVal > 0 ? neededTotalVal : null,
        };
      }

      const confirmPromoBtn = mixDialog.locator('button:has-text("ADICIONAR"), button:has-text("SALVAR"), button:has-text("CONFIRMAR")').last();
      if (await confirmPromoBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await confirmPromoBtn.click().catch(() => {});
        await page.waitForTimeout(1000);
      }
      await clickTopRightX();

      return {
        addedInPromo: true,
        isComboDetail: false,
        rowIdx: rowInfo.rowIdx,
        name: rowInfo.name,
        price: promoPrice,
        minQty,
        qtyUsed: finalQty,
      };
    }

    await clickTopRightX();
    return {
      addedInPromo: false,
      isComboDetail: false,
      rowIdx: rowInfo.rowIdx,
      name: rowInfo.name,
      price: promoPrice,
      minQty,
      minValue: Number.isFinite(minValueFromName) && minValueFromName > 0 ? minValueFromName : null,
    };
  };

  if (forceRowIdx !== null) {
    const targetRow = promoRows.find((r) => r.rowIdx === forceRowIdx) || promoRows[0];
    const res = await processRow(targetRow, true);
    await clickTopRightX();
    return res;
  }

  const baselinePrice = Number.isFinite(effectiveNormalPrice)
    ? effectiveNormalPrice
    : Number.isFinite(chosen.normalPrice)
      ? chosen.normalPrice
      : Infinity;

  // Filtra apenas promocoes azuis que sejam MAIS BARATAS que o preco ja atingido no card/oferta amarela!
  // Ex: Neosoro 120 un na oferta amarela (R$ 2,69) ja e mais barato que todas as promocoes azuis -> nao pergunta!
  const cheaperRows = promoRows
    .map((r) => ({ ...r, parsedPrice: parseBrlNumber(r.tablePriceRaw) }))
    .filter((r) => !Number.isFinite(baselinePrice) || !Number.isFinite(r.parsedPrice) || r.parsedPrice < baselinePrice);

  if (cheaperRows.length === 0) {
    await clickTopRightX();
    return null;
  }

  // Se nao houver oferta amarela ainda mais barata em qtd maior, tenta aplicar AUTOMATICAMENTE a promocao FLEXIVEL mais barata
  // sempre que a quantidade pedida ja atingir o minimo (sem perguntar no Telegram)!
  const chosenTitleNorm = normalizeText(chosen.title || '');
  const isDipirona1g120 =
    qty >= 120 &&
    chosenTitleNorm.includes('DIPIRONA') &&
    (/\b1\s*G\b/.test(chosenTitleNorm) || /\b1000\b/.test(chosenTitleNorm));

  const flexRows = cheaperRows
    .filter((r) => !r.isComboDetail)
    .sort((a, b) => {
      if (isDipirona1g120) {
        const aLucena = /REBAIXA\s+NEO\s+QU[IÍ]MICA.*LUCENA/i.test(a.name) ? 0 : 1;
        const bLucena = /REBAIXA\s+NEO\s+QU[IÍ]MICA.*LUCENA/i.test(b.name) ? 0 : 1;
        if (aLucena !== bLucena) return aLucena - bLucena;
      }
      const pa = Number.isFinite(a.parsedPrice) ? a.parsedPrice : Infinity;
      const pb = Number.isFinite(b.parsedPrice) ? b.parsedPrice : Infinity;
      return pa - pb;
    });

  if (addIfMeetsMin && !hasCheaperYellow && flexRows.length > 0) {
    const bestFlex = flexRows[0];
    const autoRes = await processRow(bestFlex, true);
    if (autoRes?.addedInPromo) {
      await clickTopRightX();
      return autoRes;
    }
    if (cheaperRows.length === 1) {
      await clickTopRightX();
      return autoRes;
    }
  }

  // Se sobraram promocoes que exigem qtd maior ou sao combos, pergunta no Telegram
  if (cheaperRows.length > 1) {
    const inspected = cheaperRows.slice(0, 6).map((r) => {
      const minInName = r.name.match(/MIN\s*(\d+)\s*UN/i);
      const minQty = minInName ? Number.parseInt(minInName[1], 10) : 1;
      return {
        addedInPromo: false,
        isComboDetail: r.isComboDetail,
        rowIdx: r.rowIdx,
        name: r.name,
        price: r.parsedPrice,
        minQty,
      };
    });
    await clickTopRightX();
    return { multiPromos: inspected };
  }

  const singleRow = cheaperRows[0];
  const shouldAutoBuy = addIfMeetsMin && !hasCheaperYellow;
  const singleRes = await processRow(singleRow, shouldAutoBuy);
  await clickTopRightX();
  return singleRes;
}

/**
 * Pesquisa um item no catalogo do Nexfar, mantem ESTOQUE DISPONIVEL + MELHOR CONDICAO,
 * respeita associacao/dosagem/generico, verifica promocao azul (Rebaixa) e quantidade minima.
 */
async function addItemToNexfarDraft(page, item, filterState, { skipMinQtyPrompt = false, forceQuantity = null } = {}) {
  const targetQty = forceQuantity || item.quantidade;
  if ((!forceQuantity && item.ambiguo) || !targetQty || targetQty <= 0) {
    return {
      ok: false,
      reason: item.motivo_duvida || 'Quantidade invalida ou item marcado como ambiguo',
    };
  }

  // Auto-correcao de grafia pelo catalogo oficial do Nexfar (ex: HISSONGEX -> HISCONGEX, RIFORTRAT -> RIFOTRAT)
  if (!item.ean && item.termo_busca) {
    const corrected = correctProductNameFromCatalog(item.termo_busca)
      .replace(/\bRIFORTRAT\b/gi, 'RIFOTRAT')
      .replace(/\bAG[IL]{1,2}GRIP\s*DUO\b/gi, 'AGIIGRIP DUO');
    if (corrected && corrected !== item.termo_busca) {
      item = { ...item, termo_busca: corrected };
    }
  }

  let rawEan = (item.ean || '').replace(/\D/g, '') || (/^\d{13}$/.test((item.termo_busca || '').trim()) ? item.termo_busca.trim() : '');
  const rawTermNorm = normalizeText(item.termo_busca);
  if (!rawEan && rawTermNorm.includes('NEOLEFRIN') && /\bNOITE\b/.test(rawTermNorm)) {
    rawEan = '7896714265933';
  } else if (!rawEan && /\b(CERLEG|CELERG)\b/.test(rawTermNorm)) {
    rawEan = /\b(XRP|XPE|XAROPE|LIQ|LIQUIDO|SOL|SUSP)\b/.test(rawTermNorm) ? '7896004706559' : '7896004706528';
  } else if (!rawEan && /\bT[IY]LEMAX[IY]?\b/.test(rawTermNorm) && /\b(INF|INFANTIL)\b/.test(rawTermNorm)) {
    rawEan = '7899470808321';
  } else if (
    !rawEan &&
    (rawTermNorm.includes('COLIRIO TEUTO') || (rawTermNorm === 'COLIRIO' && normalizeText(item.laboratorio) === 'TEUTO'))
  ) {
    rawEan = '7896112141655';
  }
  const isEanSearch = rawEan.length === 13;
  const termNormInit = normalizeText(item.termo_busca);
  const isAmoxClavQuery = !isEanSearch && /\bAMOX/.test(termNormInit) && /\bCLAV/.test(termNormInit);
  const isVitDQuery = !isEanSearch && /\b(VITAMINA\s+D(?:\s*3)?|VIT\s+D(?:\s*3)?|COLECALCIFEROL|D\s*3)\b/.test(termNormInit);
  const isOlmesartanaQuery = !isEanSearch && /\bOLMESA(?:RTANA)?\b/.test(termNormInit);
  const isAtorvastatinaQuery = !isEanSearch && termNormInit.includes('ATORVASTATINA');
  const isDirectBrandQuery =
    !isEanSearch &&
    (termNormInit.includes('COLEGORIC') ||
      termNormInit.includes('CICLOPIROX') ||
      termNormInit.includes('DIETILAMON') ||
      termNormInit.includes('HISTAMIN') ||
      termNormInit.includes('DORONA') ||
      termNormInit.includes('DIPROSPAN') ||
      termNormInit.includes('ASSEPTCARE') ||
      termNormInit.includes('ACEBROFILINA') ||
      termNormInit.includes('AZITROMICINA') ||
      termNormInit.includes('NEOGERMINA') ||
      termNormInit.includes('NEOPIRIDIN') ||
      termNormInit.includes('RIFOTRAT') ||
      termNormInit.includes('DECONGEX') ||
      /\b(BRONF|BROMF|BROFEN)\b/.test(termNormInit) ||
      (termNormInit.includes('DIPIRONA') && /\b(10|20|100)\s*ML\b/.test(termNormInit)) ||
      (termNormInit.includes('VALERATO') && termNormInit.includes('BETAMETASONA')) ||
      (/\bBETA(?:METASONA)?\b/.test(termNormInit) && /\b(DIPROPIONATO|FOSFATO|INJ|INJETAVEL|AMP|AMPOLA)\b/.test(termNormInit)) ||
      /\bRESFEGRIP[EA]?\b/.test(termNormInit) ||
      /\bAG[IL]{1,2}GRIP\b/.test(termNormInit));
  const catalogHints =
    isEanSearch || isAmoxClavQuery || isVitDQuery || isOlmesartanaQuery || isAtorvastatinaQuery || isDirectBrandQuery
      ? []
      : resolveFromNexfarCatalog(item.termo_busca, {
          ehPrincipioAtivo: Boolean(item.eh_principio_ativo),
          laboratorio: item.laboratorio || '',
        });
  // Se o catalogo achou 1 EAN unico de 13 digitos, usa o EAN primeiro; senao pesquisa pelo nome principal limpo (ex: "PROPRANOLOL")
  const exactCatalogEan = catalogHints.find((h) => /^\d{13}$/.test(h));
  const queries = isEanSearch
    ? [rawEan]
    : isAmoxClavQuery
      ? ['CLAVUL', 'AMOX']
      : isVitDQuery
        ? ['D3']
        : isOlmesartanaQuery
          ? ['OLMESARTANA']
          : isAtorvastatinaQuery
            ? ['ATORVASTATINA']
            : exactCatalogEan
              ? [exactCatalogEan, ...buildSearchQueries(item.termo_busca)]
              : [...new Set([...buildSearchQueries(item.termo_busca), ...catalogHints])];
  const constraints = extractStrictConstraints(item.termo_busca);

  let chosen = null;
  let similarFallback = null;

  for (const query of queries) {
    const queryIsEan = /^\d{13}$/.test(query);
    const maxPages = queryIsEan ? 1 : 4;
    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const { cards, hasNextPage } = await fetchProductCards(page, query, filterState, pageNum);
      if (cards.length === 0) break;

      let candidates = cards.map((c) => {
        const catNorm = normalizeText(c.category);
        const footerNorm = normalizeText(c.footerTags.join(' '));
        const titleNorm = normalizeText(c.title);
        const isGeneric = catNorm.includes('GENERICO') || /\bGENERICO\b/.test(footerNorm);
        const isSimilar = catNorm.includes('SIMILAR') || /\bSIMILAR\b/.test(footerNorm);
        const pricing = parseCardPricing(c.fullText);
        const stockMatch = (c.fullText || '').match(/EST\s*(\d+)\s*un/i);
        const stockQty = stockMatch ? Number.parseInt(stockMatch[1], 10) : null;
        return {
          ...c,
          titleNorm,
          isGeneric,
          isSimilar,
          stockQty,
          normalPrice: pricing.normalPrice,
          bestCondPrice: pricing.bestCondPrice,
          bestCondMinQty: pricing.bestCondMinQty,
          price: pricing.normalPrice,
        };
      });

      if (isEanSearch || queryIsEan) {
        const eanTarget = isEanSearch ? rawEan : query;
        const exactEanCard = candidates.find((c) => (c.fullText || '').includes(eanTarget)) || candidates[0];
        if (exactEanCard) {
          chosen = exactEanCard;
          break;
        }
      }

      // 1. Trava de associacao (ex: Ceto+beta+neom exige os 3; Ceto+beta exige os 2 e rejeita 3 componentes)
      if (constraints.isOlmesartanaCombo) {
        candidates = candidates.filter((c) => {
          if (!c.titleNorm.includes('OLMESARTANA')) return false;
          if (constraints.olmesartanaPartner === 'ANLO') {
            if (!/\bANLO/.test(c.titleNorm)) return false;
          } else if (constraints.olmesartanaPartner === 'HCTZ') {
            if (!/\b(HCTZ|HIDR)/.test(c.titleNorm)) return false;
          } else {
            if (!/\b(HCTZ|HIDR|ANLO)/.test(c.titleNorm)) return false;
          }
          if (constraints.olmesartanaDosageRegexes.length > 0) {
            return constraints.olmesartanaDosageRegexes.every((rx) => rx.test(c.titleNorm));
          }
          return true;
        });
      } else if (constraints.isCombo && constraints.comboPrefixes.length >= 2) {
        const wantedPlusCount = constraints.comboPrefixes.length - 1;
        candidates = candidates.filter((c) => {
          const allMatch = constraints.comboPrefixes.every((pref) => c.titleNorm.includes(pref));
          if (!allMatch) return false;
          // Remove "+" dentro de dosagens (ex: "500MG+125MG" ou "50+5MG") e acessorios ("+SERINGA", "+APLIC", "+COPO") antes de contar componentes!
          const titleWithoutDosagePlus = c.title
            .replace(/\d+(?:[.,]\d+)?\s*(?:(?:MG|MCG|G|ML|UI)(?:\/(?:ML|G))?)?\s*\+\s*\d+/gi, '')
            .replace(/\+\s*(?:SERINGA|APLIC(?:ADOR)?|AGULHA|COPO(?:\s+DOSADOR)?|COLETOR|DILUENTE)\b/gi, '');
          const plusInTitle = (titleWithoutDosagePlus.match(/\+/g) || []).length;
          if (plusInTitle > wantedPlusCount) return false;
          return true;
        });
      } else if (!constraints.isCombo && !constraints.isDiprospan && !constraints.isDorona && !constraints.isAzitromicinaSusp) {
        const nonCombo = candidates.filter((c) => !c.title.includes('+'));
        if (nonCombo.length > 0) {
          candidates = nonCombo;
        }
      }

      if (candidates.length === 0) {
        if (hasNextPage) continue;
        break;
      }

      // 1b. Trava de Hospitalar / Cartela (50x4, 25x4, 20x10, 25x6, c/200, c/150, HOSP) e Display (Elixir Colegorico)
      if (constraints.wantHospitalar25x4) {
        const hospOnly = candidates.filter(
          (c) =>
            /\b(HOSP|HOSPITALAR|50\s*X\s*4|25\s*X\s*4|20\s*X\s*10|25\s*X\s*6|200\s*CPRS|150\s*CPRS|C\s*200|C\s*150)\b/.test(c.titleNorm) ||
            /(50\s*X\s*4|25\s*X\s*4|20\s*X\s*10|25\s*X\s*6|C\/?\s*200|C\/?\s*150)/i.test(c.title)
        );
        if (hospOnly.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = hospOnly;
      }

      if (constraints.isColegorico) {
        const elixirOnly = candidates.filter((c) => c.titleNorm.includes('ELIXIR'));
        if (elixirOnly.length > 0) candidates = elixirOnly;
        if (constraints.wantDisplay) {
          const displayOnly = candidates.filter((c) => /\b(DISPLAY|1\s*X\s*12)\b/.test(c.titleNorm) || /1\s*X\s*12/i.test(c.title));
          if (displayOnly.length === 0) {
            if (hasNextPage) continue;
            break;
          }
          candidates = displayOnly;
        }
      }

      // 2. Trava de dosagem
      if (constraints.dosages.length > 0) {
        const withDosage = candidates.filter((c) =>
          constraints.dosages.every((d) => new RegExp(`\\b${d}\\b`).test(c.titleNorm))
        );
        if (withDosage.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = withDosage;
      }

      // 2a. Trava obrigatoria de quantidade na embalagem (ex: C/4 nao aceita C/16, C/14 ou C/40)
      if (constraints.packCount && !constraints.wantHospitalar25x4) {
        const withPack = candidates.filter((c) => matchesPackCount(c.title, c.titleNorm, constraints.packCount));
        if (withPack.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = withPack;
      }

      // 2b. Trava de forma farmaceutica
      if (constraints.form) {
        const withForm = candidates.filter((c) => matchesFormConstraint(c.titleNorm, constraints.form));
        if (withForm.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = withForm;
      }

      // 2c. Trava de variantes (NOITE vs DIA, ADULTO vs INFANTIL)
      if (constraints.isNeolefrinNoite) {
        const azulOnly = candidates.filter((c) => !/\bDIA\b/.test(c.titleNorm));
        if (azulOnly.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = azulOnly;
      } else if (constraints.wantNoite) {
        const noiteOnly = candidates.filter((c) => /\bNOITE\b/.test(c.titleNorm));
        if (noiteOnly.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = noiteOnly;
      } else if (constraints.wantDia) {
        const diaOnly = candidates.filter((c) => /\bDIA\b/.test(c.titleNorm));
        if (diaOnly.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = diaOnly;
      }

      if (constraints.isAcebrofilina && constraints.acebroType) {
        const byAcebro = candidates.filter((c) => {
          if (constraints.acebroType === 'AD') {
            return (
              (/\b(AD|ADT|ADULTO|10\s*MG|50\s*MG)\b/.test(c.titleNorm) || !/\b(INF|INFANTIL|PED|25\s*MG|5\s*MG)\b/.test(c.titleNorm)) &&
              !/\b(INF|INFANTIL|PED|25\s*MG|5\s*MG)\b/.test(c.titleNorm)
            );
          }
          return /\b(INF|INFANTIL|PED|25\s*MG|5\s*MG)\b/.test(c.titleNorm) && !/\b(AD|ADT|ADULTO|10\s*MG|50\s*MG)\b/.test(c.titleNorm);
        });
        if (byAcebro.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = byAcebro;
      }

      if (constraints.wantAdulto) {
        const adultoOnly = candidates.filter(
          (c) => /\b(ADULTO|ADT)\b/.test(c.titleNorm) || !/\b(INF|INFANTIL|PED|PEDIATRICO)\b/.test(c.titleNorm)
        );
        if (adultoOnly.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = adultoOnly;
      } else if (constraints.wantInfantil) {
        const infOnly = candidates.filter((c) => /\b(INF|INFANTIL|PED|PEDIATRICO)\b/.test(c.titleNorm));
        if (infOnly.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = infOnly;
      }

      // 3. Principio ativo -> SEMPRE generico (nunca cai em SIMILAR como FENBIP quando pediu principio ativo!)
      const isVitaminaD = /\b(VITAMINA\s+D(?:\s*3)?|VIT\s+D(?:\s*3)?|COLECALCIFEROL|D\s*3)\b/.test(normalizeText(item.termo_busca));
      const forceGenericDiprospan = constraints.isDiprospan && !normalizeText(item.termo_busca).includes('DIPROSPAN');
      if ((item.eh_principio_ativo || forceGenericDiprospan) && !isVitaminaD) {
        const genericsOnly = candidates.filter((c) => c.isGeneric);
        if (genericsOnly.length > 0) {
          candidates = genericsOnly;
        } else {
          const nonSimilars = candidates.filter((c) => !c.isSimilar && !c.title.includes(' - '));
          if (nonSimilars.length === 0) {
            // Guarda o similar mais barato com o mesmo principio ativo para perguntar no Telegram se nao achar generico!
            const termNormSim = normalizeText(item.termo_busca);
            const skipSim = new Set([
              'GEN', 'GENERICO', 'CLOR', 'CLORIDRATO', 'MAL', 'MALEATO', 'SULF', 'SULFATO',
              'ACIDO', 'DIPROPIONATO', 'BESILATO', 'SUCCINATO', 'CREME', 'POMADA', 'GOTAS', 'GTS', 'COMP', 'CPRS', 'DE', 'DA', 'DO',
            ]);
            const simMainWord = termNormSim
              .split(' ')
              .find((w) => w.length >= 4 && !/^\d+$/.test(w) && !skipSim.has(w));
            const matchingSimilars = candidates
              .filter((c) => {
                if (!simMainWord) return true;
                const pref = simMainWord.length <= 7 ? simMainWord : simMainWord.slice(0, 7);
                return c.titleNorm.includes(pref);
              })
              .sort((a, b) => a.price - b.price);
            if (matchingSimilars[0] && (!similarFallback || matchingSimilars[0].price < similarFallback.price)) {
              similarFallback = matchingSimilars[0];
            }
            if (hasNextPage) continue;
            break;
          }
          candidates = nonSimilars;
        }
      }

      // 4. Laboratorio (se o pedido exigiu um laboratorio especifico como NEO QUIMICA ou EMS, exige que seja dele!)
      if (item.laboratorio) {
        const byLab = candidates.filter((c) => matchesLabName(c.lab, item.laboratorio, c.fullText));
        if (byLab.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = byLab;
      }

      // 4b. Trava obrigatoria do nome principal do medicamento:
      // Evita que o Nexfar devolva um remedio totalmente diferente quando o pedido esta sem estoque
      // (ex: pediu "PROPIOSOL CREME" sem estoque -> Nexfar sugere "DIPROPIONA BETAMETASONA" e o bot REJEITA!)
      const termNormAll = normalizeText(item.termo_busca);
      const isSpecialAlias =
        isEanSearch ||
        queryIsEan ||
        isVitaminaD ||
        constraints.isColegorico ||
        constraints.isAgiigripDuo ||
        constraints.isDiprospan ||
        termNormAll.includes('DIPROSPAN') ||
        termNormAll.includes('DECONGEX') ||
        /\b(BRONF|BROMF|BROFEN)\b/.test(termNormAll) ||
        constraints.isCombo;

      if (!isSpecialAlias) {
        const skipPrefixes = new Set([
          'GEN', 'GENERICO', 'CLOR', 'CLORIDRATO', 'MAL', 'MALEATO', 'SULF', 'SULFATO',
          'ACIDO', 'DIPROPIONATO', 'BESILATO', 'SUCCINATO', 'COLIRIO', 'NEO', 'ENAN', 'DE', 'DA', 'DO',
        ]);
        const mainDrugWord = termNormAll.includes('DIETILAMON')
          ? 'DIETILAMONIO'
          : constraints.isValeratoBeta
            ? 'VALERATO'
            : termNormAll
                .split(' ')
                .find((w) => w.length >= 4 && !/^\d+$/.test(w) && !skipPrefixes.has(w));
        if (mainDrugWord) {
          const requiredPrefix = mainDrugWord.length <= 7 ? mainDrugWord : mainDrugWord.slice(0, 7);
          const byMainName = candidates.filter((c) => c.titleNorm.includes(requiredPrefix));
          if (byMainName.length === 0) {
            if (hasNextPage) continue;
            break;
          }
          candidates = byMainName;
        }
      }

      // 5. Pontuacao + mais barato
      const searchTokens = normalizeText(item.termo_busca)
        .split(' ')
        .filter((t) => t.length >= 2);

      const scored = candidates.map((c) => {
        const hits = searchTokens.filter(
          (t) => c.titleNorm.includes(t) || (t.length >= 6 && c.titleNorm.includes(t.slice(0, 5)))
        ).length;
        return { ...c, hits };
      });

      scored.sort((a, b) => {
        if (b.hits !== a.hits) return b.hits - a.hits;
        return a.price - b.price;
      });

      if (!scored[0] || (!isSpecialAlias && scored[0].hits === 0)) {
        if (hasNextPage) continue;
        break;
      }

      chosen = scored[0];
      break;
    }

    if (chosen) break;
  }

  if (!chosen) {
    if (similarFallback && !skipMinQtyPrompt) {
      const cleanSimilarTerm = (similarFallback.title || '').replace(/\s+-\s+.*$/, '').trim();
      return {
        ok: false,
        decisionNeeded: {
          type: 'similar_fallback',
          item,
          matchedTitle: similarFallback.title,
          lab: similarFallback.lab || '',
          normalPrice: similarFallback.price,
          similarItem: {
            ...item,
            termo_busca: cleanSimilarTerm || similarFallback.title,
            ean: '',
            laboratorio: similarFallback.lab || '',
            eh_principio_ativo: false,
          },
          filterState,
        },
      };
    }
    return {
      ok: false,
      reason: `Nao encontrei "${item.termo_busca}" com estoque disponivel`,
    };
  }

  // Auto-desvio inteligente: se o card no Nexfar for EMS MARCAS ou MULTILAB (e nao for generico comum),
  // NAO digita no Nexfar — redireciona automaticamente para o Mercado Farma!
  const chosenLabNorm = normalizeText(chosen.lab || '');
  if (!skipMinQtyPrompt && (chosenLabNorm.includes('EMS MARCAS') || chosenLabNorm.includes('MULTILAB'))) {
    const detectedLab = chosenLabNorm.includes('EMS MARCAS') ? 'EMSMARCAS' : 'MULTILAB';
    return {
      ok: false,
      redirectToMercadoFarma: {
        ...item,
        laboratorio: detectedLab,
        destino: 'MERCADO_FARMA',
      },
    };
  }

  const cardLocator = page.locator('.MuiCardContent-root').nth(chosen.idx);

  // 1. Verifica ofertas em amarelo / Melhor condicao:
  // Otimizacao: se o cliente JA pediu >= a quantidade da "Melhor condicao" do card E NAO ha Promocao Azul,
  // pula a abertura do modal de Ofertas (ja pegou o melhor preco automaticamente!).
  // Se houver Promocao Azul junto ou se pediu menos que a Melhor condicao, inspeciona para saber o melhor preco ja atingido.
  let yellowOptions = [];
  let bestMetYellowPrice =
    chosen.bestCondMinQty > 0 && targetQty >= chosen.bestCondMinQty && Number.isFinite(chosen.bestCondPrice)
      ? chosen.bestCondPrice
      : Infinity;
  const alreadyMetBestCond = chosen.bestCondMinQty > 0 && targetQty >= chosen.bestCondMinQty;
  const hasAnyYellowSignal = Boolean(chosen.hasYellowOffer || chosen.bestCondMinQty > 0);
  const shouldInspectYellow = !skipMinQtyPrompt && hasAnyYellowSignal && (chosen.hasBluePromo || !alreadyMetBestCond);
  if (shouldInspectYellow) {
    try {
      const yRes = await inspectYellowOffers(page, cardLocator, chosen, targetQty);
      yellowOptions = yRes.higherTiers || [];
      if (Number.isFinite(yRes.bestMetPrice) && yRes.bestMetPrice < bestMetYellowPrice) {
        bestMetYellowPrice = yRes.bestMetPrice;
      }
    } catch {}
  }

  const effectiveNormalPrice = Math.min(
    Number.isFinite(chosen.normalPrice) ? chosen.normalPrice : Infinity,
    bestMetYellowPrice
  );

  // 2. Verifica Promocoes Azuis (1 ou varias promocoes: Rebaixa, Combos, etc.)
  let promoOptions = [];
  if (!skipMinQtyPrompt && chosen.hasBluePromo) {
    try {
      const promoRes = await inspectOrBuyInBluePromo(page, cardLocator, chosen, targetQty, {
        addIfMeetsMin: true,
        hasCheaperYellow: yellowOptions.length > 0,
        effectiveNormalPrice,
      });
      if (promoRes?.addedInPromo) {
        return {
          ok: true,
          matchedTitle: `${chosen.title} (PROMO)`,
          lab: chosen.lab || '',
          category: chosen.category || '',
          price: Number.isFinite(promoRes.price) ? promoRes.price : null,
        };
      }
      if (promoRes?.multiPromos && promoRes.multiPromos.length > 0) {
        promoOptions = promoRes.multiPromos;
      } else if (promoRes && !promoRes.addedInPromo) {
        promoOptions = [promoRes];
      }
    } catch {
      // Se falhar ao abrir promocao, segue com fluxo normal
    }
  }

  // Se existe multiplas promocoes azuis, promocao com qtd minima, ou oferta amarela -> pergunta no Telegram!
  if (!skipMinQtyPrompt && (promoOptions.length > 0 || yellowOptions.length > 0)) {
    return {
      ok: false,
      decisionNeeded: {
        item,
        filterState,
        matchedTitle: chosen.title,
        lab: chosen.lab || '',
        normalPrice: Number.isFinite(effectiveNormalPrice) ? effectiveNormalPrice : null,
        promoOptions,
        promoOption: promoOptions[0] || null,
        yellowOptions,
        bestCondOption: yellowOptions[0] || null,
      },
    };
  }

  // Lanca normalmente no card
  const qtyInput = cardLocator.locator('input[type="number"]').first();
  await qtyInput.scrollIntoViewIfNeeded();
  await qtyInput.click();
  await qtyInput.fill(String(targetQty));
  await qtyInput.press('Enter');
  await qtyInput.blur();
  await page.waitForTimeout(220);

  const appliedPrice = Number.isFinite(effectiveNormalPrice) ? effectiveNormalPrice : chosen.normalPrice;

  const lowStockWarning =
    chosen.stockQty != null && chosen.stockQty > 0 && chosen.stockQty <= 5
      ? `⚠️ Esse item (${chosen.title}${chosen.lab ? ` [${chosen.lab}]` : ''}) provavelmente ta com o estoque furado (EST ${chosen.stockQty} un)`
      : '';

  return {
    ok: true,
    matchedTitle: chosen.title,
    lab: chosen.lab || '',
    category: chosen.category || '',
    price: Number.isFinite(appliedPrice) ? appliedPrice : null,
    lowStockWarning,
  };
}

/**
 * Executa a decisao escolhida pelo representante no Telegram para um item com quantidade minima.
 */
export async function executePriceDecision(decision, choice, optionIdx = 0) {
  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
  await ensureNexfarLoggedIn(page);

  if (choice === 'similar') {
    const res = await addItemToNexfarDraft(page, decision.similarItem, decision.filterState, {
      skipMinQtyPrompt: true,
      forceQuantity: decision.item.quantidade,
    });
    if (!res.ok) return { message: `⚠️ Falha ao lancar o similar: ${res.reason}` };
    const labLabel = res.lab ? ` [${res.lab}]` : '';
    const priceLabel = res.price != null ? ` (R$ ${res.price.toFixed(2).replace('.', ',')})` : '';
    return { message: `✅ Similar adicionado: ${res.matchedTitle}${labLabel} — Qtd: ${decision.item.quantidade}${priceLabel}` };
  }

  if (choice === 'normal') {
    const res = await addItemToNexfarDraft(page, decision.item, decision.filterState, {
      skipMinQtyPrompt: true,
      forceQuantity: decision.item.quantidade,
    });
    if (!res.ok) return { message: `⚠️ Falha ao lancar no preco normal: ${res.reason}` };
    const labLabel = res.lab ? ` [${res.lab}]` : '';
    const priceLabel = res.price != null ? ` (R$ ${res.price.toFixed(2).replace('.', ',')})` : '';
    return { message: `✅ Lancado no preco normal: ${res.matchedTitle}${labLabel} — Qtd: ${decision.item.quantidade}${priceLabel}` };
  }

  if (choice === 'yellow' || (choice === 'bestcond' && decision.bestCondOption)) {
    const yOpt =
      (decision.yellowOptions && decision.yellowOptions[optionIdx]) ||
      decision.bestCondOption;
    if (!yOpt) return { message: '⚠️ Opcao amarela nao encontrada.' };
    const qty = Math.max(yOpt.minQty, decision.item.quantidade);
    const res = await addItemToNexfarDraft(page, decision.item, decision.filterState, {
      skipMinQtyPrompt: true,
      forceQuantity: qty,
    });
    if (!res.ok) return { message: `⚠️ Falha ao lancar na oferta amarela: ${res.reason}` };
    const labLabel = res.lab ? ` [${res.lab}]` : '';
    const priceLabel = Number.isFinite(yOpt.price) ? ` (R$ ${yOpt.price.toFixed(2).replace('.', ',')})` : '';
    return { message: `✅ Lancado na Oferta Amarela: ${res.matchedTitle}${labLabel} — Qtd: ${qty}${priceLabel}` };
  }

  if (choice === 'promo') {
    const pOpt =
      (decision.promoOptions && decision.promoOptions[optionIdx]) ||
      decision.promoOption;
    if (!pOpt) return { message: '⚠️ Promocao nao encontrada.' };
    const qty = pOpt.isComboDetail ? Math.max(1, pOpt.minQty || 1) : Math.max(pOpt.minQty || 1, decision.item.quantidade);
    const queries = buildSearchQueries(decision.item.termo_busca);
    const { cards } = await fetchProductCards(page, queries[0], decision.filterState, 1);
    const targetNorm = normalizeText(decision.matchedTitle);
    const match = cards.find((c) => normalizeText(c.title) === targetNorm) || cards[0];
    if (!match) return { message: '⚠️ Nao encontrei o produto para abrir a promocao.' };

    const cardLoc = page.locator('.MuiCardContent-root').nth(match.idx);
    const promoRes = await inspectOrBuyInBluePromo(page, cardLoc, { ...match, normalPrice: decision.normalPrice }, qty, {
      addIfMeetsMin: true,
      forceQty: qty,
      forceRowIdx: pOpt.rowIdx ?? 0,
    });
    if (!promoRes?.addedInPromo) {
      return { message: '⚠️ Nao consegui lancar dentro da promocao. Tente lancar manualmente no Chrome.' };
    }
    const labLabel = decision.lab ? ` [${decision.lab}]` : '';
    const priceLabel = Number.isFinite(promoRes.price) ? ` (R$ ${promoRes.price.toFixed(2).replace('.', ',')})` : '';
    return { message: `✅ Lancado na Promocao (${promoRes.name}): ${decision.matchedTitle}${labLabel} — Qtd: ${qty}${priceLabel}` };
  }

  return { message: '⏭️ Item pulado.' };
}

/**
 * Regras de preferencia GEOLAB quando o pedido NAO especificou outro laboratorio:
 * - Albendazol (susp, c/1, c/3, c/5) -> GEOLAB generico (fallback: Albel GEOLAB)
 * - Itraconazol (c/15, c/4) -> GEOLAB generico (fallback: Traxonol GEOLAB)
 * - Lansoprazol / Lanzoprazol -> SEMPRE Lanzopept C/28 (GEOLAB)
 * - Fluconazol (c/1, c/2) -> GEOLAB
 * - Paracetamol 200mg gts 15ml -> GEOLAB
 * - Ibuprofeno 100mg gts / 50mg gts -> GEOLAB
 * - Diclofenaco potassico -> GEOLAB generico (fallback: Poltax GEOLAB)
 * - Diclofenaco sodico -> GEOLAB generico (fallback: Sodix GEOLAB)
 */
function getGeolabPreferenceRule(item, order) {
  if (item.laboratorio || order?.somente_laboratorio) return null;
  if ((item.ean || '').replace(/\D/g, '').length === 13) return null;

  const norm = normalizeText(item.termo_busca);
  const raw = item.termo_busca || '';
  const packMatch = raw.match(/\bC\s*\/\s*(\d{1,2})\b/i) || norm.match(/\b(?:C|COM)\s+(\d{1,2})\b/);
  const pack = packMatch ? packMatch[1] : '';
  const isSusp = /\b(SUSP|SUSPENSAO|LIQ|XRP|XPE|10\s*ML)\b/.test(norm);
  const isGts = /\b(GTS|GOTA|GOTAS)\b/.test(norm);

  // 1. Lansoprazol / Lanzoprazol -> SEMPRE Lanzopept C/28 (GEOLAB)
  if (/\bLAN[SZ]OPRAZOL\b/.test(norm)) {
    return {
      primaryItem: {
        ...item,
        termo_busca: 'LANZOPEPT 30MG C/28 CAPS',
        ean: '7899095200647',
        laboratorio: 'GEOLAB',
        eh_principio_ativo: false,
      },
      fallbackItem: null,
    };
  }

  // 2. Albendazol (susp, c/1, c/3, c/5) -> GEOLAB (fallback: Albel)
  if (/\bALBENDAZOL\b/.test(norm)) {
    if (isSusp) {
      return {
        primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
        fallbackItem: {
          ...item,
          termo_busca: 'ALBEL SUSP C/10ML',
          ean: '7899095201972',
          laboratorio: 'GEOLAB',
          eh_principio_ativo: false,
        },
      };
    }
    const albelMap = {
      '1': { termo: 'ALBEL 400MG C/1 CPRS', ean: '7899095201330' },
      '3': { termo: 'ALBEL 400MG C/3 CPRS', ean: '7899095201354' },
      '5': { termo: 'ALBEL 400MG C/5 CPRS', ean: '7899095202498' },
    };
    if (albelMap[pack]) {
      return {
        primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
        fallbackItem: {
          ...item,
          termo_busca: albelMap[pack].termo,
          ean: albelMap[pack].ean,
          laboratorio: 'GEOLAB',
          eh_principio_ativo: false,
        },
      };
    }
  }

  // 3. Itraconazol (c/15, c/4) -> GEOLAB (fallback: Traxonol)
  if (/\bITRACONAZOL\b/.test(norm)) {
    const traxMap = {
      '15': { termo: 'TRAXONOL 100MG C/15 CAPS', ean: '7899095201378' },
      '4': { termo: 'TRAXONOL 100MG C/4 CAPS', ean: '7899095200296' },
    };
    if (traxMap[pack]) {
      return {
        primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
        fallbackItem: {
          ...item,
          termo_busca: traxMap[pack].termo,
          ean: traxMap[pack].ean,
          laboratorio: 'GEOLAB',
          eh_principio_ativo: false,
        },
      };
    }
  }

  // 4. Fluconazol (c/1, c/2) -> GEOLAB
  if (/\bFLUCONAZOL\b/.test(norm) && (pack === '1' || pack === '2')) {
    return {
      primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
      fallbackItem: null,
    };
  }

  // 5. Paracetamol 200mg gts 15ml -> GEOLAB
  if (/\bPARACETAMOL\b/.test(norm) && isGts && (/\b200\b/.test(norm) || /\b15\b/.test(norm))) {
    return {
      primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
      fallbackItem: null,
    };
  }

  // 6. Ibuprofeno 50mg (gts ou 50mg) -> GEOLAB (EAN 7899095260443, IBUPROFENO 50MG/ML C/30ML) com fallback generico
  if (/\bIBUPROFENO\b/.test(norm) && /\b50\b/.test(norm)) {
    return {
      primaryItem: {
        ...item,
        ean: '7899095260443',
        termo_busca: 'IBUPROFENO 50MG/ML C/30ML',
        laboratorio: 'GEOLAB',
        eh_principio_ativo: true,
      },
      fallbackItem: { ...item, ean: '', laboratorio: '', eh_principio_ativo: true },
    };
  }

  // 6b. Ibuprofeno 100mg gts -> GEOLAB com fallback generico
  if (/\bIBUPROFENO\b/.test(norm) && isGts && /\b100\b/.test(norm)) {
    return {
      primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
      fallbackItem: { ...item, laboratorio: '', eh_principio_ativo: true },
    };
  }

  // 6c. Vitamina D / D3 -> trava NEO QUIMICA na lateral, busca "D3", destrava depois; se nao tiver NEO, busca "D3" em todas as paginas
  if (/\b(VITAMINA\s+D(?:\s*3)?|VIT\s+D(?:\s*3)?|COLECALCIFEROL|D\s*3)\b/.test(norm)) {
    return {
      tempSidebarLab: 'NEO QUIMICA',
      primaryItem: { ...item, laboratorio: 'NEO QUIMICA', eh_principio_ativo: false },
      fallbackItem: { ...item, laboratorio: '', eh_principio_ativo: false },
    };
  }

  // 7. Diclofenaco potassico -> GEOLAB generico (fallback: Poltax)
  if (/\bDICLOFENACO\b/.test(norm) && /\bPOTASS/.test(norm)) {
    return {
      primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
      fallbackItem: {
        ...item,
        termo_busca: 'POLTAX 50MG C/20 CPRS',
        laboratorio: 'GEOLAB',
        eh_principio_ativo: false,
      },
    };
  }

  // 8. Diclofenaco sodico -> GEOLAB generico (fallback: Sodix)
  if (/\bDICLOFENACO\b/.test(norm) && /\bSODIC/.test(norm)) {
    return {
      primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
      fallbackItem: {
        ...item,
        termo_busca: 'SODIX 50MG C/20 CPRS',
        ean: '7899095201187',
        laboratorio: 'GEOLAB',
        eh_principio_ativo: false,
      },
    };
  }

  return null;
}

/**
 * Executa o lancamento completo em modo RASCUNHO no Nexfar (nunca finaliza o pedido).
 */
export async function submitDraftToNexfar(order, nexfarItems) {
  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');

  const { clientNotice, continuedActiveCart } = await selectClientAndStartOrder(page, order);

  const added = [];
  const pending = [];
  const decisions = [];
  const redirectedToMercadoFarma = [];
  const lowStockWarnings = [];

  let itemsToType = nexfarItems;
  let reusedCount = 0;

  if (continuedActiveCart) {
    const existingCartItems = await readActiveCartItems(page);
    if (existingCartItems.length > 0) {
      const remaining = [];
      for (const item of nexfarItems) {
        const existing = findMatchingCartItem(item, existingCartItems);
        if (existing && existing.qty === item.quantidade) {
          added.push({
            item,
            matchedTitle: `${existing.title} (♻️ já no carrinho)`,
            lab: item.laboratorio || '',
            price: Number.isFinite(existing.price) ? existing.price : null,
          });
          reusedCount += 1;
        } else {
          remaining.push(item);
        }
      }
      itemsToType = remaining;
    }
  }

  const filterState = itemsToType.length > 0 ? await applyCatalogFilters(page, order.somente_laboratorio || '') : {};

  for (const item of itemsToType) {
    try {
      const geoPref = getGeolabPreferenceRule(item, order);
      let res;
      if (geoPref?.tempSidebarLab && !order.somente_laboratorio) {
        await setSidebarManufacturerFilter(page, geoPref.tempSidebarLab, true);
        try {
          res = await addItemToNexfarDraft(page, geoPref.primaryItem, filterState);
        } finally {
          await setSidebarManufacturerFilter(page, geoPref.tempSidebarLab, false);
        }
      } else {
        res = await addItemToNexfarDraft(page, geoPref ? geoPref.primaryItem : item, filterState);
      }
      if (geoPref && !res.ok && !res.decisionNeeded && !res.redirectToMercadoFarma && geoPref.fallbackItem) {
        res = await addItemToNexfarDraft(page, geoPref.fallbackItem, filterState);
      }
      if (res.ok) {
        added.push({ item, matchedTitle: res.matchedTitle, lab: res.lab, price: res.price });
        if (res.lowStockWarning) lowStockWarnings.push(res.lowStockWarning);
      } else if (res.redirectToMercadoFarma) {
        redirectedToMercadoFarma.push(res.redirectToMercadoFarma);
      } else if (res.decisionNeeded) {
        decisions.push(res.decisionNeeded);
      } else {
        pending.push({ item, reason: res.reason });
      }
    } catch (err) {
      pending.push({ item, reason: err.message });
    }
  }

  const lines = [];
  lines.push(`🏥 Cliente: ${order.razao_social || order.cnpj}`);
  if (clientNotice) {
    lines.push(`📌 Aviso Nexfar: ${clientNotice}`);
  }
  if (continuedActiveCart) {
    lines.push(
      reusedCount > 0
        ? `♻️ Carrinho ativo continuado: ${reusedCount} item(ns) já estavam iguais no carrinho e foram reaproveitados!`
        : '♻️ Carrinho ativo continuado (nenhum item idêntico encontrado, itens novos adicionados).'
    );
  }
  lines.push(`✅ Digitados no carrinho (rascunho): ${added.length}/${nexfarItems.length}`);
  if (redirectedToMercadoFarma.length > 0) {
    lines.push(`🌐 Redirecionados automaticamente para o Mercado Farma (EMS Marcas / Multilab): ${redirectedToMercadoFarma.length} item(ns)`);
  }
  if (decisions.length > 0) {
    lines.push(`💰 Aguardando sua decisao de quantidade minima: ${decisions.length} item(ns) (veja abaixo)`);
  }

  if (added.length > 0) {
    lines.push('');
    added.forEach((a, i) => {
      const labLabel = a.lab ? ` [${a.lab}]` : '';
      const priceLabel = a.price != null ? ` (R$ ${a.price.toFixed(2).replace('.', ',')})` : '';
      lines.push(`${i + 1}. ${a.matchedTitle}${labLabel} — Qtd: ${a.item.quantidade}${priceLabel}`);
    });
  }

  if (lowStockWarnings.length > 0) {
    lines.push('');
    lowStockWarnings.forEach((w) => lines.push(w));
  }

  if (pending.length > 0) {
    lines.push('');
    lines.push(`⚠️ Pendentes para conferencia manual (${pending.length}):`);
    pending.forEach((p, i) => {
      lines.push(`${i + 1}. ${p.item.termo_busca} (Qtd: ${p.item.quantidade}) — ${p.reason}`);
    });
  }

  lines.push('');
  lines.push('🛑 Pedido deixado em RASCUNHO no Chrome aberto para voce conferir e finalizar!');

  return {
    status: 'draft_ready',
    addedCount: added.length,
    pendingCount: pending.length,
    decisions,
    redirectedToMercadoFarma,
    message: lines.join('\n'),
  };
}

/**
 * Altera um item especifico no carrinho ja aberto do Nexfar:
 * 1. Clica no valor do pedido la em cima (header do carrinho)
 * 2. Clica na aba PRODUTOS (ao lado de RESUMO)
 * 3. Retira o item antigo (se solicitado)
 * 4. Clica em VOLTAR
 * 5. Pesquisa e adiciona SOMENTE o novo item pedido (se solicitado)
 */
export async function modifyCurrentNexfarCart(change) {
  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
  await ensureNexfarLoggedIn(page);

  const logs = [];

  if (change.remover_termo) {
    // 1. Clica no valor do pedido la em cima (carrinho) se ainda nao estiver na tela de carrinho
    if (!page.url().includes('#/seller/cart')) {
      const cartBtn = page.locator('.cart-list-slider button').first();
      await cartBtn.waitFor({ state: 'visible', timeout: 8000 });
      await cartBtn.click();
      await page.waitForURL(/#\/seller\/cart/, { timeout: 10000 });
      await page.waitForTimeout(1200);
    }

    // 2. Clica na aba PRODUTOS ao lado de RESUMO
    const prodTab = page.locator('[role="tab"]:has-text("PRODUTOS"), button:has-text("PRODUTOS")').first();
    await prodTab.waitFor({ state: 'visible', timeout: 8000 });
    await prodTab.click();
    await page.waitForTimeout(1500);

    // 3. Pesquisa dentro da aba PRODUTOS pelo primeiro nome do item a remover
    const firstWordRemove = normalizeText(change.remover_termo).split(' ')[0] || change.remover_termo;
    const cartSearchInput = page.locator('input[placeholder="Pesquisar"]').first();
    if (await cartSearchInput.isVisible({ timeout: 3000 })) {
      await cartSearchInput.click();
      await cartSearchInput.fill(firstWordRemove);
      await cartSearchInput.press('Enter');
      const searchBtn = page.locator('button:has-text("PESQUISAR")').first();
      if (await searchBtn.isVisible({ timeout: 1500 })) {
        await searchBtn.click();
      }
      await page.waitForTimeout(1800);
    }

    // Localiza o card correspondente no carrinho
    const removeTokens = normalizeText(
      `${change.remover_termo} ${change.remover_laboratorio || ''}`
    )
      .split(' ')
      .filter((t) => t.length >= 2);

    const cartCards = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('.MuiCardContent-root'));
      return els
        .map((el, idx) => {
          // Ignora cards de estado vazio ("Quem sabe se voce mudar os filtros?")
          if (!el.querySelector('input[type="number"]')) return null;
          const lines = (el.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
          return {
            idx,
            title: lines[1] || lines[0] || '',
            fullText: (el.innerText || '').slice(0, 500),
          };
        })
        .filter(Boolean);
    });

    if (cartCards.length === 0) {
      logs.push(`⚠️ Nao encontrei "${change.remover_termo}" no carrinho para remover.`);
    } else {
      const scored = cartCards
        .map((c) => {
          const norm = normalizeText(c.fullText);
          const hits = removeTokens.filter((t) => norm.includes(t)).length;
          return { ...c, hits };
        })
        .sort((a, b) => b.hits - a.hits);

      const targetCard = scored[0];
      const cardLoc = page.locator('.MuiCardContent-root').nth(targetCard.idx);

      // Tenta clicar na lixeira vermelha (ultimo botao habilitado de icone vermelho no card)
      const removedByTrash = await cardLoc.evaluate((el) => {
        const btns = Array.from(el.querySelectorAll('button:not([disabled])'));
        const redBtn = btns.reverse().find((b) => {
          const color = window.getComputedStyle(b).color || '';
          const m = color.match(/rgb\((\d+),\s*(\d+),\s*(\d+)/);
          if (!m) return false;
          const [r, g, bVal] = [Number(m[1]), Number(m[2]), Number(m[3])];
          return r > 170 && g < 110 && bVal < 130;
        });
        if (redBtn) {
          redBtn.click();
          return true;
        }
        return false;
      });

      if (!removedByTrash) {
        // Fallback: zera o input de quantidade para 0
        const qtyInp = cardLoc.locator('input[type="number"]').first();
        if (await qtyInp.isVisible({ timeout: 2000 })) {
          await qtyInp.click();
          await qtyInp.fill('0');
          await qtyInp.press('Enter');
          await qtyInp.blur();
        }
      }

      await page.waitForTimeout(1200);
      // Se aparecer modal de confirmacao de remocao, confirma
      const confirmBtn = page.locator('[role="dialog"] button:has-text("SIM"), [role="dialog"] button:has-text("CONFIRMAR"), [role="dialog"] button:has-text("REMOVER")').first();
      if (await confirmBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await confirmBtn.click();
        await page.waitForTimeout(1000);
      }

      logs.push(`🗑️ Removido do carrinho: ${targetCard.title}`);
    }

    // 4. Clica em VOLTAR para retornar ao catalogo de produtos
    const backBtn = page.locator('button:has-text("VOLTAR"), a:has-text("VOLTAR")').first();
    if (await backBtn.isVisible({ timeout: 5000 })) {
      await backBtn.click();
      await page.waitForURL(/#\/seller\/product/, { timeout: 10000 });
      await page.waitForTimeout(1500);
    }
  }

  // 5. Pesquisa e adiciona SOMENTE o item novo pedido
  if (change.adicionar_item && change.adicionar_item.termo_busca) {
    const filterState = await applyCatalogFilters(page);
    const itemToAdd = {
      ...change.adicionar_item,
      ambiguo: false,
      motivo_duvida: '',
    };
    const res = await addItemToNexfarDraft(page, itemToAdd, filterState, { skipMinQtyPrompt: true });
    if (res.ok) {
      const labLabel = res.lab ? ` [${res.lab}]` : '';
      const priceLabel = res.price != null ? ` (R$ ${res.price.toFixed(2).replace('.', ',')})` : '';
      logs.push(`✅ Adicionado: ${res.matchedTitle}${labLabel} — Qtd: ${itemToAdd.quantidade}${priceLabel}`);
    } else if (res.redirectToMercadoFarma) {
      logs.push(`🌐 "${itemToAdd.termo_busca}" e da linha ${res.redirectToMercadoFarma.laboratorio} — deve ser lancado no Mercado Farma.`);
    } else {
      logs.push(`⚠️ Nao consegui adicionar "${itemToAdd.termo_busca}": ${res.reason || 'item nao disponivel'}`);
    }
  }

  if (logs.length === 0) {
    return { message: '⚠️ Nenhuma alteracao identificada no comando.' };
  }

  return { message: logs.join('\n') };
}

/**
 * Clica no carrinho la em cima, clica em IR PARA PAGAMENTO e le todos os prazos disponiveis
 * em "Condicoes de pagamento*" (sem enviar o pedido ainda).
 */
export async function goToNexfarPaymentAndListTerms() {
  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
  await ensureNexfarLoggedIn(page);

  // 1. Se nao estiver no pagamento nem no carrinho, clica no carrinho la em cima
  if (!page.url().includes('#/seller/payment')) {
    if (!page.url().includes('#/seller/cart')) {
      const cartBtn = page.locator('.cart-list-slider button').first();
      await cartBtn.waitFor({ state: 'visible', timeout: 8000 });
      await cartBtn.click();
      await page.waitForURL(/#\/seller\/cart/, { timeout: 10000 });
      await page.waitForTimeout(1200);
    }

    // 2. Clica em IR PARA PAGAMENTO
    const goPayBtn = page.locator('button:has-text("IR PARA PAGAMENTO")').first();
    await goPayBtn.waitFor({ state: 'visible', timeout: 8000 });
    await goPayBtn.click();
    await page.waitForURL(/#\/seller\/payment/, { timeout: 10000 });
    await page.waitForTimeout(1500);
  }

  // 3. Le valor total e forma de pagamento
  const summary = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const totalMatch = bodyText.match(/VALOR TOTAL\s*(R\$\s*[\d.]+,\d{2})/i);
    const totalValue = totalMatch ? totalMatch[1] : '';

    const formSelect = Array.from(document.querySelectorAll('.MuiFormControl-root')).find((el) =>
      /Forma de pagamento/i.test(el.innerText || '')
    );
    const paymentMethod = formSelect
      ? (formSelect.querySelector('.MuiSelect-select, [role="combobox"]')?.innerText || '').trim()
      : '';

    return { totalValue, paymentMethod };
  });

  // 4. Abre o dropdown "Condicoes de pagamento*" e le todos os prazos
  const termsSelect = page
    .locator(
      '.MuiFormControl-root:has-text("Condições de pagamento") .MuiSelect-select, ' +
      '.MuiFormControl-root:has-text("Condições de pagamento") [role="combobox"], ' +
      '.MuiFormControl-root:has-text("Condicoes de pagamento") .MuiSelect-select'
    )
    .first();

  await termsSelect.waitFor({ state: 'visible', timeout: 8000 });
  await termsSelect.click();
  await page.waitForSelector('li[role="option"]', { timeout: 5000 });
  await page.waitForTimeout(400);

  const terms = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('li[role="option"]'))
      .map((li) => (li.innerText || '').trim().replace(/\s+/g, ' '))
      .filter(Boolean);
  });

  // Fecha o dropdown sem enviar ainda
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  return {
    totalValue: summary.totalValue,
    paymentMethod: summary.paymentMethod,
    terms,
  };
}

/**
 * Seleciona o prazo escolhido pelo representante, clica em ENVIAR PEDIDO e depois em CONFIRMAR.
 */
export async function selectTermAndSubmitNexfarOrder(termText) {
  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');

  if (!page.url().includes('#/seller/payment')) {
    throw new Error('A tela de pagamento nao esta mais aberta no Chrome. Clique em "Ir para Pagamento" novamente.');
  }

  // 1. Abre "Condicoes de pagamento*" e escolhe o prazo
  const termsSelect = page
    .locator(
      '.MuiFormControl-root:has-text("Condições de pagamento") .MuiSelect-select, ' +
      '.MuiFormControl-root:has-text("Condições de pagamento") [role="combobox"], ' +
      '.MuiFormControl-root:has-text("Condicoes de pagamento") .MuiSelect-select'
    )
    .first();

  await termsSelect.waitFor({ state: 'visible', timeout: 8000 });
  await termsSelect.click();
  await page.waitForSelector('li[role="option"]', { timeout: 5000 });

  const option = page.locator('li[role="option"]').filter({ hasText: termText }).first();
  await option.waitFor({ state: 'visible', timeout: 5000 });
  await option.click();
  await page.waitForTimeout(800);

  // 2. Clica em ENVIAR PEDIDO
  const sendBtn = page.locator('button:has-text("ENVIAR PEDIDO")').first();
  await sendBtn.waitFor({ state: 'visible', timeout: 8000 });
  await sendBtn.click();

  // 3. Aguarda modal "Enviar pedido" e clica em CONFIRMAR
  const confirmBtn = page.locator('[role="dialog"] button:has-text("CONFIRMAR")').first();
  await confirmBtn.waitFor({ state: 'visible', timeout: 8000 });
  await confirmBtn.click();

  await page.waitForTimeout(2500);

  return {
    message: `✅ Pedido ENVIADO e CONFIRMADO no Nexfar!\n📅 Prazo selecionado: ${termText}`,
  };
}

/**
 * Consulta o CNPJ completo (14 digitos) do cliente diretamente no Nexfar
 * para ser colado na busca de loja do Mercado Farma.
 */
export async function lookupClientCnpjInNexfar(order) {
  const resolved = resolveClientFromStoreTable(order);
  const rawCnpj = (resolved.cnpj || '').trim();
  const digits = rawCnpj.replace(/\D/g, '');
  if (digits.length === 14) {
    return { cnpj: rawCnpj, digits };
  }

  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
  await ensureNexfarLoggedIn(page);

  let razaoClean = stripAccents(resolved.razao_social || '');
  if (normalizeText(razaoClean) === 'JIE') razaoClean = 'J I E';

  const queries = buildClientSearchQueries(razaoClean, rawCnpj, digits);
  const origin = getBaseOrigin();

  for (const query of queries) {
    const clientUrl = `${origin}/#/seller/client-selector?search=${buildSearchParam(query, false)}`;
    await page.goto(clientUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('button:has-text("INICIAR PEDIDO")').first().waitFor({ state: 'visible', timeout: 7000 }).catch(() => {});
    await page.waitForTimeout(800);

    const cards = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button')).filter((b) =>
        (b.innerText || '').toUpperCase().includes('INICIAR PEDIDO')
      );
      return btns.map((btn) => {
        const box = btn.closest('.MuiCard-root, .MuiPaper-root') || btn.parentElement;
        return (box?.innerText || '').slice(0, 700);
      });
    });

    if (cards.length === 0) continue;

    let matchCard = null;
    if (rawCnpj) {
      matchCard = cards.find((text) => {
        const upper = text.toUpperCase();
        const onlyDigits = text.replace(/\D/g, '');
        return (
          upper.includes(rawCnpj.toUpperCase()) ||
          upper.includes(`/${rawCnpj.toUpperCase()}`) ||
          (digits.length >= 4 && onlyDigits.includes(digits))
        );
      });
    }
    if (!matchCard && cards.length === 1) {
      matchCard = cards[0];
    }

    if (matchCard) {
      const cnpjMatch = matchCard.match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
      if (cnpjMatch) {
        return { cnpj: cnpjMatch[0], digits: cnpjMatch[0].replace(/\D/g, '') };
      }
    }
  }

  return null;
}

/**
 * Importacao rapida em lote via arquivo .CSV no Nexfar (usada quando o pedido e de um laboratorio especifico,
 * como "SO NEO", "SO EMS", "SO EUROFARMA", etc.).
 * Converte automaticamente os itens usando os EANs salvos no catalogo local do Nexfar.
 */
export async function importCsvDraftToNexfar(order, nexfarItems) {
  const onlyLab = order.somente_laboratorio || '';
  const resolved = [];
  const unresolved = [];

  for (const item of nexfarItems) {
    if (item.ambiguo || !item.quantidade || item.quantidade <= 0) {
      unresolved.push({ item, reason: item.motivo_duvida || 'Quantidade invalida' });
      continue;
    }

    const explicitEan = (item.ean || '').replace(/\D/g, '');
    if (explicitEan.length === 13) {
      resolved.push({ item, ean: explicitEan, matchedName: item.termo_busca });
      continue;
    }

    const match = resolveExactEanForLab(item.termo_busca, item.laboratorio || onlyLab, {
      ehPrincipioAtivo: Boolean(item.eh_principio_ativo),
    });
    if (match?.ean) {
      resolved.push({ item, ean: match.ean, matchedName: match.nome });
    } else {
      unresolved.push({ item, reason: `EAN nao encontrado para "${item.termo_busca}" em ${onlyLab || 'Nexfar'}` });
    }
  }

  if (resolved.length === 0) {
    throw new Error(`Nao consegui resolver nenhum EAN para ${onlyLab || 'o laboratorio'} no catalogo salvo.`);
  }

  // Gera CSV no formato oficial do Nexfar ("Modelo CSV.csv")
  const csvLines = ['EAN ou SKU*;Quantidade*;Preco desejado;Usar oferta'];
  for (const r of resolved) {
    csvLines.push(`${r.ean};${r.item.quantidade};;SIM`);
  }

  const tmpDir = path.resolve(process.cwd(), 'tmp');
  await fs.mkdir(tmpDir, { recursive: true });
  const csvPath = path.join(tmpDir, `nexfar-import-${Date.now()}.csv`);
  await fs.writeFile(csvPath, csvLines.join('\n'), 'utf8');

  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
  const { clientNotice } = await selectClientAndStartOrder(page, order);

  // 1. Clica no botao flutuante de importacao em lote no canto inferior direito
  const fab = page.locator('.button-floating-container button, .button-floating-container').first();
  await fab.waitFor({ state: 'visible', timeout: 8000 });
  await fab.click();
  await page.waitForTimeout(900);

  // 2. Seleciona "POR ARQUIVO" -> "INICIAR IMPORTACAO"
  await page.locator('button:has-text("POR ARQUIVO")').first().click();
  await page.waitForTimeout(400);
  await page.locator('button:has-text("INICIAR IMPORTAÇÃO"), button:has-text("INICIAR IMPORTACAO")').first().click();
  await page.waitForTimeout(1400);

  const dlg = page.locator('[role="dialog"]').first();

  // 3. Seleciona Tabela de preco correspondente ao laboratorio (ex: OL NEO QUIMICA) ou TABELA NEGOCIADA ALAGOAS
  const selectEl = dlg.locator('[role="combobox"], .MuiSelect-select').first();
  await selectEl.click();
  await page.waitForTimeout(700);

  const labFirstWord = normalizeText(onlyLab).split(' ')[0] || '';
  const labOpt = labFirstWord
    ? page.locator(`li[role="option"]`).filter({ hasText: new RegExp(labFirstWord, 'i') }).first()
    : null;
  const negotiatedOpt = page.locator('li[role="option"]:has-text("TABELA NEGOCIADA")').first();

  if (labOpt && (await labOpt.isVisible({ timeout: 1200 }).catch(() => false))) {
    await labOpt.click();
  } else if (await negotiatedOpt.isVisible({ timeout: 1200 }).catch(() => false)) {
    await negotiatedOpt.click();
  } else {
    await page.locator('li[role="option"]').first().click();
  }
  await page.waitForTimeout(500);

  // 4. Marca EAN + Sem impostos
  await dlg.locator('label:has-text("EAN")').first().click();
  await dlg.locator('label:has-text("Sem impostos")').first().click();
  await page.waitForTimeout(500);

  // 5. Envia o arquivo CSV no input[type="file"]
  const fileInput = dlg.locator('input[type="file"]').first();
  await fileInput.setInputFiles(csvPath);
  await page.waitForTimeout(1200);

  // 6. Clica em PROXIMO (Passo 3: Validar e adicionar produtos)
  const nextBtn = dlg.locator('button:has-text("PRÓXIMO"), button:has-text("PROXIMO")').first();
  if (await nextBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await nextBtn.click();
    await page.waitForTimeout(3000);
  }

  // 7. Confirma adicao ao carrinho se houver botao ADICIONAR / IMPORTAR / CONFIRMAR
  const confirmBtn = dlg
    .locator('button:has-text("ADICIONAR"), button:has-text("IMPORTAR"), button:has-text("CONFIRMAR")')
    .last();
  if (
    (await confirmBtn.isVisible({ timeout: 3000 }).catch(() => false)) &&
    (await confirmBtn.isEnabled().catch(() => false))
  ) {
    await confirmBtn.click();
    await page.waitForTimeout(2500);
  }

  await fs.unlink(csvPath).catch(() => {});

  const lines = [];
  lines.push(`🏥 Cliente: ${order.razao_social || order.cnpj}`);
  if (clientNotice) lines.push(`📌 Aviso Nexfar: ${clientNotice}`);
  lines.push(`⚡ Importacao CSV (${onlyLab || 'Nexfar'}): ${resolved.length}/${nexfarItems.length} item(ns) enviados!`);
  lines.push('');
  resolved.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.matchedName} (EAN: ${r.ean}) — Qtd: ${r.item.quantidade}`);
  });

  if (unresolved.length > 0) {
    lines.push('');
    lines.push(`⚠️ Sem EAN resolvido (${unresolved.length}):`);
    unresolved.forEach((u, i) => {
      lines.push(`${i + 1}. ${u.item.termo_busca} (Qtd: ${u.item.quantidade}) — ${u.reason}`);
    });
  }

  lines.push('');
  lines.push('🛑 Confira os itens importados no rascunho do Nexfar antes de ir para pagamento!');

  return {
    status: 'draft_ready',
    addedCount: resolved.length,
    message: lines.join('\n'),
  };
}

/**
 * Consulta rapida de preco em tempo real no Nexfar (somente leitura — NAO adiciona nada no carrinho!).
 * Retorna os ate 5 resultados mais baratos com estoque, mostrando preco normal, oferta amarela e se tem promocao azul.
 */
export async function checkItemPriceInNexfar(item) {
  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
  await ensureNexfarLoggedIn(page);

  // Se nao estiver na tela de produtos (ex: esta na lista de clientes), abre a Farmacia SANTA ANITA para consultar precos
  if (!page.url().includes('#/seller/product')) {
    await selectClientAndStartOrder(page, { razao_social: 'SANTA ANITA', cnpj: '' });
  }

  const filterState = await applyCatalogFilters(page, item.laboratorio || '');
  // Auto-correcao de grafia pelo catalogo oficial do Nexfar (ex: HISSONGEX -> HISCONGEX, RIFORTRAT -> RIFOTRAT)
  if (!item.ean && item.termo_busca) {
    const corrected = correctProductNameFromCatalog(item.termo_busca)
      .replace(/\bRIFORTRAT\b/gi, 'RIFOTRAT')
      .replace(/\bAG[IL]{1,2}GRIP\s*DUO\b/gi, 'AGIIGRIP DUO');
    if (corrected && corrected !== item.termo_busca) {
      item = { ...item, termo_busca: corrected };
    }
  }

  let rawEan = (item.ean || '').replace(/\D/g, '') || (/^\d{13}$/.test((item.termo_busca || '').trim()) ? item.termo_busca.trim() : '');
  const rawTermNorm = normalizeText(item.termo_busca);
  if (!rawEan && rawTermNorm.includes('NEOLEFRIN') && /\bNOITE\b/.test(rawTermNorm)) {
    rawEan = '7896714265933';
  }
  const isEanSearch = rawEan.length === 13;
  const catalogHints = isEanSearch
    ? []
    : resolveFromNexfarCatalog(item.termo_busca, {
        ehPrincipioAtivo: Boolean(item.eh_principio_ativo),
        laboratorio: item.laboratorio || '',
      });
  const exactCatalogEan = catalogHints.find((h) => /^\d{13}$/.test(h));
  const queries = isEanSearch
    ? [rawEan]
    : exactCatalogEan
      ? [exactCatalogEan, ...buildSearchQueries(item.termo_busca)]
      : [...new Set([...buildSearchQueries(item.termo_busca), ...catalogHints])];
  const constraints = extractStrictConstraints(item.termo_busca);

  let matched = [];

  for (const query of queries) {
    const { cards } = await fetchProductCards(page, query, filterState, 1);
    if (!cards.length) continue;

    let candidates = cards.map((c) => {
      const catNorm = normalizeText(c.category);
      const footerNorm = normalizeText(c.footerTags.join(' '));
      const titleNorm = normalizeText(c.title);
      const isGeneric = catNorm.includes('GENERICO') || /\bGENERICO\b/.test(footerNorm);
      const isSimilar = catNorm.includes('SIMILAR') || /\bSIMILAR\b/.test(footerNorm);
      const pricing = parseCardPricing(c.fullText);
      const stockMatch = (c.fullText || '').match(/EST\s*(\d+)\s*un/i);
      const stock = stockMatch ? stockMatch[1] : '';
      return {
        ...c,
        titleNorm,
        isGeneric,
        isSimilar,
        stock,
        normalPrice: pricing.normalPrice,
        bestCondPrice: pricing.bestCondPrice,
        bestCondMinQty: pricing.bestCondMinQty,
        price: pricing.normalPrice,
      };
    });

    if (!isEanSearch) {
      if (constraints.dosages.length > 0) {
        const byDosage = candidates.filter((c) =>
          constraints.dosages.every((d) => new RegExp(`\\b${d}\\b`).test(c.titleNorm))
        );
        if (byDosage.length) candidates = byDosage;
      }
      if (constraints.packCount) {
        const byPack = candidates.filter((c) => matchesPackCount(c.title, c.titleNorm, constraints.packCount));
        if (byPack.length) candidates = byPack;
      }
      if (constraints.form) {
        const byForm = candidates.filter((c) => matchesFormConstraint(c.titleNorm, constraints.form));
        if (byForm.length) candidates = byForm;
      }
      if (item.eh_principio_ativo) {
        const genOnly = candidates.filter((c) => c.isGeneric);
        if (genOnly.length) candidates = genOnly;
      }
      if (item.laboratorio) {
        const byLab = candidates.filter((c) => matchesLabName(c.lab, item.laboratorio, c.fullText));
        candidates = byLab;
      }
    }

    candidates.sort((a, b) => {
      const pa = Math.min(a.normalPrice, a.bestCondPrice);
      const pb = Math.min(b.normalPrice, b.bestCondPrice);
      return pa - pb;
    });

    if (candidates.length > 0) {
      matched = candidates.slice(0, 5);
      break;
    }
  }

  if (matched.length === 0) {
    return { message: `⚠️ Nao encontrei "${item.termo_busca}" com estoque disponivel no Nexfar.` };
  }

  // Se o item encontrado no Nexfar for EMS MARCAS ou MULTILAB, redireciona a consulta de preco para o Mercado Farma!
  const topLabNorm = normalizeText(matched[0].lab || '');
  if (topLabNorm.includes('EMS MARCAS') || topLabNorm.includes('MULTILAB')) {
    const detectedLab = topLabNorm.includes('EMS MARCAS') ? 'EMSMARCAS' : 'MULTILAB';
    return {
      redirectToMercadoFarma: {
        ...item,
        laboratorio: detectedLab,
        destino: 'MERCADO_FARMA',
      },
    };
  }

  const fmt = (v) => (Number.isFinite(v) ? `R$ ${v.toFixed(2).replace('.', ',')}` : 'N/D');
  const lines = [`💲 CONSULTA DE PREÇO — ${item.termo_busca}`, ''];

  matched.forEach((c, i) => {
    const lab = c.lab ? ` [${c.lab}]` : '';
    const cat = c.category ? ` (${c.category})` : '';
    const stockNum = c.stock ? Number.parseInt(c.stock, 10) : null;
    const est = c.stock ? ` • Est: ${c.stock} un` : '';
    const furadoWarn = stockNum != null && stockNum > 0 && stockNum <= 5 ? `\n   ⚠️ Esse item (${c.title}) provavelmente ta com o estoque furado` : '';
    lines.push(`${i + 1}. ${c.title}${lab}${cat}`);
    let priceLine = `   💵 Normal: ${fmt(c.normalPrice)}${est}${furadoWarn}`;
    if (c.bestCondMinQty > 1 && Number.isFinite(c.bestCondPrice) && c.bestCondPrice < c.normalPrice) {
      priceLine += `\n   🟡 Oferta: ${fmt(c.bestCondPrice)} (a partir de ${c.bestCondMinQty} un)`;
    }
    if (c.hasBluePromo) {
      priceLine += `\n   🔵 Tem Promoção Azul disponível`;
    }
    lines.push(priceLine);
  });

  return { message: lines.join('\n') };
}
