import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as XLSX from 'xlsx';
import { getOrOpenPage } from '../drivers/browser.js';
import { config } from '../config.js';

function norm(s) {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

async function main() {
  const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');

  let capturedHeaders = null;

  page.on('request', (req) => {
    const url = req.url();
    if (/\/api\//i.test(url)) {
      const h = { ...req.headers() };
      delete h.host;
      delete h['content-length'];
      delete h.connection;
      if (h.authorization || h.cookie || /product\/search/i.test(url)) {
        capturedHeaders = h;
      }
    }
  });

  await page.waitForTimeout(2500);

  const passInput = page.locator('input[type="password"]').first();
  if (await passInput.isVisible({ timeout: 2000 }).catch(() => false)) {
    const emailInput = page.locator('input[type="email"], input[name="email"], input[type="text"]').first();
    await emailInput.fill(config.nexfarEmail);
    await passInput.fill(config.nexfarPassword);
    await page.locator('button[type="submit"], button:has-text("Entrar")').first().click();
    await page.waitForTimeout(4500);
  }

  if (!page.url().includes('#/seller/product')) {
    const iniciarBtn = page.locator('button:has-text("INICIAR PEDIDO")').first();
    if (await iniciarBtn.isVisible({ timeout: 6000 }).catch(() => false)) {
      await iniciarBtn.click();
      await page.waitForTimeout(2500);
      const okBtn = page.locator('button:has-text("OK, ESTOU CIENTE")').first();
      if (await okBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await okBtn.click();
      }
      await page.waitForTimeout(4000);
    }
  } else {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4000);
  }

  if (!capturedHeaders) {
    // Fallback: tenta ler token do localStorage/sessionStorage
    const token = await page.evaluate(() => {
      for (const s of [localStorage, sessionStorage]) {
        for (let i = 0; i < s.length; i++) {
          const k = s.key(i);
          const v = s.getItem(k) || '';
          if (/token|auth|jwt/i.test(k) && v.length > 20) return v.replace(/^"|"$/g, '');
        }
      }
      return '';
    });
    if (token) {
      capturedHeaders = { authorization: token.startsWith('Bearer') ? token : `Bearer ${token}` };
    }
  }

  if (!capturedHeaders) {
    throw new Error('Nao consegui capturar os headers da API do Nexfar.');
  }

  console.log('Headers capturados! Buscando pagina 1...');

  const origin = new URL(config.nexfarUrl).origin;
  const pageSize = 100;

  async function fetchPage(pageNum) {
    const url = `${origin}/api/product/search/v2?advanced=false&page=${pageNum}&size=${pageSize}&sort=name&order=ASC&groupAvailable=false`;
    const res = await fetch(url, {
      headers: {
        ...capturedHeaders,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} na pagina ${pageNum}`);
    }
    return res.json();
  }

  const first = await fetchPage(1);
  const extractList = (body) => {
    if (Array.isArray(body)) return body;
    if (Array.isArray(body?.result?.rows)) return body.result.rows;
    if (Array.isArray(body?.result)) return body.result;
    if (Array.isArray(body?.result?.data)) return body.result.data;
    if (Array.isArray(body?.result?.content)) return body.result.content;
    if (Array.isArray(body?.result?.items)) return body.result.items;
    if (Array.isArray(body?.data)) return body.data;
    if (Array.isArray(body?.content)) return body.content;
    return [];
  };

  const firstList = extractList(first);
  console.log('Estrutura pagina 1:', {
    resultType: typeof first?.result,
    resultKeys: first?.result && !Array.isArray(first.result) ? Object.keys(first.result) : 'ARRAY',
    firstListCount: firstList.length,
    sampleKeys: firstList[0] ? Object.keys(firstList[0]) : [],
  });
  if (firstList[0]) {
    console.log('Amostra produto 1:', JSON.stringify(firstList[0]).slice(0, 700));
  }

  const totalCount = Number(first?.result?.count) || 0;
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 250;
  console.log(`Total reportado pelo Nexfar: ${totalCount} (${totalPages} paginas de ${pageSize})`);

  const allRaw = [...firstList];
  let pageNum = 2;
  while (firstList.length > 0 && pageNum <= totalPages + 2) {
    const body = await fetchPage(pageNum);
    const list = extractList(body);
    if (!list.length) break;
    allRaw.push(...list);
    if (pageNum % 10 === 0) {
      console.log(`Pagina ${pageNum}/${totalPages} coletada... total ate agora: ${allRaw.length}`);
    }
    pageNum++;
  }

  console.log(`Total bruto coletado: ${allRaw.length} produtos em ${pageNum - 1} paginas.`);

  const byKey = new Map();
  for (const p of allRaw) {
    const nome = String(p.name || p.description || p.productName || p.title || '').trim();
    if (!nome) continue;
    const ean = String(p.ean || p.barcode || p.barCode || p.gtin || '').replace(/\D/g, '');
    const codigo = String(p.externalId || p.sku || p.code || p.id || '').trim();
    const lab = String(p.brand?.name || p.maker?.name || p.manufacturer?.name || p.manufacturer || p.brand || p.maker || '').trim();
    const categoria = String(
      p.category?.name || p.categoryName || p.category || (Array.isArray(p.categories) ? p.categories.map((c) => c?.name || c).filter(Boolean).join(', ') : '') || ''
    ).trim();
    const rawPrinciple = String(
      p.principle?.name || p.principle || p.activePrinciple?.name || p.activePrinciple || p.activeIngredient || p.molecule || ''
    ).trim();
    const isGenericCat = norm(categoria).includes('GENERICO');
    let principio = rawPrinciple && !/^DIVERSAS$/i.test(rawPrinciple) ? rawPrinciple : '';
    if (!principio && !isGenericCat && nome.includes(' - ')) {
      const after = nome.split(' - ').slice(1).join(' - ').trim();
      if (after && after.length >= 3 && !/^(NOVARTIS|SANDOZ|EMS|NEO QUIMICA|MEDLEY|ACHE|EUROFARMA|TEUTO|GEOLAB)$/i.test(after)) {
        principio = after;
      }
    }

    const dedupKey = ean || codigo || norm(nome);
    if (!byKey.has(dedupKey)) {
      byKey.set(dedupKey, {
        nome,
        nome_norm: norm(nome),
        ean,
        codigo,
        lab,
        categoria,
        principio,
      });
    }
  }

  const items = Array.from(byKey.values()).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));

  // 1) Salva JSON compacto para o bot consultar em 1ms
  const dataDir = path.resolve(process.cwd(), 'src', 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const jsonPath = path.join(dataDir, 'nexfarCatalog.json');
  await fs.writeFile(
    jsonPath,
    JSON.stringify({ updatedAt: new Date().toISOString(), total: items.length, items }, null, 0),
    'utf8'
  );
  console.log(`JSON salvo em: ${jsonPath} (${items.length} itens unicos)`);

  // 2) Gera Excel (.xlsx) em Downloads com EAN como texto (para nao virar notacao cientifica)
  const rows = items.map((it) => ({
    'Produto': it.nome,
    'Código EAN': it.ean,
    'Laboratório': it.lab,
    'Categoria': it.categoria,
    'Princípio Ativo': it.principio,
    'Código Nexfar': it.codigo,
  }));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 52 },
    { wch: 18 },
    { wch: 22 },
    { wch: 18 },
    { wch: 35 },
    { wch: 15 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'CATALOGO NEXFAR');

  const downloadsDir = path.join(os.homedir(), 'Downloads');
  const xlsxPath = path.join(downloadsDir, 'catalogo-nexfar.xlsx');
  XLSX.writeFile(wb, xlsxPath);
  console.log(`Excel salvo em: ${xlsxPath}`);

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
