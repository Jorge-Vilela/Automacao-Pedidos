import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.resolve(__dirname, 'nexfarCatalog.json');

let cachedItems = null;
let cachedWordFreq = null;
let cachedWordList = null;

function norm(s) {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/(\d)\.(\d{3})\b/g, '$1$2')
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLabGroupSuffix(rawLab) {
  return String(rawLab || '').replace(/\s*-\s*GRUPO\b.*$/i, '').trim();
}

function matchesLabName(candidateLab, requestedLab) {
  const req = norm(stripLabGroupSuffix(requestedLab));
  if (!req) return true;
  const primary = norm(stripLabGroupSuffix(candidateLab));
  if (!primary) return false;
  if (req.length <= 4) {
    return new RegExp(`\\b${req}\\b`).test(primary);
  }
  return primary.includes(req);
}

function getCatalogItems() {
  if (cachedItems !== null) return cachedItems;
  try {
    const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
    cachedItems = Array.isArray(raw?.items) ? raw.items : [];
  } catch {
    cachedItems = [];
  }
  return cachedItems;
}

function getCatalogWordIndex() {
  if (cachedWordFreq && cachedWordList) {
    return { wordFreq: cachedWordFreq, wordList: cachedWordList };
  }
  const items = getCatalogItems();
  const freq = new Map();
  for (const it of items) {
    const baseName = String(it.nome || '').split(' - ')[0];
    const tokens = norm(baseName).split(' ');
    for (const t of tokens) {
      if (t.length >= 5 && /^[A-Z]+$/.test(t)) {
        freq.set(t, (freq.get(t) || 0) + 1);
      }
    }
  }
  cachedWordFreq = freq;
  cachedWordList = Array.from(freq.keys());
  return { wordFreq: cachedWordFreq, wordList: cachedWordList };
}

function levenshtein(a, b, maxDist = 2) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

const FUZZY_SKIP_WORDS = new Set([
  'CREME', 'POMADA', 'COMPRIMIDO', 'COMPRIMIDOS', 'CAPSULA', 'CAPSULAS', 'GOTAS', 'XAROPE',
  'SOLUCAO', 'SUSPENSAO', 'SPRAY', 'INJETAVEL', 'AMPOLA', 'AMPOLAS', 'ADULTO', 'INFANTIL',
  'PEDIATRICO', 'GENERICO', 'GENERICA', 'SIMILAR', 'CAIXA', 'CAIXAS', 'DISPLAY', 'HOSPITALAR',
  'CARTELA', 'SABOR', 'MENTA', 'MORANGO', 'LIMAO', 'LARANJA', 'ABACAXI', 'TUTTI', 'FRUTTI',
  'CAPILAR', 'TOPICA', 'TOPICO', 'VAGINAL', 'OFTALMICO', 'NASAL', 'NOITE', 'UNIDADES',
  'PASTILHA', 'PASTILHAS', 'SACHE', 'SACHES', 'COLIRIO', 'ELIXIR', 'LUBRIFICADO', 'PRESERVATIVO',
  'SULFATO', 'SULFOMATO', 'CLORIDRATO', 'MALEATO', 'DIPROPIONATO', 'VALERATO', 'FOSFATO',
  'BESILATO', 'SUCCINATO', 'SODICA', 'SODICO', 'POTASSICO', 'MONOIDRATADA', 'ACETATO',
]);

/**
 * Corrige automaticamente erros de digitacao em nomes de medicamentos usando o catalogo oficial do Nexfar
 * (ex: "HISSONGEX C/12 COMP" -> "HISCONGEX C/12 COMP").
 */
