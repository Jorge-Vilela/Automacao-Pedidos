import { config } from '../config.js';
import { getOrOpenPage } from '../drivers/browser.js';

console.log('🌐 Abrindo Chrome persistente no Nexfar...');
const page = await getOrOpenPage(config.nexfarUrl, 'nexfar');
console.log(`✅ Aberto em: ${page.url()}`);
console.log('Faca login no Nexfar nessa janela. Mantenha o navegador aberto enquanto mapeamos os campos.');

// Mantem o processo vivo enquanto o navegador estiver aberto
await new Promise((resolve) => {
  page.context().on('close', resolve);
});
