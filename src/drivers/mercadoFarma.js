import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { getBrowserContext, getOrOpenPage } from './browser.js';
import { lookupClientCnpjInNexfar } from './nexfar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAILY_COMBOS_PATH = path.resolve(__dirname, '../data/dailyCombos.json');
const DAILY_LOGIN_PATH = path.resolve(__dirname, '../data/mfDailyLogin.json');

function getTodayKey() {
  return new Date().toLocaleDateString('en-CA');
}

function hasDoneDailyRelogin(todayKey) {
  try {
    const raw = JSON.parse(fs.readFileSync(DAILY_LOGIN_PATH, 'utf8'));
    return Boolean(raw && raw.date === todayKey);
  } catch {
    return false;
  }
}

function markDailyReloginDone(todayKey) {
  try {
    fs.mkdirSync(path.dirname(DAILY_LOGIN_PATH), { recursive: true });
    fs.writeFileSync(DAILY_LOGIN_PATH, JSON.stringify({ date: todayKey, at: new Date().toISOString() }, null, 2), 'utf8');
  } catch {}
}

async function logoutFromMercadoFarma(page) {
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(250);

  const sairBtn = page.locator('header, nav').getByText('Sair', { exact: true }).first();
  if (await sairBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await sairBtn.hover().catch(() => {});
    await page.waitForTimeout(700);

    const logoutOpt = page
      .locator('[role="menuitem"], [role="menu"] button, [role="menu"] a, div[data-radix-popper-content-wrapper] button, div[data-radix-popper-content-wrapper] a, div[data-radix-popper-content-wrapper] div')
      .filter({ hasText: /Sair da conta|Encerrar|Desconectar|^Sair$/i })
      .first();

    if (await logoutOpt.isVisible({ timeout: 1500 }).catch(() => false)) {
      await logoutOpt.click({ force: true }).catch(() => {});
    } else {
      await sairBtn.click().catch(() => {});
      await page.waitForTimeout(500);
      if (await logoutOpt.isVisible({ timeout: 1200 }).catch(() => false)) {
        await logoutOpt.click({ force: true }).catch(() => {});
      }
    }
    await page.waitForTimeout(1500);
  }

  // Garante que saiu de fato (se ainda estiver logado, limpa storage e vai para /login)
  const repBtn = page.locator('button:has-text("Entrar como representante"), a:has-text("Entrar como representante")').first();
  if (!(await repBtn.isVisible({ timeout: 2500 }).catch(() => false))) {
    await page.evaluate(() => {
      try { localStorage.clear(); } catch {}
      try { sessionStorage.clear(); } catch {}
    }).catch(() => {});
    await page.goto(`${mercadoFarmaOrigin}/login`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(1200);
  }
}

function loadDailyCombos(todayKey) {
  try {
    const raw = JSON.parse(fs.readFileSync(DAILY_COMBOS_PATH, 'utf8'));
    if (raw && raw.date === todayKey && Array.isArray(raw.entries)) {
      return raw.entries;
    }
  } catch {}
  return null;
}

function saveDailyCombos(todayKey, entries) {
  try {
    fs.mkdirSync(path.dirname(DAILY_COMBOS_PATH), { recursive: true });
    fs.writeFileSync(DAILY_COMBOS_PATH, JSON.stringify({ date: todayKey, entries }, null, 2), 'utf8');
  } catch {}
}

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

/**
 * Avalia se um produto candidato do Mercado Farma corresponde EXATAMENTE ao pedido do cliente.
 * Protege variantes criticas como "Allexofedrin D" vs "Allexofedrin 120mg", "Naridrin H" vs "Naridrin",
 * dosagens, quantidades de comprimidos (C/10, C/30) e linhas (Kids, Aqua, Jet, Mulher, etc.).
 * Retorna -1 se for incompativel, ou score >= 1 se casar.
 */
function scoreMercadoFarmaCandidate(wantedRaw, candidateRaw) {
  const wanted = normalizeText(wantedRaw);
  const candidate = normalizeText(candidateRaw);
  if (!wanted || !candidate) return -1;

  const wantedWords = wanted.split(' ').filter(Boolean);
  const baseWord = wantedWords.find((w) => w.length >= 3 && !/^\d+$/.test(w)) || wantedWords[0];
  if (!baseWord || !candidate.includes(baseWord)) return -1;

  // Variantes de 1 letra criticas (ex: ALLEXOFEDRIN D vs ALLEXOFEDRIN 120MG; NARIDRIN H vs NARIDRIN)
  for (const letter of ['D', 'H']) {
    const re = new RegExp(`\\b${letter}\\b`);
    const wantedHas = re.test(wanted);
    const candHas = re.test(candidate);
    if (wantedHas !== candHas) return -1;
  }

  // Variantes de linha/sabor/forma: se o cliente pediu, o candidato TEM que ter
  const variantWords = [
    'PEDIATRICO', 'KIDS', 'INFANTIL', 'MULHER', 'AQUA', 'JET', 'VOLUME',
    'PLUS', 'MAX', 'COMPOSTO', 'MELATONINA', 'CABELOS', 'REFIL', 'BD',
    'XAROPE', 'XPE', 'GOTAS', 'GTS', 'CREME', 'SPRAY', 'PASTILHA', 'CAPSULA',
  ];
  for (const vw of variantWords) {
    if (wanted.includes(vw) && !candidate.includes(vw)) {
      if (vw === 'XPE' && candidate.includes('XAROPE')) continue;
      if (vw === 'XAROPE' && candidate.includes('XPE')) continue;
      if (vw === 'GTS' && candidate.includes('GOTAS')) continue;
      if (vw === 'GOTAS' && candidate.includes('GTS')) continue;
      return -1;
    }
  }

  // Quantidade de comprimidos/unidades na caixa (ex: C/30, C/15, C/10) — NAO confundir com dosagem "30mg"!
  const packMatch =
    (wantedRaw || '').match(/\bC\s*\/\s*(\d{1,3})\b/i) ||
    wanted.match(/\bCOM\s+(\d{1,3})\b/) ||
    wanted.match(/\b(\d{1,3})\s*(?:CPRS|CPR|CP|COMP|COMPRIMIDO|COMPRIMIDOS|CAPS|CAP|CAPSULA|CAPSULAS)\b/);
  if (packMatch) {
    const pNum = packMatch[1];
    const packCandRx = new RegExp(
      `(?:\\bCOM\\s+${pNum}\\b|\\bC\\s*\\/?\\s*${pNum}\\b|\\b${pNum}\\s*(?:COMPRIMIDO|COMPRIMIDOS|CPRS|CPR|CP|COMP|CAPSULA|CAPSULAS|CAPS|PASTILHA|PASTILHAS|ENVELOPE|ENVELOPES)\\b)`,
      'i'
    );
    if (!packCandRx.test(candidateRaw || '') && !packCandRx.test(candidate)) {
      return -1;
    }
  }

  // Numeros (dosagem ou qtd de comprimidos/ml): cada numero pedido precisa existir no candidato
  const wantedNums = wantedWords.filter((w) => /^\d+$/.test(w));
  for (const num of wantedNums) {
    const numRe = new RegExp(`\\b${num}\\b`);
    if (!numRe.test(candidate)) return -1;
  }

  // Calcula score por tokens casados (ignorando "C" de "C/10")
  const meaningful = wantedWords.filter((w) => (w.length >= 2 || w === 'D' || w === 'H') && w !== 'DE' && w !== 'DA' && w !== 'DO' && w !== 'COM');
  let hits = 0;
  for (const t of meaningful) {
    if (new RegExp(`\\b${t}\\b`).test(candidate) || (t.length >= 4 && candidate.includes(t))) {
      hits++;
    }
  }

  if (hits === 0) return -1;
  return hits;
}

async function acceptCookiesIfVisible(page) {
  const acceptBtn = page.locator('button:has-text("Aceitar")').first();
  if (await acceptBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await acceptBtn.click().catch(() => {});
    await page.waitForTimeout(400);
  }
}

const mercadoFarmaOrigin = new URL(config.mercadoFarmaUrl).origin;

function isRepresentativeLogin(url) {
  return url.origin === 'https://keycloak.ncgroup.dev' &&
    url.pathname.startsWith('/realms/salestech-prd/') &&
    url.searchParams.get('client_id') === 'bussola-cli' &&
    url.searchParams.get('redirect_uri') === `${mercadoFarmaOrigin}/keycloak-callback`;
}

function mercadoFarmaSessionMarker(page) {
  return page.locator('input[placeholder*="CNPJ"]:visible')
    .or(page.locator('header, nav').getByText('Sair', { exact: true })).first();
}

export async function openMercadoFarmaSession() {
  const context = await getBrowserContext();
  const loginTab = context.pages().find((tab) => isRepresentativeLogin(new URL(tab.url())));
  const page = loginTab || await getOrOpenPage(config.mercadoFarmaUrl, 'mercadofarma');
  if (loginTab && !config.headless) await page.bringToFront();

  const sessionMarker = mercadoFarmaSessionMarker(page);
  const repButton = page.locator('button:has-text("Entrar como representante"), a:has-text("Entrar como representante")').first();
  const needsManualLogin = 'Não consegui abrir ou concluir o login de representante. Confira a aba do Mercado Farma no navegador e tente novamente.';

  const todayKey = getTodayKey();

  if (!loginTab) {
    await acceptCookiesIfVisible(page);
    await repButton.or(sessionMarker).first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {
      throw new Error('Não consegui identificar a tela do Mercado Farma. Abra o portal pelo /navegador e confira a sessão.');
    });

    if (await sessionMarker.isVisible()) {
      const hasStaleError = await page
        .locator('text=/Não foi possível verificar a situação das suas lojas|Erro ao carregar produtos/i')
        .first()
        .isVisible({ timeout: 600 })
        .catch(() => false);

      if (hasDoneDailyRelogin(todayKey) && !hasStaleError) {
        return { page, reauthenticated: false };
      }

      // Primeira entrada do dia no Mercado Farma (ou sessao expirada): sai e entra novamente na conta!
      await logoutFromMercadoFarma(page);
      await acceptCookiesIfVisible(page);
      await repButton.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
        throw new Error(needsManualLogin);
      });
    }

    if (new URL(page.url()).origin !== mercadoFarmaOrigin) throw new Error(needsManualLogin);
    await acceptCookiesIfVisible(page);
    await Promise.all([
      page.waitForURL((url) => isRepresentativeLogin(url) ||
        (url.origin === mercadoFarmaOrigin && url.pathname !== '/login'),
      { timeout: 12000 }),
      repButton.click({ timeout: 8000 }),
    ]).catch(() => {
      throw new Error(needsManualLogin);
    });
  }

  if (isRepresentativeLogin(new URL(page.url()))) {
    if (!config.mercadoFarmaUser || !config.mercadoFarmaPassword) {
      throw new Error('Configure MERCADO_FARMA_USER e MERCADO_FARMA_PASSWORD no arquivo .env.');
    }
    const loginForm = page.locator('form').filter({ has: page.locator('input[name="username"]') });
    const userInput = loginForm.locator('input[name="username"]');
    await userInput.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
      throw new Error(needsManualLogin);
    });
    await userInput.fill(config.mercadoFarmaUser);
    await loginForm.locator('input[name="password"]').fill(config.mercadoFarmaPassword);
    await loginForm.locator('button[type="submit"], input[type="submit"]').click({ timeout: 8000 }).catch(() => {
      throw new Error(needsManualLogin);
    });
  }

  await page.waitForURL((url) => url.origin === mercadoFarmaOrigin && url.pathname !== '/login',
    { timeout: 15000 }).catch(() => {
    throw new Error('O Mercado Farma não confirmou o login. Confira as credenciais de representante ou conclua o login no navegador.');
  });
  await sessionMarker.waitFor({ state: 'visible', timeout: 12000 }).catch(() => {
    throw new Error('O Mercado Farma voltou do login, mas não encontrei a sessão de representante. Confira o navegador antes de tentar novamente.');
  });
  markDailyReloginDone(todayKey);
  return { page, reauthenticated: true };
}

