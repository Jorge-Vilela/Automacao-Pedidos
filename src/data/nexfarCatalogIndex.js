import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.resolve(__dirname, 'nexfarCatalog.json');

let cachedItems = null;

function norm(s) {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
  const wantCreme = /\b(CREME|POMADA|POM|GEL)\b/.test(qNorm);
  const wantInj = /\b(INJ|INJETAVEL|AMP|AMPOLA)\b/.test(qNorm);

  const formSkip = new Set([
    'GTS', 'GOTA', 'GOTAS', 'XRP', 'XPE', 'XAROPE', 'CP', 'CPRS', 'COMP', 'CAPS',
    'CREME', 'POMADA', 'GEL', 'INJ', 'INJETAVEL', 'AMP', 'AMPOLA', 'GEN', 'GENERICO', 'SIMILAR',
  ]);
  const mainWords = words.filter((w) => !/^\d+$/.test(w) && !formSkip.has(w));
  if (!mainWords.length) return [];

  let candidates = items.filter((it) => {
    const titleNorm = norm(it.nome);
    // Todos os termos principais precisam bater (por prefixo de 5 letras em palavras longas)
    for (const mw of mainWords) {
      const pref = mw.length >= 5 ? mw.slice(0, 5) : mw;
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
      !(/\b(10|15|20)\s*ML\b/.test(titleNorm) && !/\b(XRP|XPE|XAROPE|AMP|AMPOLA|INJ|SPRAY|CREME|POMADA)\b/.test(titleNorm))
    ) return false;
    if (wantXrp && !/\b(XRP|XPE|XAROPE|SOL|SUSP|ML|LIQ)\b/.test(titleNorm)) return false;
    if (wantCp && (!/\b(CPRS|CPR|COMP|CAP|CAPS|DRG)\b/.test(titleNorm) || /\b(GTS|GOTAS|XRP|XPE|CREME)\b/.test(titleNorm))) return false;
    if (wantCreme && !/\b(CREME|CR|POMADA|POM|GEL)\b/.test(titleNorm)) return false;
    if (wantInj && !/\b(INJ|AMP|AMPOLA|SERINGA|ML)\b/.test(titleNorm)) return false;
    return true;
  });

  if (!candidates.length) return [];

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
    const byLab = candidates.filter((c) => norm(c.lab).includes(labNorm));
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

  const qNorm = norm(termoBusca);
  const labNorm = norm(laboratorio);

  // Apelidos especiais (ex: gen decongex -> BRONFENIRAMINA + FENILEFRINA)
  const isDecongex = qNorm.includes('DECONGEX') || /\b(BRONF|BROMF|BRONFENIRAMINA|BROMFENIRAMINA)\b/.test(qNorm);
  const isDiprospan = qNorm.includes('DIPROSPAN') || (qNorm.includes('BETAMETASONA') && qNorm.includes('DIPROPIONATO'));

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
  const wantCreme = /\b(CREME|POMADA|POM|GEL)\b/.test(qNorm);
  const wantInj = /\b(INJ|INJETAVEL|AMP|AMPOLA)\b/.test(qNorm);

  if (isDecongex) {
    if (wantCp && !packNum) packNum = '12';
    if (wantGts && !dosageNums.includes('20')) dosageNums.push('20');
    if (wantXrp && !dosageNums.includes('120')) dosageNums.push('120');
  }

  const formSkip = new Set([
    'DE', 'DA', 'DO', 'COM', 'PARA', 'C', 'MG', 'ML', 'MCG', 'UN', 'CX',
    'GTS', 'GOTA', 'GOTAS', 'XRP', 'XPE', 'XAROPE', 'CP', 'CPRS', 'COMP', 'CAPS',
    'CREME', 'POMADA', 'GEL', 'INJ', 'INJETAVEL', 'AMP', 'AMPOLA', 'GEN', 'GENERICO', 'SIMILAR',
  ]);
  const mainWords = qNorm
    .split(' ')
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !formSkip.has(w));

  let pool = labNorm ? items.filter((it) => norm(it.lab).includes(labNorm) && it.ean?.length === 13) : items.filter((it) => it.ean?.length === 13);

  let candidates = pool.filter((it) => {
    const titleNorm = norm(it.nome);
    if (isDecongex) {
      if (!titleNorm.includes('BRONF') && !titleNorm.includes('HISCONGEX')) return false;
    } else if (isDiprospan) {
      if (!titleNorm.includes('BETAMETASONA') && !titleNorm.includes('DIPROSPAN')) return false;
    } else {
      for (const mw of mainWords) {
        const pref = mw.length >= 5 ? mw.slice(0, 5) : mw;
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
    if (wantCreme && !/\b(CREME|CR|POMADA|POM|GEL)\b/.test(titleNorm)) return false;
    if (wantInj && !/\b(INJ|AMP|AMPOLA|SERINGA|ML)\b/.test(titleNorm)) return false;
    return true;
  });

  if (!candidates.length) return null;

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
