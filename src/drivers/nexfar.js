import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { getOrOpenPage } from './browser.js';
import { resolveFromNexfarCatalog, resolveExactEanForLab } from '../data/nexfarCatalogIndex.js';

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
  const genericFirst = /^(FARMACIA|DROGARIA|COMERCIO|DISTRIBUIDORA|REDE)$/i;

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
  const cnpjRaw = (order.cnpj || '').trim();
  const cnpjDigits = cnpjRaw.replace(/\D/g, '');
  let razaoClean = stripAccents(order.razao_social || '');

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
    if (item.laboratorio) {
      const labNorm = normalizeText(item.laboratorio);
      if (!normalizeText(c.fullText).includes(labNorm)) continue;
    }
    return c;
  }
  return null;
}

/**
 * Ativa "ESTOQUE DISPONIVEL" e ordenacao "Melhor Condicao" na tela de produtos
 * e retorna o estado de filtro/ordenacao gerado na URL para reutilizar em cada busca.
 */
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
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .toUpperCase()
              .trim();
            return t && t.length < 40 && t.includes(targetLab) && l.querySelector('input[type="checkbox"]');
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

function expandComboPart(part) {
  const w = normalizeText(part).split(' ').find((t) => /^[A-Z]{3,}$/.test(t)) || '';
  return COMBO_ABBREV_MAP[w] || w;
}