export function correctProductNameFromCatalog(termoBusca) {
  if (!termoBusca || typeof termoBusca !== 'string') return termoBusca;
  const { wordFreq, wordList } = getCatalogWordIndex();
  if (!wordList.length) return termoBusca;

  const parts = termoBusca.split(/(\s+|\+)/);
  let changed = false;

  const fixed = parts.map((part) => {
    const clean = part
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    if (!/^[A-Z]{6,}$/.test(clean)) return part;
    if (FUZZY_SKIP_WORDS.has(clean)) return part;
    if (wordFreq.has(clean)) return part;
    // Se ja e prefixo exato de alguma palavra do catalogo (ex: "BETAMET", "AMOXICIL"), nao mexe
    if (wordList.some((w) => w.startsWith(clean))) return part;

    const maxDist = clean.length >= 8 ? 2 : 1;
    let bestWord = null;
    let bestDist = maxDist + 1;
    let bestFreq = 0;

    for (const cand of wordList) {
      if (cand[0] !== clean[0]) continue;
      if (Math.abs(cand.length - clean.length) > maxDist) continue;
      const d = levenshtein(clean, cand, maxDist);
      if (d <= maxDist) {
        const f = wordFreq.get(cand) || 0;
        if (d < bestDist || (d === bestDist && f > bestFreq)) {
          bestDist = d;
          bestWord = cand;
          bestFreq = f;
        }
      }
    }

    if (bestWord) {
      changed = true;
      return bestWord;
    }
    return part;
  });

  return changed ? fixed.join('') : termoBusca;
}

/**
 * Retorna todos os preservativos Rilex C/3 do catalogo oficial do Nexfar
 * (usado quando o cliente pede "preservativo todos" / "todos os preservativos").
 */
export function getAllRilexCondoms() {
  const items = getCatalogItems();
  return items
    .filter((it) => {
      const n = norm(it.nome);
      return (
        n.startsWith('PRESERVATIVO RILEX ') &&
        /\bC\s+3\s+(?:UND|UNID)\b/.test(n) &&
        !n.includes('SACHES')
      );
    })
    .map((it) => ({
      ean: it.ean,
      nome: it.nome,
      lab: it.lab || 'RILEX',
    }));
}

/**
 * Consulta o catalogo local do Nexfar (5.900+ itens) em <1ms para descobrir
 * como o produto esta realmente cadastrado no Nexfar (nome exato ou EAN).
 * - Se casar com 1 SKU unico (ou 1 SKU do laboratorio pedido), retorna o EAN exato.
 * - Se casar com varios laboratorios do mesmo generico (ex: naratriptana c/4),
 *   retorna o termo cadastrado exato (sem laboratorio) para o Nexfar mostrar todos e pegar o mais barato!
 */
