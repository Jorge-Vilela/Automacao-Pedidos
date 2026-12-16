import * as XLSX from 'xlsx';
import mammoth from 'mammoth';
import { parseTextOrderLocally } from './parser.js';

function normHeader(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
}

/**
 * Converte uma planilha Excel (.xlsx, .xls) ou CSV em texto limpo de pedido
 * (ignorando linhas sem quantidade ou com quantidade 0) e passa para o parser local.
 */
export function parseSpreadsheetBuffer(buffer, caption = '') {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) {
    throw new Error('A planilha esta vazia.');
  }
  const sheet = wb.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

  // Tenta localizar cabecalho (Produto / Descricao / EAN / Qtd)
  let headerRowIdx = -1;
  let prodCol = -1;
  let eanCol = -1;
  let qtyCol = -1;
  let labCol = -1;

  for (let r = 0; r < Math.min(matrix.length, 15); r++) {
    const row = matrix[r] || [];
    const normed = row.map(normHeader);
    const pIdx = normed.findIndex((h) => /PRODUTO|DESCRICAO|MEDICAMENTO|ITEM|NOME/.test(h));
    const eIdx = normed.findIndex((h) => /EAN|BARRA|GTIN|CODIGO/.test(h));
    const qIdx = normed.findIndex((h) => /QTD|QUANT|PEDIDO|CAIXA|UNID/.test(h));
    const lIdx = normed.findIndex((h) => /LAB|FABRICANTE|MARCA/.test(h));

    if ((pIdx >= 0 || eIdx >= 0) && qIdx >= 0) {
      headerRowIdx = r;
      prodCol = pIdx;
      eanCol = eIdx;
      qtyCol = qIdx;
      labCol = lIdx;
      break;
    }
  }

  const lines = [];
  // Se o usuario colocou o nome do cliente na legenda (caption), usa como 1a linha
  if (caption && caption.trim()) {
    lines.push(caption.trim());
  } else {
    // Tenta extrair nome do cliente das linhas acima do cabecalho
    const preRows = headerRowIdx > 0 ? matrix.slice(0, headerRowIdx) : [];
    const clientLine = preRows
      .flat()
      .map((c) => String(c || '').trim())
      .find((c) => c.length >= 2 && !/^(PRODUTO|EAN|QTD|DATA|PEDIDO)$/i.test(c));
    lines.push(clientLine || sheetName || 'Cliente nao informado');
  }

  if (headerRowIdx >= 0) {
    for (let r = headerRowIdx + 1; r < matrix.length; r++) {
      const row = matrix[r] || [];
      const rawQty = String(row[qtyCol] ?? '').trim();
      const qtyNum = Number.parseInt(rawQty.replace(/[^\d]/g, ''), 10);
      if (!Number.isFinite(qtyNum) || qtyNum <= 0) continue;

      const rawEan = eanCol >= 0 ? String(row[eanCol] ?? '').replace(/\D/g, '') : '';
      const rawProd = prodCol >= 0 ? String(row[prodCol] ?? '').trim() : '';
      const rawLab = labCol >= 0 ? String(row[labCol] ?? '').trim() : '';

      const itemText = rawEan.length === 13 ? rawEan : `${rawProd}${rawLab ? ` ${rawLab}` : ''}`.trim();
      if (!itemText) continue;
      lines.push(`${qtyNum} ${itemText}`);
    }
  } else {
    // Planilha sem cabecalho padrao: junta colunas nao vazias de cada linha
    for (const row of matrix) {
      const cells = (row || []).map((c) => String(c ?? '').trim()).filter(Boolean);
      if (cells.length === 0) continue;
      lines.push(cells.join(' '));
    }
  }

  return parseTextOrderLocally(lines.join('\n'));
}

/**
 * Extrai texto de arquivo Word (.docx) e passa para o parser local.
 */
export async function parseDocxBuffer(buffer, caption = '') {
  const { value } = await mammoth.extractRawText({ buffer });
  const text = (value || '').trim();
  if (!text) {
    throw new Error('O arquivo Word (.docx) esta vazio.');
  }
  const combined = caption && caption.trim() ? `${caption.trim()}\n${text}` : text;
  return parseTextOrderLocally(combined);
}

/**
 * Detecta e baixa links publicos/compartilhados do Google Docs ou Google Sheets.
 */
export async function tryParseGoogleUrl(rawText) {
  const sheetsMatch = rawText.match(/https?:\/\/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (sheetsMatch) {
    const id = sheetsMatch[1];
    const exportUrl = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`;
    const res = await fetch(exportUrl, { redirect: 'follow' });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || ct.includes('text/html')) {
      throw new Error(
        'Nao consegui acessar essa planilha do Google Sheets (ela esta privada). Compartilhe como "Qualquer pessoa com o link" ou baixe em Excel (.xlsx) e me envie aqui!'
      );
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const captionWithoutUrl = rawText.replace(/https?:\/\/\S+/g, '').trim();
    return parseSpreadsheetBuffer(buf, captionWithoutUrl);
  }

  const docsMatch = rawText.match(/https?:\/\/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (docsMatch) {
    const id = docsMatch[1];
    const exportUrl = `https://docs.google.com/document/d/${id}/export?format=txt`;
    const res = await fetch(exportUrl, { redirect: 'follow' });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || ct.includes('text/html')) {
      throw new Error(
        'Nao consegui acessar esse Google Docs (ele esta privado). Compartilhe como "Qualquer pessoa com o link" ou baixe em Word (.docx) e me envie aqui!'
      );
    }
    const txt = (await res.text()).trim();
    const captionWithoutUrl = rawText.replace(/https?:\/\/\S+/g, '').trim();
    const combined = captionWithoutUrl ? `${captionWithoutUrl}\n${txt}` : txt;
    return parseTextOrderLocally(combined);
  }

  return null;
}
