// Tabela fixa das 18 lojas — ERICO/EDIPO (colunas 1 a 18 da planilha/grade fotografada)
export const STORE_TABLE_18 = {
  1: { num: 1, grupo: 'ERICO/EDIPO', razao_social: 'SANTA ANITA', cnpj: '15.494.462/0001-80' },
  2: { num: 2, grupo: 'ERICO/EDIPO', razao_social: 'E L', cnpj: '13.651.985/0001-67' },
  3: { num: 3, grupo: 'ERICO/EDIPO', razao_social: 'ERICO', cnpj: '13.867.137/0001-90' },
  4: { num: 4, grupo: 'ERICO/EDIPO', razao_social: 'SAO SEVERINO', cnpj: '15.511.317/0001-60' },
  5: { num: 5, grupo: 'ERICO/EDIPO', razao_social: 'ERICO', cnpj: '13.867.137/0002-70' },
  6: { num: 6, grupo: 'ERICO/EDIPO', razao_social: 'SAO PEDRO', cnpj: '18.368.897/0001-76' },
  7: { num: 7, grupo: 'ERICO/EDIPO', razao_social: 'ERICO', cnpj: '13.867.137/0003-51' },
  8: { num: 8, grupo: 'ERICO/EDIPO', razao_social: 'ERICO', cnpj: '13.867.137/0004-32' },
  9: { num: 9, grupo: 'ERICO/EDIPO', razao_social: 'E L', cnpj: '13.651.985/0002-48' },
  10: { num: 10, grupo: 'ERICO/EDIPO', razao_social: 'ERICO', cnpj: '13.867.137/0005-13' },
  11: { num: 11, grupo: 'ERICO/EDIPO', razao_social: 'E L', cnpj: '13.651.985/0003-29' },
  12: { num: 12, grupo: 'ERICO/EDIPO', razao_social: 'NUBIA', cnpj: '25.216.521/0001-01' },
  13: { num: 13, grupo: 'ERICO/EDIPO', razao_social: 'E L', cnpj: '13.651.985/0004-00' },
  14: { num: 14, grupo: 'ERICO/EDIPO', razao_social: 'E L', cnpj: '13.651.985/0005-90' },
  15: { num: 15, grupo: 'ERICO/EDIPO', razao_social: 'ERICO', cnpj: '13.867.137/0006-02' },
  16: { num: 16, grupo: 'ERICO/EDIPO', razao_social: 'N S C', cnpj: '52.328.361/0001-65' },
  17: { num: 17, grupo: 'ERICO/EDIPO', razao_social: 'SIMOES', cnpj: '57.626.881/0001-78' },
  18: { num: 18, grupo: 'ERICO/EDIPO', razao_social: 'E L', cnpj: '13.651.985/0006-71' },
};

// Tabela fixa das lojas — ROGERIO (Lojas 1 a 5)
export const STORE_TABLE_ROGERIO = {
  1: { num: 1, grupo: 'ROGERIO', razao_social: 'INACIO E INACIO', cnpj: '08.760.478/0001-21' },
  2: { num: 2, grupo: 'ROGERIO', razao_social: 'JUSTINO E JUSTINO', cnpj: '35.156.883/0001-08' },
  3: { num: 3, grupo: 'ROGERIO', razao_social: 'INACIO E JUSTINO', cnpj: '44.621.149/0001-63' },
  4: { num: 4, grupo: 'ROGERIO', razao_social: 'JUSTINO E JUSTINO', cnpj: '35.156.883/0002-99' },
  5: { num: 5, grupo: 'ROGERIO', razao_social: 'R INACIO', cnpj: '57.213.069/0001-10' },
};