export function resolveFromNexfarCatalog(termoBusca, { ehPrincipioAtivo = false, laboratorio = '' } = {}) {
  const items = getCatalogItems();
  if (!items.length || !termoBusca) return [];

  const qNorm = norm(termoBusca);
  const words = qNorm
    .split(' ')
    .filter((w) => w.length >= 2 && !['DE', 'DA', 'DO', 'COM', 'PARA', 'C', 'MG', 'ML', 'MCG', 'UN', 'CX'].includes(w));
  if (!words.length) return [];

  const dosageNums = [...qNorm.matchAll(/\b(\d+)\s*(MG|ML|MCG|G|UI)\b/g)].map((m) => m[1]);
  if (/\b(FLAVONID|VENAFLON|DIOSMINA)\b/.test(qNorm)) {
    for (let i = 0; i < dosageNums.length; i++) {
      if (dosageNums[i] === '500') dosageNums[i] = '450';
      if (dosageNums[i] === '1000') dosageNums[i] = '900';
    }
  }
  const packMatch = termoBusca.match(/\bC\s*\/\s*(\d{1,3})\b/i) || qNorm.match(/\b(?:C|COM)\s+(\d{1,3})\b/);
  let packNum = packMatch ? packMatch[1] : null;
  if (/\bCIPROFLOXACIN[OA]?\b/.test(qNorm) && !/\b(OFT|COLIRIO|GTS|GOTAS|POMADA|OTOLOGIC)\b/.test(qNorm)) {
    if (dosageNums.length === 0) dosageNums.push('500');
    if (!packNum) packNum = '14';
  }
  const labNorm = norm(laboratorio);

  const wantGts = /\b(GTS|GOTA|GOTAS)\b/.test(qNorm);
  const wantXrp = /\b(XRP|XPE|XAROPE|LIQ|SOL|SUSP)\b/.test(qNorm);
  const wantCp = /\b(CP|COMP|COMPRIMIDO|COMPRIMIDOS|CPRS|CAP|CAPS)\b/.test(qNorm);
  const wantCreme = /\b(CREME|CR)\b/.test(qNorm);
  const wantPomada = /\b(POMADA|POM)\b/.test(qNorm);
  const wantGel = /\bGEL\b/.test(qNorm);
  const wantInj = /\b(INJ|INJETAVEL|AMP|AMPOLA)\b/.test(qNorm);
  const wantColirio = /\b(COL|COLIRIO|OFT|OFTALMICO)\b/.test(qNorm);

  const formSkip = new Set([
    'GTS', 'GOTA', 'GOTAS', 'XRP', 'XPE', 'XAROPE', 'CP', 'CPRS', 'COMP', 'CAPS',
    'CREME', 'CR', 'POMADA', 'POM', 'GEL', 'INJ', 'INJETAVEL', 'AMP', 'AMPOLA', 'GEN', 'GENERICO', 'SIMILAR',
    'COL', 'COLIRIO', 'OFT', 'OFTALMICO', 'OFTALMOLOGICO', 'SOL', 'SUSP',
    'PASTILHA', 'PASTILHAS', 'PAST', 'SPRAY', 'FLACONETE', 'FLACONETES', 'BILHOES', 'BILHAO',
    'ENANTATO', 'ENAN', 'VALERATO', 'VAL', 'ACETOFENIDA', 'CLORIDRATO', 'CLOR',
    'MALEATO', 'MAL', 'SULFATO', 'SULFOMATO', 'SULFAT', 'SULF', 'DIPROPIONATO', 'DIPRO', 'DIPR', 'FOSFATO',
  ]);
  const mainWords = words.filter((w) => !/^\d+$/.test(w) && !formSkip.has(w));
  if (!mainWords.length) return [];

  const isCombo = termoBusca.includes('+');
  let candidates = items.filter((it) => {
    const titleNorm = norm(it.nome);
    // Todos os termos principais precisam bater (4 letras em associacoes com "+", 7 em palavras longas)
    const prefLen = isCombo ? 4 : 7;
    for (const mw of mainWords) {
      const pref = mw.length >= prefLen ? mw.slice(0, prefLen) : mw;
      if (!titleNorm.includes(pref)) return false;
    }
    for (const d of dosageNums) {
      if (!new RegExp(`\\b${d}\\b`).test(titleNorm)) return false;
    }
    if (packNum) {
      const packRx = new RegExp(`(?:\\bC\\s+${packNum}\\b|\\bCOM\\s+${packNum}\\b|\\b${packNum}\\s*(?:CPRS|CPR|CP|COMP|CAP|CAPS)\\b)`);
      if (!packRx.test(titleNorm)) return false;
    }
    if (
      wantGts &&
      !/\b(GTS|GOTA|GOTAS)\b/.test(titleNorm) &&
      !(/\b(SOL\s*ORAL|SOL|SUSP)\b/.test(titleNorm) && /\b(10|15|20|30)\s*ML\b/.test(titleNorm)) &&
      !(/\b(10|15|20|30)\s*ML\b/.test(titleNorm) && !/\b(XRP|XPE|XAROPE|AMP|AMPOLA|INJ|SPRAY|CREME|POMADA)\b/.test(titleNorm))
    ) return false;
    if (wantXrp && !/\b(XRP|XPE|XAROPE|SOL|SUSP|ML|LIQ)\b/.test(titleNorm)) return false;
    if (wantCp && (!/\b(CPRS|CPR|COMP|CAP|CAPS|DRG)\b/.test(titleNorm) || /\b(GTS|GOTAS|XRP|XPE|CREME)\b/.test(titleNorm))) return false;
    if (wantCreme && (!/\b(CREME|CR)\b/.test(titleNorm) || /\b(POMADA|POM|GEL)\b/.test(titleNorm))) return false;
    if (wantPomada && (!/\b(POMADA|POM)\b/.test(titleNorm) || /\b(CREME|CR|GEL)\b/.test(titleNorm))) return false;
    if (wantGel && (!/\bGEL\b/.test(titleNorm) || /\b(CREME|CR|POMADA|POM)\b/.test(titleNorm))) return false;
    if (wantInj && !/\b(INJ|AMP|AMPOLA|SERINGA|ML)\b/.test(titleNorm)) return false;
    if (wantColirio && !/\b(OFT|COLIRIO|SOL\s*OFT|5\s*ML|10\s*ML|15\s*ML)\b/.test(titleNorm)) return false;
    return true;
  });

  if (!candidates.length) return [];

  if (!isCombo) {
    const nonCombo = candidates.filter((c) => !c.nome.includes('+'));
    if (nonCombo.length) candidates = nonCombo;
  }

  if (ehPrincipioAtivo) {
    const gen = candidates.filter((c) => norm(c.categoria).includes('GENERICO'));
    if (gen.length) {
      candidates = gen;
    } else {
      // Controlados genericos (ex: DESVENLAFAXINA) nao tem " - " no titulo, diferente de marcas (ex: "AFAX ... - SUCCINATO DE DESVENLAFAXINA")
      const nonBrand = candidates.filter((c) => !norm(c.categoria).includes('SIMILAR') && !c.nome.includes(' - '));
      if (nonBrand.length) candidates = nonBrand;
    }
  }

  if (labNorm) {
    const byLab = candidates.filter((c) => matchesLabName(c.lab, laboratorio));
    if (byLab.length) candidates = byLab;
  }

  // 1 SKU exato encontrado -> pesquisa direto pelo EAN!
  if (candidates.length === 1 && candidates[0].ean && candidates[0].ean.length === 13) {
    return [candidates[0].ean, candidates[0].nome];
  }

  // Varios laboratorios do mesmo produto -> extrai o nome cadastrado comum (ex: "CLOR DE NARATRIPTANA 2,5MG C/4")
  const sampleName = candidates[0].nome;
  const cleanSearch = sampleName
    .replace(/\s+-\s+.*$/, '')
    .split(/\s+/)
    .slice(0, 5)
    .join(' ')
    .trim();

  return cleanSearch ? [cleanSearch] : [];
}

