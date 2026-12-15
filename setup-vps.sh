#!/usr/bin/env bash
set -euo pipefail

echo "=== 1/6 Configurando 2GB de swap (garante folga para o Chromium em VMs de 1GB RAM) ==="
if [ ! -f /swapfile ]; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "=== 2/6 Atualizando sistema Ubuntu ==="
sudo apt-get update -y

echo "=== 3/6 Instalando Node.js 22 LTS (se necessario) ==="
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v
npm -v

echo "=== 3/5 Instalando dependencias do projeto ==="
npm install

echo "=== 4/5 Instalando Chromium do Playwright e bibliotecas do sistema ==="
npx playwright install chromium
sudo npx playwright install-deps chromium

echo "=== 5/5 Instalando PM2 para manter o bot 24h no ar ==="
sudo npm install -g pm2

if [ ! -f .env ]; then
  cp .env.example .env
  echo ""
  echo "ATENCAO: Criei o arquivo .env a partir do .env.example."
  echo "Edite o .env (nano .env) com HEADLESS=true, TELEGRAM_BOT_TOKEN, ALLOWED_TELEGRAM_USER_ID, GEMINI_API_KEY, NEXFAR_EMAIL e NEXFAR_PASSWORD."
  echo "Depois rode: pm2 start src/index.js --name nexfar-bot && pm2 save && pm2 startup"
  exit 0
fi

pm2 delete nexfar-bot >/dev/null 2>&1 || true
pm2 start src/index.js --name nexfar-bot
pm2 save
echo ""
echo "=== PRONTO! Bot rodando 24h no PM2 ==="
echo "Para ver os logs em tempo real: pm2 logs nexfar-bot"
echo "Para iniciar automatico se o servidor reiniciar, rode o comando exibido abaixo:"
pm2 startup
