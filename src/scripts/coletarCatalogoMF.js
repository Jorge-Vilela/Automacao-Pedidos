import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getOrOpenPage } from '../drivers/browser.js';
import { config } from '../config.js';

function normalizeName(str) {
  return (str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

async function main() {
  const page = await getOrOpenPage(config.mercadoFarmaUrl, 'mercadofarma');
  let capturedHeaders = null;
  let pdvId = '33486';

  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('apigtw.mercadofarma.com.br') && url.includes('/catalogo/')) {
      const headers = req.headers();
      if (headers.authorization) {
        capturedHeaders = { ...headers };
        delete capturedHeaders.host;
        delete capturedHeaders['content-length'];
        delete capturedHeaders.connection;
      }
      const m = url.match(/ponto_de_venda[=/](\d+)/);
      if (m) pdvId = m[1];
    }
  });

  await page.waitForTimeout(2000);
  const acceptBtn = page.locator('button:has-text("Aceitar")').first();
  if (await acceptBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await acceptBtn.click().catch(() => {});
  }

  const repBtn = page.locator('button:has-text("Entrar como representante"), a:has-text("Entrar como representante")').first();
  if (await repBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await repBtn.click();
    await page.waitForTimeout(2500);
  }
  const passInput = page.locator('input[type="password"]').first();
  if (await passInput.isVisible({ timeout: 2000 }).catch(() => false)) {
    const userInput = page.locator('input#username, input[name="username"], input[type="email"], input[type="text"]').first();
    await userInput.fill(config.mercadoFarmaUser);
    await passInput.fill(config.mercadoFarmaPassword);
    await page.locator('button[type="submit"], input[type="submit"], button:has-text("Entrar")').first().click();
    await page.waitForTimeout(3500);
  }

  const storeInput = page.locator('input[placeholder*="Digite um CNPJ"], input[placeholder*="CNPJ"]').first();
  if (await storeInput.isVisible({ timeout: 2000 }).catch(() => false)) {
    await storeInput.fill('11.488.621/0002-63');
    await page.waitForTimeout(2200);
    const opt = page.locator('text="11.488.621/0002-63"').first();
    if (await opt.isVisible({ timeout: 2000 }).catch(() => false)) {
      await opt.click();
    } else {
      await storeInput.press('ArrowDown');
      await storeInput.press('Enter');
    }
    await page.waitForTimeout(3000);
  }

  if (!capturedHeaders) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
  }

  if (!capturedHeaders) {
    throw new Error('Nao foi possivel capturar os headers de autorizacao do Mercado Farma.');
  }

  console.log(`Headers capturados! PDV: ${pdvId}`);

  async function fetchJson(url) {
    const res = await fetch(url, {
      headers: {
        ...capturedHeaders,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} em ${url}`);
    }
    return res.json();
  }

  // 1) Coletar EMS Marcas (Catálogo A a Z: id_marca=7)
  const emsItems = [];
  for (let pagina = 1; pagina <= 100; pagina++) {
    const url = `https://apigtw.mercadofarma.com.br/api/v1/catalogo/ponto_de_venda/${pdvId}/categoria/1/produtos?pagina=${pagina}&id_marca=7&limite=12`;
    const json = await fetchJson(url);
    const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.data?.produtos) ? json.data.produtos : []);
    if (!list.length) break;
    emsItems.push(...list);
    if (list.length < 12) break;
  }

  // 2) Coletar Pedido Massivo (Catálogo A-Z laranja — Multilab + EMS)
  const massivoItems = [];
  for (let pagina = 1; pagina <= 50; pagina++) {
    const url = `https://apigtw.mercadofarma.com.br/api/v2/pedido_massivo/catalogo/produtos?id_ponto_de_venda=${pdvId}&pagina=${pagina}&limite=100`;
    const json = await fetchJson(url);
    const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.data?.produtos) ? json.data.produtos : []);
    if (!list.length) break;
    massivoItems.push(...list);
    if (list.length < 100) break;
  }

  console.log(`EMS Marcas brutos: ${emsItems.length}`);
  console.log(`Pedido Massivo brutos: ${massivoItems.length}`);

  const extractInfo = (raw, defaultBrand) => {
    const nome = raw.nome || raw.descricao || raw.produto || raw.titulo || raw.name || '';
    const marca = raw.marca?.nome || raw.marca || raw.fabricante || raw.laboratorio || defaultBrand;
    const principio = raw.principio_ativo || raw.principioAtivo || raw.molecula || '';
    const ean = raw.ean || raw.codigo_barras || '';
    return {
      nome: String(nome).trim(),
      nome_norm: normalizeName(nome),
      marca: String(marca || defaultBrand).trim(),
      principio_ativo: String(principio || '').trim(),
      ean: String(ean || '').trim(),
    };
  };

  const emsMap = new Map();
  for (const item of emsItems) {
    const info = extractInfo(item, 'EMS MARCAS');
    if (info.nome_norm) emsMap.set(info.nome_norm, info);
  }

  const multilabMap = new Map();
  for (const item of massivoItems) {
    const info = extractInfo(item, 'MULTILAB');
    if (!info.nome_norm) continue;
    const marcaNorm = normalizeName(info.marca);
    if (marcaNorm.includes('EMS')) {
      if (!emsMap.has(info.nome_norm)) emsMap.set(info.nome_norm, { ...info, marca: 'EMS MARCAS' });
    } else {
      multilabMap.set(info.nome_norm, { ...info, marca: info.marca || 'MULTILAB' });
    }
  }

  const catalog = {
    updatedAt: new Date().toISOString(),
    ems_marcas: Array.from(emsMap.values()),
    multilab: Array.from(multilabMap.values()),
  };

  const outDir = path.resolve(process.cwd(), 'src', 'data');
  await fs.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, 'mercadoFarmaCatalog.json');
  await fs.writeFile(outPath, JSON.stringify(catalog, null, 2), 'utf8');

  console.log(`Salvo em ${outPath}`);
  console.log(`Total EMS Marcas: ${catalog.ems_marcas.length}`);
  console.log(`Total Multilab: ${catalog.multilab.length}`);
  if (catalog.ems_marcas.length) console.log('Exemplo EMS:', catalog.ems_marcas.slice(0, 3).map((x) => x.nome));
  if (catalog.multilab.length) console.log('Exemplo Multilab:', catalog.multilab.slice(0, 3).map((x) => x.nome));

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