/**
 * Resolve o EAN exato de 13 digitos para um item de um laboratorio especifico
 * (usado na importacao rapida via CSV quando o pedido tem "SO NEO", "SO EMS", etc.).
 */
export function resolveExactEanForLab(termoBusca, laboratorio, { ehPrincipioAtivo = false } = {}) {
  const items = getCatalogItems();
  if (!items.length || !termoBusca) return null;

  termoBusca = correctProductNameFromCatalog(termoBusca);
  const qNorm = norm(termoBusca);
  const labNorm = norm(laboratorio);

  // Apelidos especiais (ex: gen decongex / mal de brofen -> BRONFENIRAMINA + FENILEFRINA)
  const isDecongex =
    qNorm.includes('DECONGEX') ||
    /\b(BRONF|BROMF|BROFEN|BRONFENIRAMINA|BROMFENIRAMINA)\b/.test(qNorm);
  const isNeogermina = qNorm.includes('NEOGERMINA');
  const isNeopiridin = qNorm.includes('NEOPIRIDIN');
  const isDiprospan =
    qNorm.includes('DIPROSPAN') ||
    (qNorm.includes('BETAMETASONA') &&
      qNorm.includes('DIPROPIONATO') &&
      !qNorm.includes('CETOCONAZOL') &&
      !qNorm.includes('NEOMICIN') &&
      !qNorm.includes('GENTAMICIN') &&
      !qNorm.includes('SALICIL') &&
      !/\b(CREME|CR|POMADA|POM|GEL|TOPICO|DERMAT)\b/.test(qNorm));

  const dosageNums = [...qNorm.matchAll(/\b(\d+)\s*(MG|ML|MCG|G|UI)\b/g)].map((m) => m[1]);
  if (/\b(FLAVONID|VENAFLON|DIOSMINA)\b/.test(qNorm)) {
    for (let i = 0; i < dosageNums.length; i++) {
      if (dosageNums[i] === '500') dosageNums[i] = '450';
      if (dosageNums[i] === '1000') dosageNums[i] = '900';
    }
  }
  const packMatch = termoBusca.match(/\bC\s*\/\s*(\d{1,3})\b/i) || qNorm.match(/\b(?:C|COM)\s+(\d{1,3})\b/);
  let packNum = packMatch ? packMatch[1] : null;

  const wantGts = /\b(GTS|GOTA|GOTAS)\b/.test(qNorm);
  const wantXrp = /\b(XRP|XPE|XAROPE|LIQ|SOL|SUSP)\b/.test(qNorm);
  const wantCp = /\b(CP|COMP|COMPRIMIDO|COMPRIMIDOS|CPRS|CAP|CAPS)\b/.test(qNorm);
  const wantCreme = /\b(CREME|CR)\b/.test(qNorm);
  const wantPomada = /\b(POMADA|POM)\b/.test(qNorm);
  const wantGel = /\bGEL\b/.test(qNorm);
  const wantInj = /\b(INJ|INJETAVEL|AMP|AMPOLA)\b/.test(qNorm);
  const wantColirio = /\b(COL|COLIRIO|OFT|OFTALMICO)\b/.test(qNorm);

  if (isDecongex) {
    if (wantCp && !packNum) packNum = '12';
    if (wantGts && !dosageNums.includes('20')) dosageNums.push('20');
    if (wantXrp && !dosageNums.includes('120')) dosageNums.push('120');
  }

  const formSkip = new Set([
    'DE', 'DA', 'DO', 'COM', 'PARA', 'C', 'MG', 'ML', 'MCG', 'UN', 'CX',
    'GTS', 'GOTA', 'GOTAS', 'XRP', 'XPE', 'XAROPE', 'CP', 'CPRS', 'COMP', 'CAPS',
    'CREME', 'CR', 'POMADA', 'POM', 'GEL', 'INJ', 'INJETAVEL', 'AMP', 'AMPOLA', 'GEN', 'GENERICO', 'SIMILAR',
    'PASTILHA', 'PASTILHAS', 'PAST', 'SPRAY', 'FLACONETE', 'FLACONETES', 'BILHOES', 'BILHAO', 'BI', 'FR',
    'SULFATO', 'SULFOMATO', 'SULFAT', 'SULF', 'DIPROPIONATO', 'DIPRO', 'DIPR',
  ]);
  const mainWords = qNorm
    .split(' ')
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !formSkip.has(w));

  let pool = labNorm ? items.filter((it) => matchesLabName(it.lab, laboratorio) && it.ean?.length === 13) : items.filter((it) => it.ean?.length === 13);

  let candidates = pool.filter((it) => {
    const titleNorm = norm(it.nome);
    if (isDecongex) {
      if (!titleNorm.includes('BRONF') && !titleNorm.includes('HISCONGEX')) return false;
    } else if (isNeogermina) {
      if (!titleNorm.includes('NEOGERMINA')) return false;
      const wantFlac = /\b(FLACONETE|FLACONETES|FR|5\s*ML|SUSP|2\s*BI|4\s*BI|BILH)\b/.test(qNorm);
      const wantCaps = /\b(CAP|CAPS|CAPSULA|CAPSULAS|FLORA)\b/.test(qNorm);
      if (wantFlac && !/\b(FR|5\s*ML|SUSP)\b/.test(titleNorm)) return false;
      if (wantCaps && !/\b(CAPS|FLORA)\b/.test(titleNorm)) return false;
      if (packNum && !new RegExp(`\\bC\\s+${packNum}\\b`).test(titleNorm)) return false;
      return true;
    } else if (isNeopiridin) {
      if (!titleNorm.includes('NEOPIRIDIN')) return false;
      const wantSpray = /\bSPRAY\b/.test(qNorm);
      if (wantSpray) return /\bSPRAY\b/.test(titleNorm);
      return /\b(C\s+12|PAST)\b/.test(titleNorm) && !/\bSPRAY\b/.test(titleNorm);
    } else if (isDiprospan) {
      if (!titleNorm.includes('BETAMETASONA') && !titleNorm.includes('DIPROSPAN')) return false;
    } else {
      const prefLen = termoBusca.includes('+') ? 4 : 7;
      for (const mw of mainWords) {
        const pref = mw.length >= prefLen ? mw.slice(0, prefLen) : mw;
        if (!titleNorm.includes(pref)) return false;
      }
    }

    for (const d of dosageNums) {
      if (!new RegExp(`\\b${d}\\b`).test(titleNorm)) return false;
    }
    if (packNum) {
      const packRx = new RegExp(`(?:\\bC\\s+${packNum}\\b|\\bCOM\\s+${packNum}\\b|\\b${packNum}\\s*(?:CPRS|CPR|CP|COMP|CAP|CAPS)\\b)`);
      if (!packRx.test(titleNorm)) return false;
    }
    if (wantGts && !/\b(GTS|GOTA|GOTAS|20\s*ML)\b/.test(titleNorm)) return false;
    if (wantXrp && !/\b(XRP|XPE|XAROPE|SOL|SUSP|ML|LIQ|120\s*ML)\b/.test(titleNorm)) return false;
    if (wantCp && (!/\b(CPRS|CPR|COMP|CAP|CAPS|DRG)\b/.test(titleNorm) || /\b(GTS|GOTAS|XRP|XPE|CREME)\b/.test(titleNorm))) return false;
    if (wantCreme && (!/\b(CREME|CR)\b/.test(titleNorm) || /\b(POMADA|POM|GEL)\b/.test(titleNorm))) return false;
    if (wantPomada && (!/\b(POMADA|POM)\b/.test(titleNorm) || /\b(CREME|CR|GEL)\b/.test(titleNorm))) return false;
    if (wantGel && (!/\bGEL\b/.test(titleNorm) || /\b(CREME|CR|POMADA|POM)\b/.test(titleNorm))) return false;
    if (wantInj && !/\b(INJ|AMP|AMPOLA|SERINGA|ML)\b/.test(titleNorm)) return false;
    if (wantColirio && !/\b(OFT|COLIRIO|SOL\s*OFT|5\s*ML|10\s*ML|15\s*ML)\b/.test(titleNorm)) return false;
    return true;
  });

  if (!candidates.length) return null;

  if (!termoBusca.includes('+')) {
    const nonCombo = candidates.filter((c) => !c.nome.includes('+'));
    if (nonCombo.length) candidates = nonCombo;
  }

  if (ehPrincipioAtivo || isDecongex) {
    const gen = candidates.filter((c) => norm(c.categoria).includes('GENERICO'));
    if (gen.length) candidates = gen;
  }

  return {
    ean: candidates[0].ean,
    nome: candidates[0].nome,
    lab: candidates[0].lab,
  };
}