/**
 * Seleciona a loja no Mercado Farma usando o CNPJ completo copiado do Nexfar.
 */
async function selectStoreInMercadoFarma(page, cnpjInfo, fallbackName) {
  const targetFormatted = (cnpjInfo?.cnpj || '').trim();
  const targetDigits = (cnpjInfo?.digits || targetFormatted.replace(/\D/g, '')).trim();
  const searchCandidates = [...new Set([targetFormatted, targetDigits, fallbackName].filter(Boolean))];
  if (searchCandidates.length === 0) {
    throw new Error('Nao foi possivel obter o CNPJ nem a razao social do cliente.');
  }

  // Se ja estiver dentro da loja certa (confere CNPJ formatado ou digitos no topo da tela), nao precisa trocar!
  if (targetDigits.length === 14 && new URL(page.url()).pathname !== '/selecionar-loja') {
    const alreadyInTargetStore = await page
      .evaluate((digits) => {
        const headerText = (document.querySelector('header, nav')?.innerText || document.body.innerText.slice(0, 600)).replace(/\D/g, '');
        return headerText.includes(digits);
      }, targetDigits)
      .catch(() => false);
    if (alreadyInTargetStore) {
      return;
    }
  }

  const storeInput = page.locator('input[placeholder*="Digite um CNPJ"], input[placeholder*="CNPJ"]').first();

  // 1. Garante que chegamos na tela "Personificar outra loja" (/selecionar-loja)
  if (!(await storeInput.isVisible({ timeout: 1500 }).catch(() => false))) {
    await closeMercadoFarmaModal(page).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(250);

    const sairBtn = page.locator('header, nav').getByText('Sair', { exact: true }).first();
    const sairFallback = page.locator('button:has-text("Sair"), a:has-text("Sair"), span:has-text("Sair")').first();
    const targetSair = (await sairBtn.isVisible({ timeout: 1500 }).catch(() => false)) ? sairBtn : sairFallback;

    if (await targetSair.isVisible({ timeout: 1500 }).catch(() => false)) {
      await targetSair.hover().catch(() => {});
      await page.waitForTimeout(900);
      const personificarOpt = page.getByText('Personificar outra loja', { exact: false }).first();
      if (!(await personificarOpt.isVisible({ timeout: 1500 }).catch(() => false))) {
        // Fallback: alguns layouts abrem o menu de "Sair" no clique
        await targetSair.click().catch(() => {});
        await page.waitForTimeout(700);
      }
      if (await personificarOpt.isVisible({ timeout: 2000 }).catch(() => false)) {
        await personificarOpt.click({ force: true }).catch(() => {});
        await storeInput.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      }
    }

    // Fallback infalivel: vai direto para /selecionar-loja se o menu hover nao abriu o input
    if (!(await storeInput.isVisible({ timeout: 1500 }).catch(() => false))) {
      await page.goto(`${mercadoFarmaOrigin}/selecionar-loja`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await storeInput.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    }
  }

  // 2. Digita o CNPJ e clica na loja correspondente na lista
  if (await storeInput.isVisible({ timeout: 4000 }).catch(() => false)) {
    for (const term of searchCandidates) {
      await storeInput.click();
      await storeInput.fill('');
      await storeInput.fill(term);
      await page.waitForTimeout(1800);

      // Procura opcao clicavel contendo o CNPJ (formatado ou digitos) ou o nome
      const clickedOption = await page.evaluate(
        ({ formatted, digits, fallback }) => {
          const norm = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
          const nodes = Array.from(
            document.querySelectorAll(
              '[role="option"], [role="listbox"] li, [cmdk-item], ul li, button, a, div[class*="item" i], div[class*="option" i], div[class*="card" i]'
            )
          );
          const visible = nodes.filter((el) => {
            if (el.closest('header, nav, footer')) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 40 || r.height < 18 || r.height > 260) return false;
            const t = (el.innerText || '').trim();
            if (!t || t.length > 300) return false;
            return true;
          });

          const matchByCnpj = visible.find((el) => {
            const t = el.innerText || '';
            const d = t.replace(/\D/g, '');
            return (formatted && t.includes(formatted)) || (digits.length === 14 && d.includes(digits));
          });
          if (matchByCnpj) {
            matchByCnpj.click();
            return true;
          }

          if (fallback) {
            const fbNorm = norm(fallback).split(' ')[0];
            const matchByName = visible.find((el) => fbNorm.length >= 4 && norm(el.innerText).includes(fbNorm));
            if (matchByName) {
              matchByName.click();
              return true;
            }
          }
          return false;
        },
        { formatted: targetFormatted, digits: targetDigits, fallback: fallbackName || '' }
      );

      if (!clickedOption) {
        await storeInput.press('ArrowDown').catch(() => {});
        await storeInput.press('Enter').catch(() => {});
        await page.waitForTimeout(600);
        const firstOption = page.locator('[role="option"], [role="listbox"] li, button:has-text("Acessar"), button:has-text("Selecionar")').first();
        if (await firstOption.isVisible({ timeout: 1500 }).catch(() => false)) {
          await firstOption.click().catch(() => {});
        }
      }

      // Aguarda sair de /selecionar-loja e carregar o cabecalho da nova loja
      await page
        .waitForFunction(
          (digits) => {
            if (location.pathname === '/selecionar-loja') return false;
            if (!digits) return true;
            const bodyDigits = (document.body.innerText || '').slice(0, 1200).replace(/\D/g, '');
            return bodyDigits.includes(digits);
          },
          targetDigits,
          { timeout: 6000 }
        )
        .catch(() => {});

      if (new URL(page.url()).pathname !== '/selecionar-loja') break;
    }
  }

  // 3. Trava de seguranca: confirma que a loja selecionada tem o CNPJ certo (formatado ou so digitos)
  if (targetDigits.length === 14) {
    const confirmed = await page.evaluate(
      ({ formatted, digits }) => {
        const text = document.body.innerText || '';
        return text.includes(formatted) || text.replace(/\D/g, '').includes(digits);
      },
      { formatted: targetFormatted, digits: targetDigits }
    );
    if (!confirmed) {
      throw new Error(
        `Nao consegui trocar a loja no Mercado Farma para ${targetFormatted || targetDigits}. Troque manualmente para essa loja e tente novamente.`
      );
    }
  }
}

