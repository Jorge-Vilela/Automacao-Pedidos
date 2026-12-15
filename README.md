# Automacao de Pedidos (Telegram + Gemini + Playwright -> Nexfar & Mercado Farma)

Bot privado no Telegram que recebe pedidos de farmacias em **texto, foto ou audio**, extrai **Razao Social + medicamentos + quantidades** com IA e separa automaticamente:

- **Nexfar** (principal — portal web via Playwright)
- **Mercado Farma** (EMSMARCAS e MULTILAB — portal web via Playwright)

## Configuracao rapida

1. Preencha o arquivo `.env`:
   - `TELEGRAM_BOT_TOKEN`: gerado no `@BotFather` no Telegram (`/newbot`).
   - `GEMINI_API_KEY`: gerada gratuitamente em https://aistudio.google.com/apikey.
   - `NEXFAR_URL` e `MERCADO_FARMA_URL`: confirme os enderecos exatos que voce usa no navegador.
2. Rode o bot:
   ```powershell
   npm start
   ```
3. Mande `/start` para o seu bot no Telegram para descobrir seu ID numerico, cole em `ALLOWED_TELEGRAM_USER_ID` no `.env` e reinicie o bot.
4. Use `/navegador` (ou `npm run abrir-navegador`) para abrir o Chrome com sessao persistente e fazer login no Nexfar e no Mercado Farma.