/**
 * Verifica no catalogo completo do Nexfar (5.963 itens) se o primeiro nome do item
 * e uma MARCA/SIMILAR (ex: RENALAPRIL, BELFAREN, IBUFLEX, FLOXICAM, CORTICORTEN)
 * em vez de um principio ativo generico.
 */
export function isBrandOrSimilarInNexfar(termoBusca) {
  const items = getCatalogItems();
  if (!items.length || !termoBusca) return false;

  const qNorm = norm(termoBusca);
  const firstWord = qNorm.split(' ').find((w) => w.length >= 3 && !/^\d+$/.test(w));
  if (!firstWord || ['GEN', 'GENERICO', 'CLOR', 'CLORIDRATO', 'MALEATO', 'MAL', 'SULFATO', 'ACIDO', 'ENAN', 'DIPROPIONATO'].includes(firstWord)) {
    return false;
  }

  const startsWithWord = items.filter((it) => {
    const t = norm(it.nome);
    return t === firstWord || t.startsWith(`${firstWord} `);
  });
  if (!startsWithWord.length) return false;

  const hasAnyGenericOrGenericControlled = startsWithWord.some((it) => {
    const cat = norm(it.categoria);
    if (cat.includes('GENERICO')) return true;
    // Controlados genericos (ex: DESVENLAFAXINA, SERTRALINA, AMITRIPTILINA) vem como CONTROLADO sem " - " no nome
    if (cat.includes('CONTROLADO') && !it.nome.includes(' - ')) return true;
    return false;
  });
  return !hasAnyGenericOrGenericControlled;
}

/**
 * Dado o nome de um Similar/Marca (ex: "PROPIOSOL", "RENALAPRIL", "TENSALIV"),
 * consulta os 1.984 similares com principio ativo no catalogo do Nexfar e retorna
 * o principio ativo correspondente (ex: "PROP CLOBETASOL", "MALEATO DE ENALAPRIL", "BESILATO ANLODIPINO").
 */
export function getActiveIngredientForSimilar(termoBusca) {
  const items = getCatalogItems();
  if (!items.length || !termoBusca) return '';

  const qNorm = norm(termoBusca);
  const skip = new Set(['GEN', 'GENERICO', 'GENERICA', 'DO', 'DA', 'DE']);
  const brandWord = qNorm.split(' ').find((w) => w.length >= 3 && !/^\d+$/.test(w) && !skip.has(w));
  if (!brandWord) return '';

  const match = items.find((it) => {
    if (!it.principio) return false;
    const t = norm(it.nome);
    return t === brandWord || t.startsWith(`${brandWord} `);
  });

  return match ? match.principio : '';
}
