# Como rodar o @NexfarBot 24h gratis na Oracle Cloud (Always Free)

## 1. Criar a maquina gratuita (Always Free) na Oracle Cloud
1. No painel da Oracle Cloud, clique em **Compute → Instances → Create Instance**.
2. Em **Image and shape**:
   - **Image:** escolha **Ubuntu 24.04** (ou **22.04**).
   - **Shape:** escolha **VM.Standard.A1.Flex** *(Always Free — coloque 2 OCPUs e 12 GB de RAM; fica 100% gratis!)* ou **VM.Standard.E2.1.Micro** *(Always Free, 1 GB RAM)*.
3. Em **Add SSH keys**:
   - Clique em **Save private key** (salve o arquivo `.key` no seu PC — voce vai usar ele para acessar o servidor).
4. Clique em **Create** e aguarde aparecer o **Public IP address** (IP publico da maquina).

## 2. Enviar o projeto para o servidor (pelo PowerShell do seu Windows)
Substitua `CAMINHO\DA\CHAVE.key` e `IP_DO_SERVIDOR` pelos seus dados:

```powershell
# 1. Cria a pasta no servidor
ssh -i "CAMINHO\DA\CHAVE.key" ubuntu@IP_DO_SERVIDOR "mkdir -p ~/automacao-pedidos"

# 2. Copia o projeto (sem node_modules nem browser-profile)
scp -i "CAMINHO\DA\CHAVE.key" -r package.json .env.example setup-vps.sh src ubuntu@IP_DO_SERVIDOR:~/automacao-pedidos/
```

## 3. Ligar o bot 24h no servidor
Conecte via SSH:
```powershell
ssh -i "CAMINHO\DA\CHAVE.key" ubuntu@IP_DO_SERVIDOR
```

Dentro do servidor Ubuntu, rode:
```bash
cd ~/automacao-pedidos
cp .env.example .env
nano .env
```
No `nano`, preencha:
- `TELEGRAM_BOT_TOKEN=...`
- `ALLOWED_TELEGRAM_USER_ID=<SEU_ID_DO_TELEGRAM>`
- `GEMINI_API_KEY=...`
- `HEADLESS=true`
- `NEXFAR_EMAIL=seu_email_do_nexfar`
- `NEXFAR_PASSWORD=sua_senha_do_nexfar`

Salve no nano (`Ctrl+O`, `Enter`, `Ctrl+X`) e rode o instalador 1-clique:
```bash
chmod +x setup-vps.sh
./setup-vps.sh
```

> **IMPORTANTE:** Quando o bot estiver rodando na Oracle Cloud, **desligue o bot do seu PC** (nao podem rodar dois bots com o mesmo token do Telegram ao mesmo tempo).

## Comandos uteis no servidor
- Ver logs ao vivo: `pm2 logs nexfar-bot`
- Reiniciar o bot: `pm2 restart nexfar-bot`
- Parar o bot: `pm2 stop nexfar-bot`