// Rede ERINALDO (JIE / MEG 1 / LE / MEG 4 / MEG 2 — pesquisa direta por CNPJ no Nexfar e Mercado Farma)
export const STORE_TABLE_MEG = [
  {
    grupo: 'ERINALDO',
    sigla: 'JIE',
    aliases: ['JIE', 'J I E', 'SANTO EDUARDO'],
    razao_social: 'JIE (SANTO EDUARDO)',
    cnpj: '11.719.336/0001-25',
    bairro: 'SANTO EDUARDO',
  },
  {
    grupo: 'ERINALDO',
    sigla: 'MEG 1',
    aliases: ['MEG 1', 'MEG I', 'MEG1', 'MEGI', 'JOAO DAVINO'],
    razao_social: 'MEG 1 (JOAO DAVINO)',
    cnpj: '13.286.582/0001-66',
    bairro: 'JATIÚCA',
  },
  {
    grupo: 'ERINALDO',
    sigla: 'LE',
    aliases: ['LE', 'L E', 'DEPUTADO JOSE LAGES', 'JOSE LAGES'],
    razao_social: 'LE (DEPUTADO JOSE LAGES)',
    cnpj: '15.045.542/0001-58',
    bairro: 'PONTA VERDE',
  },
  {
    grupo: 'ERINALDO',
    sigla: 'MEG 4',
    aliases: ['MEG 4', 'MEG4', 'MARIO DE GUSMAO'],
    razao_social: 'MEG 4 (MARIO DE GUSMAO)',
    cnpj: '13.286.582/0004-09',
    bairro: 'PONTA VERDE',
  },
  {
    grupo: 'ERINALDO',
    sigla: 'MEG 2',
    aliases: ['MEG 2', 'MEG2', 'AMELIA ROSA'],
    razao_social: 'MEG 2 (AMELIA ROSA)',
    cnpj: '13.286.582/0002-47',
    bairro: 'JATIÚCA',
  },
  // GRUPO GIBA — Farmacia Lucena (Sugestao de Compras / Falteiro Geral)
  {
    grupo: 'GRUPO GIBA',
    sigla: 'FARMACIA LUCENA',
    aliases: [
      'FARMACIA LUCENA',
      'FARMACIA LUCENA LTDA',
      'FARMACIA LUCENA LTDA EP',
      'FARMACIA LUCENA LTDA EPP',
      'FAMARCIA LUCENA LTDA',
    ],
    razao_social: 'FARMACIA LUCENA LTDA',
    cnpj: '16.527.291/0001-00',
    bairro: 'MATRIZ',
  },
  {
    grupo: 'GRUPO GIBA',
    sigla: 'FARMACIA M A F OITICICA',
    aliases: ['FARMACIA M A F OITICICA', 'M A F OITICICA', 'MAF OITICICA', 'OITICICA'],
    razao_social: 'FARMACIA M A F OITICICA',
    cnpj: '',
    bairro: 'LOJA 4',
  },
  {
    grupo: 'GRUPO GIBA',
    sigla: 'FARMACIA SANTA CLOTILDE',
    aliases: ['FARMACIA SANTA CLOTILDE', 'SANTA CLOTILDE'],
    razao_social: 'FARMACIA SANTA CLOTILDE',
    cnpj: '',
    bairro: 'SANTA CLOTILDE',
  },
  {
    grupo: 'GRUPO GIBA',
    sigla: 'FARMACIA MINIPRECO',
    aliases: ['FARMACIA MINIPRECO', 'MINIPRECO', 'MINI PRECO'],
    razao_social: 'FARMACIA MINIPRECO',
    cnpj: '',
    bairro: 'LOJA 2',
  },
];

export function detectExplicitStoreGroup(text) {
  const norm = (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  if (!norm) return null;
  if (/\bROGERIO\b/.test(norm)) return 'ROGERIO';
  if (/\b(ERICO|EDIPO)\b/.test(norm)) return 'ERICO_EDIPO';
  return null;
}

export function isPureStoreGroupLine(line) {
  const norm = (line || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
  if (!norm) return false;
  return /^(?:REDE\s+)?(?:ROGERIO|ERICO|EDIPO|ERICO\s*\/\s*EDIPO|ERINALDO)\s*[-:–.]*$/.test(norm);
}

export function lookupStore18ByHeader(rawText, storeGroup = 'ERICO_EDIPO') {
  const norm = (rawText || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
  if (!norm) return null;

  const match = norm.match(/^(?:LOJA|LJ)\s*0*(1[0-8]|[1-9])(?![0-9])(?:\s*[-:–.]*\s*(.*))?$/);
  if (!match) return null;

  const num = Number.parseInt(match[1], 10);
  const table = storeGroup === 'ROGERIO' ? STORE_TABLE_ROGERIO : STORE_TABLE_18;
  const store = table[num];
  if (!store) return null;

  let trailing = (match[2] || '').trim();
  if (isPureStoreGroupLine(trailing)) {
    trailing = '';
  }

  return {
    store,
    trailing,
  };
}

export function resolveClientFromStoreTable(order) {
  const rawRazao = (order?.razao_social || '').trim();
  const rawCnpj = (order?.cnpj || '').trim();
  const obs = (order?.observacoes || '').trim();
  const group = detectExplicitStoreGroup(`${rawRazao} ${obs}`) || 'ERICO_EDIPO';

  const store18 = lookupStore18ByHeader(rawRazao, group);
  if (store18) {
    const trailingNorm = store18.trailing
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    const storeRazao = (store18.store.razao_social || '').toUpperCase();
    const storeCnpj = (store18.store.cnpj || '').toUpperCase();
    const trailingMatches =
      !store18.trailing ||
      (storeRazao && trailingNorm.includes(storeRazao)) ||
      (storeCnpj && trailingNorm.includes(storeCnpj));

    if (trailingMatches) {
      return {
        razao_social: store18.store.razao_social,
        cnpj: rawCnpj || store18.store.cnpj,
        matchedStore: store18.store,
      };
    }
  }

  const named = lookupNamedStore(rawRazao);
  if (named) {
    return {
      razao_social: named.razao_social,
      cnpj: rawCnpj || named.cnpj,
      matchedStore: named,
    };
  }

  return {
    razao_social: rawRazao,
    cnpj: rawCnpj,
    matchedStore: null,
  };
}

export function lookupNamedStore(rawName) {
  const norm = (rawName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
  if (!norm) return null;
  const compact = norm.replace(/\s+/g, '');

  for (const store of STORE_TABLE_MEG) {
    for (const alias of store.aliases) {
      if (norm === alias || compact === alias.replace(/\s+/g, '')) {
        return store;
      }
    }
  }
  return null;
}