function buildSearchQueries(termoBusca) {
  const raw = (termoBusca || '').trim();
  const norm = normalizeText(raw);

  // Apelidos especiais que no Nexfar so aparecem por termo especifico
  if (norm.includes('DIPROSPAN') || (norm.includes('BETAMETASONA') && norm.includes('DIPROPIONATO'))) {
    return ['DIPROSPAN'];
  }
  if (norm.includes('NEO BRASIL')) {
    return ['NEO BRASIL'];
  }
  if (norm.includes('NEO FOLICO') || norm === 'FOLICO') {
    return ['FOLICO'];
  }
  if (norm.includes('DECONGEX') || /\b(BRONF|BROMF|BRONFENIRAMINA|BROMFENIRAMINA)\b/.test(norm)) {
    return ['DECONGEX'];
  }
  if (/\bAMOX/.test(norm) && /\bCLAV/.test(norm)) {
    return ['CLAVUL', 'AMOX'];
  }

  const hasCombo = raw.includes('+');

  if (hasCombo) {
    const parts = raw.split('+').map(expandComboPart).filter(Boolean);
    const queries = [];
    // Pesquisa primeiro pelo primeiro nome expandido (ex: "CETOCONAZOL", "DEXCLORFENIRAMINA")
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

  const isDiprospan = norm.includes('DIPROSPAN') || (norm.includes('BETAMETASONA') && norm.includes('DIPROPIONATO'));
  const isDecongex = norm.includes('DECONGEX') || /\b(BRONF|BROMF|BRONFENIRAMINA|BROMFENIRAMINA)\b/.test(norm);
  const isAmoxClav = /\bAMOX/.test(norm) && /\bCLAV/.test(norm);

  // Se for associacao com "+" (ou amoxicilina+clavulanato mesmo sem "+"), exige prefixo (4 letras) de CADA componente
  const comboParts = isAmoxClav
    ? ['AMOXICILINA', 'CLAVULANATO']
    : !isDiprospan && !isDecongex && termoBusca.includes('+')
      ? termoBusca.split('+').map(expandComboPart).filter(Boolean)
      : [];
  const comboPrefixes = comboParts.map((w) => w.slice(0, 4));

  // Forma farmaceutica
  let form = null;
  if (/\b(GTS|GOTA|GOTAS)\b/.test(norm)) form = 'GOTAS';
  else if (/\b(XRP|XPE|XAROPE|LIQUIDO|LIQ|SOLUCAO|SOL|SUSPENSAO|SUSP)\b/.test(norm)) form = 'XAROPE';
  else if (/\b(SACHE|SACHES|PO)\b/.test(norm)) form = 'SACHE';
  else if (/\b(CREME|POMADA|POM|GEL)\b/.test(norm)) form = 'TOPICO';
  else if (/\b(CP|COMP|COMPRIMIDO|COMPRIMIDOS|CPRS|CAP|CAPS|CAPSULA|CAPSULAS)\b/.test(norm)) form = 'COMPRIMIDO';

  // Regra especifica Decongex / Bronfeniramina+Fenilefrina:
  // C/12 = comprimido, 20ML = gotas/gts, 120ML = xarope/xrp
  if (isDecongex) {
    if (form === 'GOTAS' && !dosageMatches.includes('20')) {
      dosageMatches.push('20');
    } else if (form === 'XAROPE' && !dosageMatches.includes('120')) {
      dosageMatches.push('120');
    }
  }

  // Variantes especificas (NOITE vs DIA, ADULTO vs INFANTIL, CARTELA/HOSPITALAR 25X4)
  const wantNoite = /\bNOITE\b/.test(norm);
  const wantDia = /\bDIA\b/.test(norm);
  const wantAdulto = /\b(ADULTO|ADT)\b/.test(norm);
  const wantInfantil = /\b(INFANTIL|INF|PEDIATRICO|PED)\b/.test(norm);
  const wantHospitalar25x4 =
    /\b(CARTELA|HOSPITALAR|HOSP)\b/.test(norm) || /\b(50|25)\s*X\s*4\b/.test(norm) || /\bC\s*200\b/.test(norm);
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
  const implicitPack = norm.match(/\b(\d{1,2})\s*(?:CP|CPR|CPRS|COMP|COMPRIMIDO|COMPRIMIDOS|CAP|CAPS|CAPSULA|CAPSULAS)\b/);
  const implicitNum = implicitPack ? Number.parseInt(implicitPack[1], 10) : 0;
  const packCount = explicitPack
    ? explicitPack[1]
    : implicitPack && implicitNum > 0 && implicitNum <= 60
      ? implicitPack[1]
      : isDecongex && form === 'COMPRIMIDO'
        ? '12'
        : isCiproDefault
          ? '14'
          : null;

  return {
    dosages: [...new Set(dosageMatches)],
    comboPrefixes: [...new Set(comboPrefixes)],
    isCombo: isAmoxClav || (!isDiprospan && !isDecongex && termoBusca.includes('+')),
    form: isNeolefrinNoite ? 'COMPRIMIDO' : form,
    packCount,
    wantNoite,
    wantDia,
    wantAdulto,
    wantInfantil,
    wantHospitalar25x4,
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
      /\b(GTS|GOTA|GOTAS)\b/.test(titleNorm) ||
      (/\b(SOL\s*ORAL|SOL|SUSP)\b/.test(titleNorm) && /\b(10|15|20|30)\s*ML\b/.test(titleNorm)) ||
      (/\b(10|15|20)\s*ML\b/.test(titleNorm) && !/\b(XRP|XPE|XAROPE|AMP|AMPOLA|INJ|SPRAY|CREME|POMADA)\b/.test(titleNorm))
    );
  }
  if (form === 'XAROPE') {
    return /\b(XRP|XPE|XAROPE|SOL|SUSP|ML|LIQ)\b/.test(titleNorm) &&
      !/\b(CPRS|CPR|COMP|CAP|CAPS|GTS|GOTA|GOTAS)\b/.test(titleNorm);
  }
  if (form === 'SACHE') {
    return /\b(SACHE|SACHES|PO)\b/.test(titleNorm);
  }
  if (form === 'TOPICO') {
    return /\b(CREME|CR|POMADA|POM|GEL)\b/.test(titleNorm);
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
        const alreadySameScreen = await page
          .evaluate((targetQ) => {
            const inp = document.querySelector('input[placeholder="Pesquisar"]');
            const curVal = (inp?.value || '').trim().toUpperCase();
            const cardsCount = document.querySelectorAll('.MuiCardContent-root').length;
            const activePageBtn = document.querySelector('.MuiPagination-root button.Mui-selected, nav[aria-label*="pagination" i] button[aria-current="true"]');
            const activePage = activePageBtn ? (activePageBtn.innerText || '').trim() : '1';
            return curVal === targetQ.trim().toUpperCase() && cardsCount > 0 && activePage === '1';
          }, searchQuery)
          .catch(() => false);

        if (alreadySameScreen) {
          searchedInPlace = true;
        } else {
          const respPromise = page
            .waitForResponse((r) => /\/api\/product\/search/i.test(r.url()) && r.status() === 200, { timeout: 3500 })
            .catch(() => null);
          await topSearchInput.click();
          await topSearchInput.fill(searchQuery);
          await topSearchInput.press('Enter');
          const gotResp = await Promise.race([
            respPromise,
            new Promise((resolve) => setTimeout(() => resolve('fallback_click'), 1200)),
          ]);
          if (gotResp === 'fallback_click') {
            const searchBtn = page.locator('button:has-text("PESQUISAR")').first();
            if (await searchBtn.isVisible({ timeout: 400 }).catch(() => false)) {
              await searchBtn.click().catch(() => {});
            }
            await respPromise;
          }
          await page.waitForTimeout(180);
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
    // Rola ate o final da pagina e clica no botao da proxima pagina (paginacao real do Nexfar)
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(180);

    const pageNumBtn = page
      .locator(`.MuiPagination-root button:has-text("${pageNum}"), nav[aria-label*="pagination" i] button:has-text("${pageNum}")`)
      .first();
    const nextBtn = page
      .locator('button[aria-label="Go to next page"], button[aria-label*="próxima" i], button[aria-label*="proxima" i], .MuiPagination-root button[aria-label*="next" i]')
      .first();

    const respPromise = page
      .waitForResponse((r) => /\/api\/product\/search/i.test(r.url()) && r.status() === 200, { timeout: 3500 })
      .catch(() => null);

    if (await pageNumBtn.isVisible({ timeout: 900 }).catch(() => false)) {
      await pageNumBtn.scrollIntoViewIfNeeded();
      await pageNumBtn.click();
      await respPromise;
      await page.waitForTimeout(200);
    } else if (await nextBtn.isVisible({ timeout: 900 }).catch(() => false)) {
      await nextBtn.scrollIntoViewIfNeeded();
      await nextBtn.click();
      await respPromise;
      await page.waitForTimeout(200);
    } else {
      return { cards: [], hasNextPage: false };
    }
  }

  return page.evaluate((currentPage) => {
    const els = Array.from(document.querySelectorAll('.MuiCardContent-root'));
    const nextBtn = document.querySelector(
      'button[aria-label="Go to next page"], button[aria-label*="próxima" i], button[aria-label*="proxima" i], .MuiPagination-root button[aria-label*="next" i]'
    );
    const nextPageNumBtn = Array.from(document.querySelectorAll('.MuiPagination-root button, nav[aria-label*="pagination" i] button')).find(
      (b) => (b.innerText || '').trim() === String(currentPage + 1) && !b.disabled
    );
    const hasNextPage = Boolean(
      nextPageNumBtn || (nextBtn && !nextBtn.disabled && !nextBtn.className.includes('Mui-disabled'))
    );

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
    if (
      chosen.bestCondMinQty > targetQty &&
      Number.isFinite(chosen.bestCondPrice) &&
      Number.isFinite(chosen.normalPrice) &&
      chosen.bestCondPrice < chosen.normalPrice
    ) {
      return [
        {
          minQty: chosen.bestCondMinQty,
          price: chosen.bestCondPrice,
          finalPrice: null,
          discount: '',
          rowIdx: -1,
        },
      ];
    }
    return [];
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

  const byMinQty = new Map();
  for (const r of rawRows) {
    const price = parseBrlNumber(r.priceRaw);
    const finalPrice = parseBrlNumber(r.finalPriceRaw);
    if (!Number.isFinite(price)) continue;
    if (Number.isFinite(chosen.normalPrice) && price >= chosen.normalPrice) continue;
    // Se a quantidade que o cliente pediu JA atinge ou passa o minimo da oferta (ex: pediu 60 e min e 12, ou pediu 12 e min e 12),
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
    Number.isFinite(chosen.normalPrice) &&
    chosen.bestCondPrice < chosen.normalPrice &&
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

  return Array.from(byMinQty.values()).sort((a, b) => a.minQty - b.minQty);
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
  { addIfMeetsMin = true, forceQty = null, forceRowIdx = null, hasCheaperYellow = false } = {}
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

  // Se houver MAIS DE 1 promocao azul, NAO abre uma por uma — le Nome + Preco direto da tabela e pergunta no Telegram!
  if (promoRows.length > 1) {
    const inspected = promoRows.slice(0, 6).map((r) => {
      const price = parseBrlNumber(r.tablePriceRaw);
      const minInName = r.name.match(/MIN\s*(\d+)\s*UN/i);
      const minQty = minInName ? Number.parseInt(minInName[1], 10) : 1;
      return {
        addedInPromo: false,
        isComboDetail: r.isComboDetail,
        rowIdx: r.rowIdx,
        name: r.name,
        price,
        minQty,
      };
    });
    await clickTopRightX();
    return { multiPromos: inspected };
  }

  const singleRow = promoRows[0];
  const singleTablePrice = parseBrlNumber(singleRow.tablePriceRaw);
  if (Number.isFinite(singleTablePrice) && Number.isFinite(chosen.normalPrice) && singleTablePrice >= chosen.normalPrice) {
    await clickTopRightX();
    return null;
  }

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

  const rawEan = (item.ean || '').replace(/\D/g, '') || (/^\d{13}$/.test((item.termo_busca || '').trim()) ? item.termo_busca.trim() : '');
  const isEanSearch = rawEan.length === 13;
  const termNormInit = normalizeText(item.termo_busca);
  const isAmoxClavQuery = !isEanSearch && /\bAMOX/.test(termNormInit) && /\bCLAV/.test(termNormInit);
  const catalogHints =
    isEanSearch || isAmoxClavQuery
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
      : exactCatalogEan
        ? [exactCatalogEan, ...buildSearchQueries(item.termo_busca)]
        : [...new Set([...buildSearchQueries(item.termo_busca), ...catalogHints])];
  const constraints = extractStrictConstraints(item.termo_busca);

  let chosen = null;

  for (const query of queries) {
    const maxPages = isAmoxClavQuery ? 5 : 3;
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

      if (isEanSearch) {
        const exactEanCard = candidates.find((c) => (c.fullText || '').includes(rawEan)) || candidates[0];
        if (exactEanCard) {
          chosen = exactEanCard;
          break;
        }
      }

      // 1. Trava de associacao (ex: Ceto+beta+neom exige os 3; Ceto+beta exige os 2 e rejeita 3 componentes)
      if (constraints.isCombo && constraints.comboPrefixes.length >= 2) {
        const wantedPlusCount = constraints.comboPrefixes.length - 1;
        candidates = candidates.filter((c) => {
          const allMatch = constraints.comboPrefixes.every((pref) => c.titleNorm.includes(pref));
          if (!allMatch) return false;
          // Remove "+" dentro de dosagens (ex: "500MG+125MG", "400MG+57MG") antes de contar componentes!
          const titleWithoutDosagePlus = c.title.replace(/\d+(?:[.,]\d+)?\s*(?:MG|MCG|G|ML|UI)(?:\/(?:ML|G))?\s*\+\s*\d+/gi, '');
          const plusInTitle = (titleWithoutDosagePlus.match(/\+/g) || []).length;
          if (plusInTitle > wantedPlusCount) return false;
          return true;
        });
      } else if (!constraints.isCombo) {
        const nonCombo = candidates.filter((c) => !c.title.includes('+'));
        if (nonCombo.length > 0) {
          candidates = nonCombo;
        }
      }

      if (candidates.length === 0) {
        if (hasNextPage) continue;
        break;
      }

      // 1b. Trava de Loperamida Cartela / Hospitalar (50x4, c/200, 25x4, HOSP)
      if (constraints.wantHospitalar25x4) {
        const hospOnly = candidates.filter(
          (c) =>
            /\b(HOSP|HOSPITALAR|50\s*X\s*4|25\s*X\s*4|200\s*CPRS|C\s*200)\b/.test(c.titleNorm) ||
            /(50\s*X\s*4|25\s*X\s*4|C\/?\s*200)/i.test(c.title)
        );
        if (hospOnly.length === 0) {
          if (hasNextPage) continue;
          break;
        }
        candidates = hospOnly;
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
      if (item.eh_principio_ativo) {
        const genericsOnly = candidates.filter((c) => c.isGeneric);
        if (genericsOnly.length > 0) {
          candidates = genericsOnly;
        } else {
          const nonSimilars = candidates.filter((c) => !c.isSimilar && !c.title.includes(' - '));
          if (nonSimilars.length === 0) {
            if (hasNextPage) continue;
            break;
          }
          candidates = nonSimilars;
        }
      }

      // 4. Laboratorio (se o pedido exigiu um laboratorio especifico como NEO QUIMICA, exige que seja dele!)
      if (item.laboratorio) {
        const labNorm = normalizeText(item.laboratorio);
        const byLab = candidates.filter((c) => normalizeText(c.lab + ' ' + c.fullText).includes(labNorm));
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
        termNormAll.includes('DIPROSPAN') ||
        termNormAll.includes('DECONGEX') ||
        /\b(BRONF|BROMF)\b/.test(termNormAll) ||
        constraints.isCombo;

      if (!isSpecialAlias) {
        const skipPrefixes = new Set([
          'GEN', 'GENERICO', 'CLOR', 'CLORIDRATO', 'MAL', 'MALEATO', 'SULF', 'SULFATO',
          'ACIDO', 'DIPROPIONATO', 'BESILATO', 'SUCCINATO', 'COLIRIO', 'NEO', 'ENAN', 'DE', 'DA', 'DO',
        ]);
        const mainDrugWord = termNormAll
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
        const hits = searchTokens.filter((t) => c.titleNorm.includes(t)).length;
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
  // Se houver Promocao Azul junto ou se pediu menos que a Melhor condicao, inspeciona e pergunta no Telegram.
  let yellowOptions = [];
  const alreadyMetBestCond = chosen.bestCondMinQty > 0 && targetQty >= chosen.bestCondMinQty;
  const hasAnyYellowSignal = Boolean(chosen.hasYellowOffer || chosen.bestCondMinQty > 0);
  const shouldInspectYellow = !skipMinQtyPrompt && hasAnyYellowSignal && (chosen.hasBluePromo || !alreadyMetBestCond);
  if (shouldInspectYellow) {
    try {
      yellowOptions = await inspectYellowOffers(page, cardLocator, chosen, targetQty);
    } catch {}
  }

  // 2. Verifica Promocoes Azuis (1 ou varias promocoes: Rebaixa, Combos, etc.)
  let promoOptions = [];
  if (!skipMinQtyPrompt && chosen.hasBluePromo) {
    try {
      const promoRes = await inspectOrBuyInBluePromo(page, cardLocator, chosen, targetQty, {
        addIfMeetsMin: true,
        hasCheaperYellow: yellowOptions.length > 0,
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
        normalPrice: Number.isFinite(chosen.normalPrice) ? chosen.normalPrice : null,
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

  const appliedPrice =
    chosen.bestCondMinQty > 0 && targetQty >= chosen.bestCondMinQty && Number.isFinite(chosen.bestCondPrice)
      ? chosen.bestCondPrice
      : chosen.normalPrice;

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

  // 6. Ibuprofeno 100mg gts / 50mg gts -> GEOLAB
  if (/\bIBUPROFENO\b/.test(norm) && isGts && (/\b100\b/.test(norm) || /\b50\b/.test(norm))) {
    return {
      primaryItem: { ...item, laboratorio: 'GEOLAB', eh_principio_ativo: true },
      fallbackItem: null,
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
      let res = await addItemToNexfarDraft(page, geoPref ? geoPref.primaryItem : item, filterState);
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
  const rawCnpj = (order.cnpj || '').trim();
  const digits = rawCnpj.replace(/\D/g, '');
  if (digits.length === 14) {
    return { cnpj: rawCnpj, digits };
  }

  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
  await ensureNexfarLoggedIn(page);

  let razaoClean = stripAccents(order.razao_social || '');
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
  const rawEan = (item.ean || '').replace(/\D/g, '') || (/^\d{13}$/.test((item.termo_busca || '').trim()) ? item.termo_busca.trim() : '');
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
        const labNorm = normalizeText(item.laboratorio);
        const byLab = candidates.filter((c) => normalizeText(`${c.lab} ${c.fullText}`).includes(labNorm));
        if (byLab.length) candidates = byLab;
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