/**
 * Na tela "Pedido massivo" (MULTILAB), marca Mixfarma nas duas opcoes de distribuidores e confirma.
 */
async function selectMixfarmaDistributors(page) {
  const catalogAzBtn = page.locator('button:has-text("Catálogo A-Z")').first();
  // Se o botao laranja "Catalogo A-Z" ja esta visivel, os distribuidores ja foram selecionados — nao mexe mais!
  if (await catalogAzBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    return;
  }

  const massivoLink = page.locator('a[href="/pedido-massivo"], a:has-text("Pedido massivo"), button:has-text("Pedido massivo")').first();
  if (await massivoLink.isVisible({ timeout: 2000 }).catch(() => false)) {
    await massivoLink.click();
    await page.waitForTimeout(1600);
  } else if (!page.url().includes('/pedido-massivo')) {
    await page.goto(`${mercadoFarmaOrigin}/pedido-massivo`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1600);
  }

  // Confere novamente apos entrar em Pedido massivo se ja esta liberado o Catalogo A-Z
  if (await catalogAzBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    return;
  }

  await page.waitForTimeout(800);

  // Clica diretamente nas duas opcoes de "Mixfarma - AL" (usando clique real do Playwright)
  const mixTexts = page.getByText(/Mixfarma\s*-\s*AL/i);
  const mixCount = await mixTexts.count().catch(() => 0);
  for (let i = 0; i < mixCount; i++) {
    const item = mixTexts.nth(i);
    if (!(await item.isVisible({ timeout: 1000 }).catch(() => false))) continue;

    // Verifica se o checkbox da linha ja esta marcado (subindo ate 3 niveis no DOM)
    const alreadyChecked = await item.evaluate((el) => {
      let node = el;
      for (let d = 0; d < 4 && node; d++) {
        const cb = node.querySelector('button[role="checkbox"], input[type="checkbox"]');
        if (cb) {
          return cb.tagName === 'INPUT'
            ? Boolean(cb.checked)
            : cb.getAttribute('aria-checked') === 'true' || cb.getAttribute('data-state') === 'checked';
        }
        node = node.parentElement;
      }
      return false;
    }).catch(() => false);

    if (!alreadyChecked) {
      // Tenta clicar no checkbox da linha; se nao achar, clica no proprio texto Mixfarma - AL
      const clickedCb = await item.evaluate((el) => {
        let node = el;
        for (let d = 0; d < 4 && node; d++) {
          const cb = node.querySelector('button[role="checkbox"], input[type="checkbox"]');
          if (cb) {
            cb.click();
            return true;
          }
          node = node.parentElement;
        }
        return false;
      }).catch(() => false);

      if (!clickedCb) {
        await item.click().catch(() => {});
      }
      await page.waitForTimeout(400);
    }
  }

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
      const rawEan = (item.ean || '').replace(/\D/g, '') || (/^\d{13}$/.test((item.termo_busca || '').trim()) ? item.termo_busca.trim() : '');
      const firstWord = rawEan.length === 13 ? rawEan : (normalizeText(item.termo_busca).split(' ')[0] || item.termo_busca);
      await searchInp.click();
      await searchInp.fill('');
      await searchInp.fill(firstWord);
      await searchInp.press('Enter');
      await page.waitForTimeout(1800);

      const candidates = await page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .MuiDialog-paper'));
        const dialog = dialogs[dialogs.length - 1] || document;
        const cartBtns = Array.from(dialog.querySelectorAll('button')).filter((b) =>
          /R\$\s*[\d.,]+/.test(b.innerText || '')
        );

        const out = [];
        for (let i = 0; i < cartBtns.length; i++) {
          const btn = cartBtns[i];
          const card = btn.closest('div[class*="card" i], div[class*="product" i], article') || btn.parentElement?.parentElement;
          if (!card) continue;
          const text = card.innerText || '';
          if (!/un\.\s*dispon/i.test(text)) continue;

          const allPrices = [...text.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) =>
            Number.parseFloat(m[1].replace(/\./g, '').replace(',', '.'))
          );
          const price =
            allPrices.length >= 2 && /R\$\s*[\d.]+,\d{2}\s*\(un\.\)/i.test(text)
              ? allPrices[1]
              : allPrices[0] || 999999;
          const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
          const title = (lines.find((l) => l.length > 6 && !/^\d+[.,]\d+%$/.test(l)) || lines[0] || '').slice(0, 120);
          out.push({ btnIdx: i, price, title, fullText: text, distributor: 'Mixfarma - AL' });
        }
        return out;
      });

      const bestCard =
        (rawEan.length === 13 && (candidates.find((c) => c.fullText.includes(rawEan)) || candidates[0])) ||
        candidates
          .map((c) => ({ ...c, hits: scoreMercadoFarmaCandidate(item.termo_busca, `${c.title} ${c.fullText}`) }))
          .filter((c) => c.hits > 0)
          .sort((a, b) => (b.hits !== a.hits ? b.hits - a.hits : a.price - b.price))[0];

      if (!bestCard) {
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
/**
 * Na barra lateral "Distribuidores" do Catalogo A a Z, DESMARCA sempre a caixinha "Acripel"
 * e garante que "Mixfarma" fique marcada (100% prioridade Mixfarma!).
 */
async function uncheckAcripelFilterInCatalog(page) {
  try {
    const acripelText = page.getByText(/^Acripel$/i).first();
    if (!(await acripelText.isVisible({ timeout: 2500 }).catch(() => false))) return;

    const acripelChecked = await acripelText.evaluate((el) => {
      let node = el;
      for (let d = 0; d < 4 && node; d++) {
        const cb = node.querySelector('button[role="checkbox"], input[type="checkbox"]');
        if (cb) {
          return cb.getAttribute('aria-checked') === 'true' || cb.getAttribute('data-state') === 'checked' || cb.checked === true;
        }
        node = node.parentElement;
      }
      return false;
    });

    if (acripelChecked) {
      await acripelText.scrollIntoViewIfNeeded().catch(() => {});
      await acripelText.click({ force: true }).catch(() => {});
      await page.waitForTimeout(800);
    }

    // Garante que Mixfarma continuou marcada
    const mixText = page.getByText(/^Mixfarma$/i).first();
    if (await mixText.isVisible({ timeout: 1000 }).catch(() => false)) {
      const mixChecked = await mixText.evaluate((el) => {
        let node = el;
        for (let d = 0; d < 4 && node; d++) {
          const cb = node.querySelector('button[role="checkbox"], input[type="checkbox"]');
          if (cb) {
            return cb.getAttribute('aria-checked') === 'true' || cb.getAttribute('data-state') === 'checked' || cb.checked === true;
          }
          node = node.parentElement;
        }
        return true;
      });
      if (!mixChecked) {
        await mixText.click({ force: true }).catch(() => {});
        await page.waitForTimeout(800);
      }
    }
  } catch {}
}

async function openMercadoFarmaCart(page) {
  await closeMercadoFarmaModal(page).catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(200);

  const cartLink = page.locator('a[href="/carrinho"]').first();
  if (await cartLink.isVisible({ timeout: 1500 }).catch(() => false)) {
    await cartLink.click({ timeout: 3000 }).catch(() => {});
    await page.waitForURL(/\/carrinho/, { timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(1200);
  }
  if (!page.url().includes('/carrinho')) {
    await page.goto(`${mercadoFarmaOrigin}/carrinho`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
  }
}

async function openEmsCatalogAz(page) {
  await closeMercadoFarmaModal(page).catch(() => {});
  if (!page.url().includes('/catalogo/categoria/1/produtos')) {
    // Vai direto pela rota oficial (evita travar se o cabecalho estiver fora da viewport!)
    await page.goto(`${mercadoFarmaOrigin}/catalogo/categoria/1/produtos`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1400);
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await uncheckAcripelFilterInCatalog(page);
}

async function addEmsMarcasItems(page, emsItems) {
  await openEmsCatalogAz(page);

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
      const rawEan = (item.ean || '').replace(/\D/g, '') || (/^\d{13}$/.test((item.termo_busca || '').trim()) ? item.termo_busca.trim() : '');
      const firstWord = rawEan.length === 13 ? rawEan : (normalizeText(item.termo_busca).split(' ')[0] || item.termo_busca);
      await searchInp.click();
      await searchInp.fill('');
      await searchInp.fill(firstWord);
      await searchInp.press('Enter');
      await page.waitForTimeout(1100);
      // Mercado Farma pode resetar o filtro Distribuidores apos nova busca -> desmarca Acripel sempre!
      await uncheckAcripelFilterInCatalog(page);

      const candidates = await page.evaluate((wantedQty) => {
        const cartBtns = Array.from(document.querySelectorAll('button')).filter((b) =>
          /R\$\s*[\d.,]+/.test(b.innerText || '')
        );

        const out = [];
        for (let i = 0; i < cartBtns.length; i++) {
          const btn = cartBtns[i];
          const card = btn.closest('div[class*="card" i], div[class*="product" i], article') || btn.parentElement?.parentElement;
          if (!card) continue;
          const text = card.innerText || '';
          const stockMatch = text.match(/(\d+)\s*un\.\s*dispon/i);
          const stock = stockMatch ? Number.parseInt(stockMatch[1], 10) : 0;
          if (stock <= 0) continue;

          const isMixfarma = /MIXFARMA/i.test(text);
          const hasEnoughStock = stock >= wantedQty;
          const distPriority = isMixfarma && hasEnoughStock ? 2 : hasEnoughStock ? 1 : 0;
          const allPrices = [...text.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) =>
            Number.parseFloat(m[1].replace(/\./g, '').replace(',', '.'))
          );
          // Pula o preco riscado "R$ 22,00 (un.)" e pega o preco liquido real (ex: R$ 12,91)
          const price =
            allPrices.length >= 2 && /R\$\s*[\d.]+,\d{2}\s*\(un\.\)/i.test(text)
              ? allPrices[1]
              : allPrices[0] || 999999;

          const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
          const title = (lines.find((l) => l.length > 6 && !/^\d+[.,]\d+%$/.test(l)) || lines[0] || '').slice(0, 120);
          const distributor = isMixfarma ? 'Mixfarma - AL' : /ACRIPEL/i.test(text) ? 'Acripel - AL' : 'Distribuidor';

          out.push({ btnIdx: i, distPriority, price, title, fullText: text, distributor, stock });
        }
        return out;
      }, item.quantidade);

      const bestCard =
        (rawEan.length === 13 &&
          candidates
            .filter((c) => c.fullText.includes(rawEan))
            .sort((a, b) => (b.distPriority !== a.distPriority ? b.distPriority - a.distPriority : a.price - b.price))[0]) ||
        (rawEan.length === 13 &&
          candidates.sort((a, b) => (b.distPriority !== a.distPriority ? b.distPriority - a.distPriority : a.price - b.price))[0]) ||
        candidates
          .map((c) => ({ ...c, hits: scoreMercadoFarmaCandidate(item.termo_busca, `${c.title} ${c.fullText}`) }))
          .filter((c) => c.hits > 0)
          .sort((a, b) => {
            if (b.hits !== a.hits) return b.hits - a.hits;
            if (b.distPriority !== a.distPriority) return b.distPriority - a.distPriority;
            return a.price - b.price;
          })[0];

      if (!bestCard) {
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

  // Abre o Carrinho (/carrinho) para revisar, garantir 100% Mixfarma e deixar pronto para enviar
  await openMercadoFarmaCart(page);

  // PRIORIDADE 100% MIXFARMA - AL: troca todos os itens que cairam em Acripel (ou outra distr.) para Mixfarma - AL
  // sempre que a Mixfarma tiver estoque suficiente!
  const switchedToMixfarma = await forceAllCartItemsToMixfarma(page);
  if (switchedToMixfarma > 0) {
    for (const a of added) {
      if (a.distributor !== 'Mixfarma - AL') {
        a.distributor = 'Mixfarma - AL';
      }
    }
  }

  return { added, pending };
}

/**
 * Percorre os itens do Carrinho no Mercado Farma que estao em Acripel (ou outra distribuidora)
 * e troca 100% deles para "Mixfarma - AL" sempre que houver estoque disponivel na Mixfarma.
 * So mantem Acripel quando o item realmente NAO existir ou estiver sem estoque na Mixfarma.
 */
async function forceAllCartItemsToMixfarma(page) {
  let switchedCount = 0;
  const skippedKeys = new Set();

  for (let attempt = 0; attempt < 30; attempt++) {
    // Encontra o primeiro botao de troca de distribuidora que esteja em Acripel (e ainda nao tentamos)
    const target = await page.evaluate((skippedArr) => {
      const skipped = new Set(skippedArr);
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], [role="combobox"]'));
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const text = (el.innerText || '').trim();
        if (!/Acripel/i.test(text) || !/un\.\s*dispon/i.test(text)) continue;
        // Nao pega item de dropdown ja aberto
        if (/Distribuidor selecionado/i.test(text)) continue;

        const r = el.getBoundingClientRect();
        if (r.width < 80 || r.height < 20) continue;

        const row = el.closest('div[class*="border"], li, article') || el.parentElement?.parentElement;
        const rowText = (row?.innerText || '').trim();
        const eanMatch = rowText.match(/\b(\d{13})\b/);
        const key = eanMatch ? eanMatch[1] : rowText.slice(0, 60);
        if (skipped.has(key)) continue;

        const qtyInp = row?.querySelector('input');
        const qty = qtyInp ? Number.parseInt(qtyInp.value || '1', 10) || 1 : 1;

        el.setAttribute('data-mf-switch-target', '1');
        return { key, qty };
      }
      return null;
    }, [...skippedKeys]);

    if (!target) break;

    const switchBtn = page.locator('[data-mf-switch-target="1"]').first();
    await switchBtn.scrollIntoViewIfNeeded().catch(() => {});
    await switchBtn.click({ force: true }).catch(() => {});
    await page.evaluate(() => {
      document.querySelectorAll('[data-mf-switch-target]').forEach((el) => el.removeAttribute('data-mf-switch-target'));
    }).catch(() => {});
    await page.waitForTimeout(700);

    // Procura a opcao "Mixfarma - AL" dentro do dropdown aberto e verifica se tem estoque suficiente
    const mixClicked = await page.evaluate((wantedQty) => {
      const nodes = Array.from(document.querySelectorAll('button, [role="option"], [role="menuitem"], li, div'));
      const mixOptions = nodes.filter((el) => {
        const t = (el.innerText || '').trim();
        if (!/Mixfarma\s*-\s*AL/i.test(t) || !/un\.\s*dispon/i.test(t)) return false;
        if (t.length > 180) return false;
        // Ignora o proprio botao ja selecionado de outro card (procura o card do popover/dropdown)
        const r = el.getBoundingClientRect();
        return r.width >= 120 && r.height >= 30 && r.height <= 130;
      });

      // Prefere a opcao mais especifica (menor texto) dentro do dropdown aberto (que tambem mostra Acripel perto)
      const inOpenMenu = mixOptions
        .filter((el) => {
          const parentText = (el.parentElement?.innerText || '').trim();
          return /Distribuidor selecionado/i.test(parentText) || /Acripel/i.test(parentText);
        })
        .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);

      const chosen = inOpenMenu[0];
      if (!chosen) return { ok: false, reason: 'no_mixfarma_option' };

      const stockMatch = (chosen.innerText || '').match(/(\d+)\s*un\.\s*dispon/i);
      const stock = stockMatch ? Number.parseInt(stockMatch[1], 10) : 0;
      if (stock < wantedQty) return { ok: false, reason: `low_stock_${stock}` };

      chosen.click();
      return { ok: true, stock };
    }, target.qty);

    if (mixClicked.ok) {
      switchedCount += 1;
      await page.waitForTimeout(1000);
    } else {
      skippedKeys.add(target.key);
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(350);
    }
  }

  return switchedCount;
}

/**
 * Fecha o modal ativo (Catalogo A-Z ou Lista de Combos) clicando no botao "Close" (X) do Radix/shadcn Dialog.
 */
async function closeMercadoFarmaModal(page) {
  const closeBtn = page.locator('button:has-text("Close")').last();
  if (await closeBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await closeBtn.click();
    await page.waitForTimeout(1000);
    return;
  }

  await page.keyboard.press('Escape');
  await page.waitForTimeout(1000);
}

/**
 * Abre "Lista de Combos" em Pedido massivo e mapeia todos os produtos em promocao com
 * preco e quantidade minima (sem adicionar ainda).
 */
async function scanMercadoFarmaCombos(page) {
  let combosBtn = page.locator('button:has-text("Lista de Combos")').first();
  if (!(await combosBtn.isVisible({ timeout: 2000 }).catch(() => false))) {
    await page.goto(`${mercadoFarmaOrigin}/pedido-massivo`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(1500);
    combosBtn = page.locator('button:has-text("Lista de Combos")').first();
    if (!(await combosBtn.isVisible({ timeout: 2500 }).catch(() => false))) {
      return [];
    }
  }

  await combosBtn.click();
  await page.waitForTimeout(2200);

  const dialogAddBtns = page.locator('[role="dialog"]').last().locator('button:has-text("Adicionar")');
  const comboCount = await dialogAddBtns.count();
  const catalog = [];

  for (let cIdx = 0; cIdx < Math.min(comboCount, 6); cIdx++) {
    const addBtns = page.locator('[role="dialog"]').last().locator('button:has-text("Adicionar")');
    if ((await addBtns.count()) <= cIdx) break;

    await addBtns.nth(cIdx).click();
    await page.waitForTimeout(2000);

    const comboData = await page.evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .MuiDialog-paper'));
      const dialog = dialogs[dialogs.length - 1] || document;
      const bodyText = dialog.innerText || '';
      const headerLine =
        bodyText
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 3 && !/^Voltar$/i.test(l) && !/^Close$/i.test(l)) || 'Combo';
      const comboMinMatch = bodyText.match(/Quantidade m[ií]nima do combo\s*\d+\s*\/\s*(\d+)/i);
      const comboMinQty = comboMinMatch ? Number.parseInt(comboMinMatch[1], 10) : 1;

      const inputs = Array.from(dialog.querySelectorAll('input[type="number"], input[type="text"], input:not([type])'))
        .filter((inp) => {
          const ph = inp.getAttribute('placeholder') || '';
          return !/Buscar|Pesquis/i.test(ph);
        });

      const products = [];
      for (let i = 0; i < inputs.length; i++) {
        // Sobe no DOM ate achar o card completo do produto (contem "R$" e apenas 1 input de quantidade)
        let row = inputs[i].parentElement;
        for (let depth = 0; depth < 8 && row && row !== dialog; depth++) {
          const txt = row.innerText || '';
          const inpCount = row.querySelectorAll('input').length;
          if (/R\$\s*[\d.,]+/.test(txt) && txt.length > 20 && inpCount === 1) {
            break;
          }
          if (inpCount > 1) {
            row = null;
            break;
          }
          row = row.parentElement;
        }
        if (!row) continue;

        const text = row.innerText || '';
        const minMatch = text.match(/m[ií]n\.\s*(\d+)\s*un/i);
        const stMatch = text.match(/Pre[cç]o\s*ST:\s*R\$\s*([\d.]+,\d{2})/i);
        const liqMatch = text.match(/Pre[cç]o\s*L[ií]q\.:\s*R\$\s*([\d.]+,\d{2})/i);
        const anyPriceMatch = text.match(/R\$\s*([\d.]+,\d{2})/);
        const rawPrice = (stMatch || liqMatch || anyPriceMatch)?.[1] || '';
        const price = rawPrice ? Number.parseFloat(rawPrice.replace(/\./g, '').replace(',', '.')) : 999999;

        const lines = text
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 3 && !/^R\$/.test(l) && !/^\d+$/.test(l) && !/^[-+]$/.test(l) && !/EAN|Pre[cç]o|Desc|Estoque/i.test(l));
        const title = (lines[0] || '').slice(0, 120);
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
/**
 * Adiciona 1 ou MAIS itens do mesmo Combo de uma unica vez:
 * preenche a quantidade de TODOS os itens daquele combo antes de clicar em "Adicionar ao pedido".
 */
async function addItemsInsideCombo(page, comboIdx, entries) {
  await selectMixfarmaDistributors(page);

  const combosBtn = page.locator('button:has-text("Lista de Combos")').first();
  await combosBtn.waitFor({ state: 'visible', timeout: 8000 });
  await combosBtn.click();
  await page.waitForTimeout(1800);

  const addBtns = page.locator('[role="dialog"]').last().locator('button:has-text("Adicionar")');
  await addBtns.nth(comboIdx).click();
  await page.waitForTimeout(1800);

  const activeDialog = page.locator('[role="dialog"], .MuiDialog-paper').last();
  let anyFilled = false;

  for (const { comboEntry, qty } of entries) {
    const targetInputIdx = await activeDialog.evaluate(
      (dlg, { wantedTitle, fallbackIdx }) => {
        const norm = (s) =>
          (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
        const inputs = Array.from(dlg.querySelectorAll('input[type="number"], input[type="text"], input:not([type])')).filter(
          (inp) => !/Buscar|Pesquis/i.test(inp.getAttribute('placeholder') || '')
        );
        if (!inputs.length) return -1;

        const tNorm = norm(wantedTitle);
        if (tNorm) {
          for (let i = 0; i < inputs.length; i++) {
            let row = inputs[i].parentElement;
            for (let d = 0; d < 8 && row && row !== dlg; d++) {
              const txt = norm(row.innerText || '');
              if (txt.includes(tNorm) && row.querySelectorAll('input').length === 1) {
                return i;
              }
              if (row.querySelectorAll('input').length > 1) break;
              row = row.parentElement;
            }
          }
        }
        return fallbackIdx < inputs.length ? fallbackIdx : 0;
      },
      { wantedTitle: comboEntry.title || '', fallbackIdx: comboEntry.prodIdx ?? 0 }
    );

    if (targetInputIdx < 0) continue;

    const qtyInput = activeDialog
      .locator('input[type="number"], input[type="text"], input:not([type])')
      .nth(targetInputIdx);

    await qtyInput.scrollIntoViewIfNeeded();
    await qtyInput.click();
    await qtyInput.fill('');
    await qtyInput.fill(String(qty));
    await qtyInput.press('Enter').catch(() => {});
    await qtyInput.blur().catch(() => {});
    await page.waitForTimeout(250);

    // Fallback clicando no "+" se o campo continuou em 0
    const curVal = await qtyInput.inputValue().catch(() => '0');
    if (Number.parseInt(curVal || '0', 10) !== qty) {
      await qtyInput.evaluate((inp, targetQty) => {
        const plusBtn = Array.from(inp.parentElement?.querySelectorAll('button') || []).find(
          (b) => (b.innerText || '').trim() === '+'
        );
        if (plusBtn) {
          for (let k = 0; k < targetQty; k++) plusBtn.click();
        }
      }, qty);
      await page.waitForTimeout(500);
    }

    anyFilled = true;
  }

  await page.waitForTimeout(300);

  const addOrderBtn = activeDialog.locator('button:has-text("Adicionar ao pedido")').last();
  if (anyFilled && (await addOrderBtn.isVisible({ timeout: 3000 }).catch(() => false)) && (await addOrderBtn.isEnabled().catch(() => false))) {
    await addOrderBtn.scrollIntoViewIfNeeded();
    await addOrderBtn.click();
    await page.waitForTimeout(1100);
    await closeMercadoFarmaModal(page);
    return true;
  }

  await closeMercadoFarmaModal(page);
  return false;
}

async function addItemInsideCombo(page, comboEntry, qty) {
  return addItemsInsideCombo(page, comboEntry.comboIdx, [{ comboEntry, qty }]);
}

const dailyComboCache = { date: '', entries: [] };

/**
 * Executa o lancamento em RASCUNHO no Mercado Farma (verificando Lista de Combos apenas para EMS MARCAS + MULTILAB).
 */
export async function submitDraftToMercadoFarma(order, mfItems, preloadedCnpjInfo = null) {
  // SEMPRE busca o CNPJ completo do cliente no Nexfar antes de abrir o Mercado Farma (ou usa o ja resolvido em paralelo)
  const cnpjInfo = preloadedCnpjInfo?.cnpj ? preloadedCnpjInfo : await lookupClientCnpjInNexfar(order);
  if (!cnpjInfo?.cnpj) {
    throw new Error(
      `Nao encontrei o CNPJ do cliente "${order.razao_social || ''} ${order.cnpj || ''}" no Nexfar. Verifique o nome/final do CNPJ e tente novamente.`
    );
  }

  const { page } = await openMercadoFarmaSession();
  await selectStoreInMercadoFarma(page, cnpjInfo, order.razao_social);
  await acceptCookiesIfVisible(page);
  await selectMixfarmaDistributors(page);

  // 1. Combos sao SOMENTE para itens EMS MARCAS e mudam por dia.
  // Se o pedido so tiver MULTILAB, nao abre Lista de Combos.
  // Se ja escaneou os combos hoje, usa a memoria do dia sem abrir a tela à toa!
  const hasEmsItems = mfItems.some((i) => /EMS/i.test(i.laboratorio || ''));
  const todayKey = new Date().toISOString().slice(0, 10);
  let comboCatalog = [];

  if (hasEmsItems) {
    const cachedToday = dailyComboCache.date === todayKey ? dailyComboCache.entries : loadDailyCombos(todayKey);
    if (cachedToday !== null) {
      dailyComboCache.date = todayKey;
      dailyComboCache.entries = cachedToday;
      comboCatalog = cachedToday;
    } else {
      try {
        comboCatalog = await scanMercadoFarmaCombos(page);
        if (comboCatalog.length > 0) {
          dailyComboCache.date = todayKey;
          dailyComboCache.entries = comboCatalog;
          saveDailyCombos(todayKey, comboCatalog);
        }
      } catch {}
    }
  }

  const added = [];
  const pending = [];
  const comboDecisions = [];
  const remainingItems = [];
  const readyCombosByIdx = new Map();

  for (const item of mfItems) {
    if (item.ambiguo || !item.quantidade || item.quantidade <= 0) {
      pending.push({ item, reason: item.motivo_duvida || 'Quantidade invalida' });
      continue;
    }

    const isEmsItem = /EMS/i.test(item.laboratorio || '');
    const matchingCombos = isEmsItem
      ? comboCatalog
          .map((c) => ({ ...c, hits: scoreMercadoFarmaCandidate(item.termo_busca, c.title) }))
          .filter((c) => c.hits > 0)
          .sort((a, b) => (b.hits !== a.hits ? b.hits - a.hits : a.price - b.price))
      : [];

    const bestCombo = matchingCombos[0];
    if (bestCombo) {
      if (item.quantidade >= bestCombo.minQty) {
        // Agrupa todos os itens que pertencem ao MESMO combo para preencher todos antes de clicar em "Adicionar ao pedido"
        if (!readyCombosByIdx.has(bestCombo.comboIdx)) {
          readyCombosByIdx.set(bestCombo.comboIdx, []);
        }
        readyCombosByIdx.get(bestCombo.comboIdx).push({ item, comboEntry: bestCombo, qty: item.quantidade });
        continue;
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

  // Lanca cada combo agrupado (preenchendo TODOS os itens daquele combo de uma vez!)
  for (const [comboIdx, group] of readyCombosByIdx.entries()) {
    const ok = await addItemsInsideCombo(page, comboIdx, group);
    if (ok) {
      for (const g of group) {
        added.push({
          item: g.item,
          matchedTitle: `${g.comboEntry.title} (COMBO: ${g.comboEntry.comboName})`,
          price: g.comboEntry.price,
          distributor: 'Mixfarma - AL',
        });
      }
    } else {
      for (const g of group) {
        remainingItems.push(g.item);
      }
    }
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
  const { page, reauthenticated } = await openMercadoFarmaSession();
  if (reauthenticated || new URL(page.url()).pathname === '/selecionar-loja') {
    throw new Error('Entrei novamente no Mercado Farma. Abra o pedido de novo para conferir a loja e aplicar a escolha do combo.');
  }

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
  const { page, reauthenticated } = await openMercadoFarmaSession();
  if (reauthenticated || new URL(page.url()).pathname === '/selecionar-loja') {
    throw new Error('Entrei novamente no Mercado Farma. Confira a loja e o carrinho e abra o pedido de novo antes de confirmar o envio.');
  }

  let openSendBtn = page
    .locator('button:has-text("Enviar pedido"), button:has-text("Finalizar pedido"), button:has-text("Concluir pedido")')
    .first();
  const alreadyVisibleEnabled =
    (await openSendBtn.isVisible({ timeout: 1500 }).catch(() => false)) &&
    (await openSendBtn.isEnabled().catch(() => false));

  if (!alreadyVisibleEnabled) {
    // Vai direto para /carrinho (via link a[href="/carrinho"] ou URL direta)
    await openMercadoFarmaCart(page);
    await forceAllCartItemsToMixfarma(page).catch(() => {});
  }

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(500);

  openSendBtn = page
    .locator('button:has-text("Enviar pedido"), button:has-text("Finalizar pedido"), button:has-text("Concluir pedido")')
    .first();
  await openSendBtn.waitFor({ state: 'visible', timeout: 8000 });
  await openSendBtn.click();
  await page.waitForTimeout(1500);

  // Fluxo 1 (Multilab / Pedido massivo): painel "Informacoes de pagamento" com checkbox "O pedido nao tem ordem de compra"
  const noPoLabel = page
    .locator('label:has-text("O pedido não tem ordem de compra"), label:has-text("O pedido nao tem ordem de compra")')
    .first();

  if (await noPoLabel.isVisible({ timeout: 2500 }).catch(() => false)) {
    const cb = noPoLabel.locator('input[type="checkbox"]').first();
    const isChecked = (await cb.count()) > 0 ? await cb.isChecked() : false;
    if (!isChecked) {
      await noPoLabel.click();
      await page.waitForTimeout(600);
    }

    const finalSendBtn = page.locator('button:has-text("Enviar pedido"), button:has-text("Confirmar pedido")').last();
    if (await finalSendBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await finalSendBtn.click();
      await page.waitForTimeout(2500);
    }
  }

  // Fluxo 2 (EMS Marcas / Carrinho): abre o painel lateral "Finalizar pedido" com o botao azul "Confirmar pedido"!
  const confirmOrderBtn = page.locator('button:has-text("Confirmar pedido")').last();
  if (await confirmOrderBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await confirmOrderBtn.scrollIntoViewIfNeeded().catch(() => {});
    await confirmOrderBtn.click();
    await page.waitForTimeout(2500);

    // Se apos clicar em Confirmar pedido ainda aparecer o checkbox de ordem de compra, marca e confirma
    if (await noPoLabel.isVisible({ timeout: 1500 }).catch(() => false)) {
      const cb = noPoLabel.locator('input[type="checkbox"]').first();
      const isChecked = (await cb.count()) > 0 ? await cb.isChecked() : false;
      if (!isChecked) {
        await noPoLabel.click();
        await page.waitForTimeout(500);
      }
      const btn2 = page.locator('button:has-text("Confirmar pedido"), button:has-text("Enviar pedido")').last();
      if (await btn2.isVisible({ timeout: 2000 }).catch(() => false)) {
        await btn2.click();
        await page.waitForTimeout(2500);
      }
    }
  }

  // Trava de seguranca: se o botao "Confirmar pedido" ainda estiver visivel na tela, avisa que NAO confirmou!
  if (await confirmOrderBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
    throw new Error('Cliquei em "Confirmar pedido" mas o painel "Finalizar pedido" continuou aberto. Confira no Chrome!');
  }

  return {
    message: '✅ Pedido ENVIADO e CONFIRMADO com sucesso no Mercado Farma!',
  };
}

/**
 * Remove 1 item especifico do carrinho aberto no Mercado Farma (/carrinho).
 */
export async function removeItemFromMercadoFarmaCart(termo) {
  const { page, reauthenticated } = await openMercadoFarmaSession();
  if (reauthenticated || new URL(page.url()).pathname === '/selecionar-loja') {
    throw new Error('Nenhuma loja aberta no Mercado Farma. Selecione uma loja primeiro.');
  }

  await openMercadoFarmaCart(page);

  const targetNorm = normalizeText(termo);
  const rawDigits = (termo || '').replace(/\D/g, '');

  const found = await page.evaluate(
    ({ normTarget, digits }) => {
      const norm = (s) =>
        (s || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toUpperCase()
          .replace(/[^A-Z0-9\s]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

      const tokens = normTarget.split(' ').filter((t) => t.length >= 2);
      // Cada linha de produto no carrinho tem um input de quantidade e um botao de lixeira vermelho na direita
      const inputs = Array.from(document.querySelectorAll('input'));
      let best = null;

      for (const inp of inputs) {
        if (inp.closest('header, nav')) continue;
        const row = inp.closest('div[class*="border"], li, article') || inp.parentElement?.parentElement?.parentElement;
        if (!row) continue;
        const rowText = (row.innerText || '').trim();
        if (!rowText || rowText.length > 600) continue;

        const rowNorm = norm(rowText);
        const hits =
          digits.length === 13 && rowText.includes(digits)
            ? 100
            : tokens.filter((t) => rowNorm.includes(t)).length;
        if (hits <= 0) continue;

        // Procura o botao de lixeira (ultimo botao da linha com svg ou icone vermelho)
        const rowBtns = Array.from(row.querySelectorAll('button')).filter((b) => {
          const t = (b.innerText || '').trim();
          return !t && b.querySelector('svg');
        });
        const trashBtn = rowBtns[rowBtns.length - 1];
        if (!trashBtn) continue;

        const lines = rowText.split('\n').map((l) => l.trim()).filter(Boolean);
        const title =
          lines.find((l) => l.length > 6 && !/^(Mais prazo|EMS Marcas|Multilab|\d+[.,]\d+%)$/i.test(l)) ||
          lines[0] ||
          termo;

        if (!best || hits > best.hits) {
          best = { hits, title, trashBtn };
        }
      }

      if (!best) return null;
      best.trashBtn.setAttribute('data-mf-trash-target', '1');
      return { title: best.title };
    },
    { normTarget: targetNorm, digits: rawDigits }
  );

  if (!found) {
    return {
      removed: false,
      message: `⚠️ Nao encontrei "${termo}" no carrinho do Mercado Farma.`,
    };
  }

  const trashLoc = page.locator('[data-mf-trash-target="1"]').first();
  await trashLoc.scrollIntoViewIfNeeded().catch(() => {});
  await trashLoc.click({ force: true });
  await page.evaluate(() => {
    document.querySelectorAll('[data-mf-trash-target]').forEach((el) => el.removeAttribute('data-mf-trash-target'));
  }).catch(() => {});
  await page.waitForTimeout(800);

  // Confirma modal se aparecer ("Remover", "Confirmar", "Sim")
  const confirmBtn = page
    .locator('[role="dialog"] button:has-text("Remover"), [role="dialog"] button:has-text("Confirmar"), [role="dialog"] button:has-text("Sim")')
    .last();
  if (await confirmBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
    await confirmBtn.click().catch(() => {});
    await page.waitForTimeout(800);
  }

  return {
    removed: true,
    message: `🗑️ Item removido do carrinho do Mercado Farma: ${found.title}`,
  };
}

/**
 * Limpa TODOS os itens do carrinho aberto no Mercado Farma (/carrinho).
 */
export async function clearMercadoFarmaCart() {
  const { page, reauthenticated } = await openMercadoFarmaSession();
  if (reauthenticated || new URL(page.url()).pathname === '/selecionar-loja') {
    throw new Error('Nenhuma loja aberta no Mercado Farma. Selecione uma loja primeiro.');
  }

  await openMercadoFarmaCart(page);

  // 1. Se existir botao direto de "Limpar carrinho" / "Esvaziar carrinho"
  const clearAllBtn = page
    .locator('button:has-text("Limpar carrinho"), button:has-text("Esvaziar carrinho"), button:has-text("Remover todos")')
    .first();
  if (await clearAllBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
    await clearAllBtn.click({ force: true });
    await page.waitForTimeout(700);
    const confirmBtn = page
      .locator('[role="dialog"] button:has-text("Limpar"), [role="dialog"] button:has-text("Remover"), [role="dialog"] button:has-text("Confirmar"), [role="dialog"] button:has-text("Sim")')
      .last();
    if (await confirmBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
      await confirmBtn.click().catch(() => {});
      await page.waitForTimeout(1200);
    }
    return {
      removedCount: -1,
      message: '🧹 Carrinho do Mercado Farma limpo com sucesso!',
    };
  }

  // 2. Caso contrario, clica na lixeira vermelha de cada item ate esvaziar tudo
  let removedCount = 0;
  for (let i = 0; i < 60; i++) {
    const hasTrash = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      for (const inp of inputs) {
        if (inp.closest('header, nav')) continue;
        const row = inp.closest('div[class*="border"], li, article') || inp.parentElement?.parentElement?.parentElement;
        if (!row) continue;
        const rowBtns = Array.from(row.querySelectorAll('button')).filter((b) => {
          const t = (b.innerText || '').trim();
          return !t && b.querySelector('svg');
        });
        const trashBtn = rowBtns[rowBtns.length - 1];
        if (trashBtn) {
          trashBtn.setAttribute('data-mf-trash-next', '1');
          return true;
        }
      }
      return false;
    });

    if (!hasTrash) break;

    const btn = page.locator('[data-mf-trash-next="1"]').first();
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click({ force: true }).catch(() => {});
    await page.evaluate(() => {
      document.querySelectorAll('[data-mf-trash-next]').forEach((el) => el.removeAttribute('data-mf-trash-next'));
    }).catch(() => {});
    await page.waitForTimeout(650);

    const confirmBtn = page
      .locator('[role="dialog"] button:has-text("Remover"), [role="dialog"] button:has-text("Confirmar"), [role="dialog"] button:has-text("Sim")')
      .last();
    if (await confirmBtn.isVisible({ timeout: 600 }).catch(() => false)) {
      await confirmBtn.click().catch(() => {});
      await page.waitForTimeout(600);
    }

    removedCount += 1;
  }

  if (removedCount === 0) {
    return {
      removedCount: 0,
      message: '✅ O carrinho do Mercado Farma já estava vazio!',
    };
  }

  return {
    removedCount,
    message: `🧹 Carrinho do Mercado Farma limpo! (${removedCount} item(ns) removido(s))`,
  };
}

let santaAnitaCnpjCache = null;

/**
 * Consulta somente leitura de precos e combos/promocoes no Mercado Farma (EMS MARCAS ou MULTILAB)
 * para o comando /preco (nao adiciona nada ao carrinho!).
 * Se nenhuma loja estiver personificada, usa automaticamente o CNPJ da Farmacia SANTA ANITA.
 */
export async function checkItemPriceInMercadoFarma(item) {
  const { page } = await openMercadoFarmaSession();
  if (new URL(page.url()).pathname === '/selecionar-loja') {
    if (!santaAnitaCnpjCache?.cnpj) {
      santaAnitaCnpjCache = await lookupClientCnpjInNexfar({ razao_social: 'SANTA ANITA', cnpj: '' });
    }
    await selectStoreInMercadoFarma(page, santaAnitaCnpjCache, 'SANTA ANITA');
  }

  const isMultilab = /MULTILAB/i.test(item.laboratorio || '');
  const rawEan =
    (item.ean || '').replace(/\D/g, '') ||
    (/^\d{13}$/.test((item.termo_busca || '').trim()) ? item.termo_busca.trim() : '');
  const searchTerm =
    rawEan.length === 13
      ? rawEan
      : normalizeText(item.termo_busca).split(' ')[0] || item.termo_busca;

  const fmt = (v) =>
    Number.isFinite(v) && v < 999999 ? `R$ ${v.toFixed(2).replace('.', ',')}` : 'N/D';

  // 1. Para EMS MARCAS, verifica tambem combos/promocoes do dia (cache diario instantaneo)
  let matchingCombos = [];
  if (!isMultilab) {
    try {
      const todayKey = new Date().toISOString().slice(0, 10);
      let comboCatalog =
        dailyComboCache.date === todayKey ? dailyComboCache.entries : loadDailyCombos(todayKey);
      if (!comboCatalog) {
        comboCatalog = await scanMercadoFarmaCombos(page);
        if (comboCatalog.length > 0) {
          dailyComboCache.date = todayKey;
          dailyComboCache.entries = comboCatalog;
          saveDailyCombos(todayKey, comboCatalog);
        }
      } else {
        dailyComboCache.date = todayKey;
        dailyComboCache.entries = comboCatalog;
      }

      matchingCombos = (comboCatalog || [])
        .map((e) => ({
          ...e,
          hits: scoreMercadoFarmaCandidate(item.termo_busca, e.title),
        }))
        .filter((e) => e.hits > 0)
        .sort((a, b) => (b.hits !== a.hits ? b.hits - a.hits : a.price - b.price))
        .slice(0, 4);
    } catch {}
  }

  // 2. Consulta preco normal no Catalogo A a Z (EMS MARCAS) ou Catalogo A-Z (MULTILAB)
  let results = [];
  if (isMultilab) {
    await selectMixfarmaDistributors(page);
    const catalogBtn = page.locator('button:has-text("Catálogo A-Z")').first();
    await catalogBtn.waitFor({ state: 'visible', timeout: 10000 });
    await catalogBtn.click();
    await page.waitForTimeout(1400);

    const searchInp = page.locator('input[placeholder*="Buscar por nome ou EAN"]').first();
    await searchInp.waitFor({ state: 'visible', timeout: 8000 });
    await searchInp.click();
    await searchInp.fill(searchTerm);
    await searchInp.press('Enter');
    await page.waitForTimeout(1200);

    results = await page.evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .MuiDialog-paper'));
      const dialog = dialogs[dialogs.length - 1] || document;
      const cartBtns = Array.from(dialog.querySelectorAll('button')).filter((b) =>
        /R\$\s*[\d.,]+/.test(b.innerText || '')
      );
      const out = [];
      for (const btn of cartBtns) {
        const card =
          btn.closest('div[class*="card" i], div[class*="product" i], article') ||
          btn.parentElement?.parentElement;
        if (!card) continue;
        const text = card.innerText || '';
        const stockMatch = text.match(/(\d+)\s*un\.\s*dispon/i);
        const allPrices = [...text.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) =>
          Number.parseFloat(m[1].replace(/\./g, '').replace(',', '.'))
        );
        const price =
          allPrices.length >= 2 && /R\$\s*[\d.]+,\d{2}\s*\(un\.\)/i.test(text)
            ? allPrices[1]
            : allPrices[0] || 999999;
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const title = (lines.find((l) => l.length > 6 && !/^\d+[.,]\d+%$/.test(l)) || lines[0] || '').slice(0, 120);
        out.push({
          title,
          price,
          stock: stockMatch ? Number.parseInt(stockMatch[1], 10) : null,
          distributor: 'Mixfarma - AL',
          fullText: text,
        });
      }
      return out;
    });

    await closeMercadoFarmaModal(page).catch(() => {});
  } else {
    await openEmsCatalogAz(page);

    const searchInp = page
      .locator('input[placeholder*="Pesquise um produto"], input[placeholder*="EMS Marcas"]')
      .first();
    await searchInp.waitFor({ state: 'visible', timeout: 10000 });
    await searchInp.click();
    await searchInp.fill(searchTerm);
    await searchInp.press('Enter');
    await page.waitForTimeout(1100);
    await uncheckAcripelFilterInCatalog(page);

    results = await page.evaluate(() => {
      const cartBtns = Array.from(document.querySelectorAll('button')).filter((b) =>
        /R\$\s*[\d.,]+/.test(b.innerText || '')
      );
      const out = [];
      for (const btn of cartBtns) {
        const card =
          btn.closest('div[class*="card" i], div[class*="product" i], article') ||
          btn.parentElement?.parentElement;
        if (!card) continue;
        const text = card.innerText || '';
        const stockMatch = text.match(/(\d+)\s*un\.\s*dispon/i);
        const allPrices = [...text.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) =>
          Number.parseFloat(m[1].replace(/\./g, '').replace(',', '.'))
        );
        const price =
          allPrices.length >= 2 && /R\$\s*[\d.]+,\d{2}\s*\(un\.\)/i.test(text)
            ? allPrices[1]
            : allPrices[0] || 999999;
        const isMixfarma = /MIXFARMA\s*-\s*AL/i.test(text);
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const title = (lines.find((l) => l.length > 6 && !/^\d+[.,]\d+%$/.test(l)) || lines[0] || '').slice(0, 120);
        out.push({
          title,
          price,
          stock: stockMatch ? Number.parseInt(stockMatch[1], 10) : null,
          distributor: isMixfarma ? 'Mixfarma - AL' : 'Outra distr.',
          isMixfarma,
          fullText: text,
        });
      }
      return out;
    });
  }

  // Filtra e ordena os resultados (priorizando Mixfarma - AL e maior aderencia)
  const scored = results
    .map((r) => ({
      ...r,
      hits:
        rawEan.length === 13 && r.fullText.includes(rawEan)
          ? 100
          : scoreMercadoFarmaCandidate(item.termo_busca, `${r.title} ${r.fullText}`),
    }))
    .filter((r) => r.hits > 0 || results.length <= 5)
    .sort((a, b) => {
      if (Boolean(b.isMixfarma) !== Boolean(a.isMixfarma)) return b.isMixfarma ? 1 : -1;
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.price - b.price;
    });

  // Deduplica por titulo + distribuidora
  const seen = new Set();
  const topNormal = [];
  for (const r of scored) {
    const key = `${r.title}|${r.distributor}`;
    if (seen.has(key)) continue;
    seen.add(key);
    topNormal.push(r);
    if (topNormal.length >= 5) break;
  }

  if (topNormal.length === 0 && matchingCombos.length === 0) {
    return {
      message: `⚠️ Nao encontrei "${item.termo_busca}" disponivel no Mercado Farma (${isMultilab ? 'MULTILAB' : 'EMS MARCAS'}).`,
    };
  }

  const lines = [
    `🌐 PREÇOS NO MERCADO FARMA (${isMultilab ? 'MULTILAB' : 'EMS MARCAS'}) — ${item.termo_busca}`,
    '',
  ];

  if (topNormal.length > 0) {
    lines.push('📋 Preço normal (Catálogo A-Z):');
    topNormal.forEach((r, idx) => {
      const estTxt = r.stock != null ? ` | EST: ${r.stock} un` : '';
      lines.push(`${idx + 1}. ${r.title} [${r.distributor}] — ${fmt(r.price)}${estTxt}`);
    });
  }

  if (matchingCombos.length > 0) {
    lines.push('');
    lines.push('🎁 COMBOS / PROMOÇÕES ENCONTRADOS:');
    matchingCombos.forEach((c, idx) => {
      lines.push(
        `${idx + 1}. ${c.title} — ${fmt(c.price)}/un (mín: ${c.minQty} un | Combo: ${c.comboName})`
      );
    });
    lines.push('');
    lines.push('💬 Quer aproveitar algum desses combos/promoções no próximo pedido?');
  }

  return { message: lines.join('\n') };
}
