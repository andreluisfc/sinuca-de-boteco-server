# Sinuca de Boteco — Servidor Online

Servidor WebSocket leve em Node.js para salas públicas e privadas (com código e senha validada só no servidor), chat, mira ao vivo, tacadas, Tapa na Mesa, reações, Modo Edigar, skills secretas e sincronização da mesa.

## Subir no Render (plano grátis)
1. Crie um serviço **Web Service** no Render conectado a este repositório.
2. O arquivo `render.yaml` já configura tudo:
   - Build: `npm install`
   - Start: `npm start`
   - Health check: `/healthz`
3. Depois de publicado, copie o endereço `https://seu-app.onrender.com` (o WebSocket seguro fica em `wss://seu-app.onrender.com/ws`).

## Colocar o jogo no mesmo link (sem itch.io)
1. Exporte o projeto **Sinuca de Boteco** no **Godot 4.8** (Web/HTML5, com **Thread Support desligado**).
2. Coloque os arquivos exportados (`index.html`, `index.js`, `index.wasm`, `index.pck`, etc.) dentro da pasta `public/`.
3. Dê push no repositório: o Render republica e abre o jogo e as salas online no **mesmo endereço**!

## Testar localmente
```bash
npm install
npm test
```
