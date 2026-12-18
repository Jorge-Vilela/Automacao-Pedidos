// Tabela fixa das 18 lojas (colunas 1 a 18 da planilha/grade fotografada)
export const STORE_TABLE_18 = {
  1: { num: 1, razao_social: 'SANTA ANITA', cnpj: '' },
  2: { num: 2, razao_social: 'E L', cnpj: '0001-67' },
  3: { num: 3, razao_social: 'ERICO', cnpj: '0001-90' },
  4: { num: 4, razao_social: 'SAO SEVERINO', cnpj: '' },
  5: { num: 5, razao_social: 'ERICO', cnpj: '0002-70' },
  6: { num: 6, razao_social: 'SAO PEDRO', cnpj: '' },
  7: { num: 7, razao_social: 'ERICO', cnpj: '0003-51' },
  8: { num: 8, razao_social: 'ERICO', cnpj: '0004-32' },
  9: { num: 9, razao_social: 'E L', cnpj: '0002-48' },
  10: { num: 10, razao_social: 'ERICO', cnpj: '0005-13' },
  11: { num: 11, razao_social: 'E L', cnpj: '0003-29' },
  12: { num: 12, razao_social: 'NUBIA', cnpj: '' },
  13: { num: 13, razao_social: 'E L', cnpj: '0004-00' },
  14: { num: 14, razao_social: 'E L', cnpj: '0005-90' },
  15: { num: 15, razao_social: 'ERICO', cnpj: '0006-02' },
  16: { num: 16, razao_social: 'N S C', cnpj: '' },
  17: { num: 17, razao_social: 'SIMOES', cnpj: '' },
  18: { num: 18, razao_social: 'E L', cnpj: '0006-71' },
};

// Tabela fixa da rede JIE / MEG / LE (pesquisa direta por CNPJ no Nexfar e Mercado Farma)
export const STORE_TABLE_MEG = [
  {
    sigla: 'JIE',
    aliases: ['JIE', 'J I E', 'SANTO EDUARDO'],
    razao_social: 'JIE (SANTO EDUARDO)',
    cnpj: '11.719.336/0001-25',
    bairro: 'SANTO EDUARDO',
  },
  {
    sigla: 'MEG 1',
    aliases: ['MEG 1', 'MEG I', 'MEG1', 'MEGI', 'JOAO DAVINO'],
    razao_social: 'MEG 1 (JOAO DAVINO)',
    cnpj: '13.286.582/0001-66',
    bairro: 'JOAO DAVINO',
  },
  {
    sigla: 'LE',
    aliases: ['LE', 'L E', 'DEPUTADO JOSE LAGES', 'JOSE LAGES'],
    razao_social: 'LE (DEPUTADO JOSE LAGES)',
    cnpj: '15.045.542/0001-58',
    bairro: 'DEPUTADO JOSE LAGES',
  },
  {
    sigla: 'MEG 4',
    aliases: ['MEG 4', 'MEG4', 'MARIO DE GUSMAO'],
    razao_social: 'MEG 4 (MARIO DE GUSMAO)',
    cnpj: '13.286.582/0004-09',
    bairro: 'MARIO DE GUSMAO',
  },
  {
    sigla: 'MEG 2',
    aliases: ['MEG 2', 'MEG2', 'AMELIA ROSA'],
    razao_social: 'MEG 2 (AMELIA ROSA)',
    cnpj: '13.286.582/0002-47',
    bairro: 'AMELIA ROSA',
  },
  // Rede Farmacia Lucena (Sugestao de Compras / Falteiro Geral)
  {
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
    sigla: 'FARMACIA M A F OITICICA',
    aliases: ['FARMACIA M A F OITICICA', 'M A F OITICICA', 'MAF OITICICA', 'OITICICA'],
    razao_social: 'FARMACIA M A F OITICICA',
    cnpj: '',
    bairro: 'LOJA 4',
  },
  {
    sigla: 'FARMACIA SANTA CLOTILDE',
    aliases: ['FARMACIA SANTA CLOTILDE', 'SANTA CLOTILDE'],
    razao_social: 'FARMACIA SANTA CLOTILDE',
    cnpj: '',
    bairro: 'SANTA CLOTILDE',
  },
  {
    sigla: 'FARMACIA MINIPRECO',
    aliases: ['FARMACIA MINIPRECO', 'MINIPRECO', 'MINI PRECO'],
    razao_social: 'FARMACIA MINIPRECO',
    cnpj: '',
    bairro: 'LOJA 2',
  },
];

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
