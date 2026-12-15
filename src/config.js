import path from 'node:path';
import 'dotenv/config';

export const config = {
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  allowedTelegramUserId: (process.env.ALLOWED_TELEGRAM_USER_ID || '').trim(),
  geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
  nexfarUrl: (process.env.NEXFAR_URL || 'https://mixfarma.nexfar.com.br/#/seller/client').trim(),
  mercadoFarmaUrl: (process.env.MERCADO_FARMA_URL || 'https://www.mercadofarma.com.br').trim(),
  browserProfileDir: path.resolve(process.env.BROWSER_PROFILE_DIR || './browser-profile'),
  headless: /^(1|true|yes|sim)$/i.test((process.env.HEADLESS || 'false').trim()),
  nexfarEmail: (process.env.NEXFAR_EMAIL || '').trim(),
  nexfarPassword: (process.env.NEXFAR_PASSWORD || '').trim(),
  mercadoFarmaUser: (process.env.MERCADO_FARMA_USER || '').trim(),
  mercadoFarmaPassword: (process.env.MERCADO_FARMA_PASSWORD || '').trim(),
};

export function validateConfig() {
  const missing = [];
  if (!config.telegramBotToken) missing.push('TELEGRAM_BOT_TOKEN');
  if (!config.geminiApiKey) missing.push('GEMINI_API_KEY');

  if (missing.length > 0) {
    throw new Error(
      `Variaveis obrigatorias faltando no arquivo .env: ${missing.join(', ')}.\n` +
      `Preencha o arquivo .env antes de iniciar o bot.`
    );
  }
}
