# Streamae

Compartilhamento de tela pelo computador host. Os amigos só abrem um link no navegador.

> Eu executo o host neste Windows; meus amigos só recebem um link e assistem.

Hoje isso é `npm run share` (túnel + app Electron). Ainda não há instalador `.exe`. O servidor de signaling troca apenas sala, SDP e ICE. O vídeo e o áudio vão direto do host para cada espectador via WebRTC. Não há cadastro, chat, câmera, microfone nem instalação no viewer.

## Arquitetura

```text
                   ┌─────────────────────┐
                   │ Signaling Server    │
                   │ Sala / SDP / ICE    │
                   └──────────┬──────────┘
                              │ signaling
              ┌───────────────┴───────────────┐
              ▼                               ▼
     ┌─────────────────┐             ┌─────────────────┐
     │ Desktop Host    │             │ Browser Viewer  │
     │ Tela / janela   │   WebRTC    │ Chrome/Edge/FF  │
     │ Áudio WASAPI    │────────────▶│ Vídeo + áudio   │
     │ Electron        │             │                 │
     └─────────────────┘             └─────────────────┘
```

O host captura **tela inteira** ou **janela específica**, e o áudio que você escolhe no mixer da transmissão. Os espectadores entram em:

```text
http://127.0.0.1:8787/room/ABCD-1234
```

ou, com túnel / produção:

```text
https://seu-dominio/room/ABCD-1234
```

## Por que Electron no host

O diagrama original citava Tauri. O host usa Electron pelo mesmo protocolo WebRTC/signaling, pelos seguintes motivos:

- O seletor nativo de telas e janelas com miniatura (`desktopCapturer`) permite escolher a fonte dentro do app, sem depender de “compartilhar uma aba do Chrome”.
- A captura e o encode usam o Chromium — a mesma pilha WebRTC do Chrome/Edge, sem retransmitir mídia no servidor.
- Tauri/WebView2 não expõe um equivalente estável de `chromeMediaSourceId`. A alternativa seria um encoder nativo (Rust + H264/VP8), que exige toolchain MSVC e duplicaria o caminho de mídia.
- Rust/MSVC não estão disponíveis neste ambiente; Electron entrega o fluxo desejado sem sacrificar qualidade.

Não existe um segundo sistema de streaming. Host e viewer compartilham `@streamae/shared`.

Não há cliente desktop obrigatório para espectadores. Um viewer desktop só faria sentido se o navegador falhasse de forma clara — o que não é o caso com WebRTC em Chrome, Edge e Firefox.

## Requisitos

- Node.js 20+
- Windows 10/11 para o **host** (o viewer é Chrome, Edge ou Firefox)
- .NET Framework 4.x (já vem no Windows 10) — na primeira captura de áudio o host compila um helper WASAPI
- Internet no PC do host para `npm run share` (Cloudflare) e, na primeira vez, para baixar NAudio/`cloudflared`

## Comandos

| Comando | O que sobe |
| --- | --- |
| `npm run share` | Túnel HTTPS + host Electron (usar para amigos na internet) |
| `npm run dev` | Signaling + viewer em `http://127.0.0.1:8787` (LAN/local) |
| `npm run dev:host` | Só o aplicativo Electron |
| `npm run dev:public` | Só o túnel + signaling (sem o host) |

`npm run share` e `npm run dev` não podem usar a porta **8787** ao mesmo tempo.

## Desenvolvimento local

```bash
npm install
npm run dev
```

Em outro terminal:

```bash
npm run dev:host
```

Isso sobe:

| Processo | Endereço |
| --- | --- |
| Signaling + viewer | `http://127.0.0.1:8787` |
| UI do host (só o Electron) | `http://127.0.0.1:5174` |

Fluxo:

1. No host, clique em **Criar sala** (signaling padrão: `ws://127.0.0.1:8787/ws`).
2. Escolha **Áudio da transmissão** (se o Discord estiver tocando, o padrão é *todo o sistema, sem Discord*).
3. Escolha uma tela ou janela.
4. **Abrir viewer** testa neste PC; **Copiar link** é o endereço para outros.
5. No navegador do espectador, se o vídeo aparecer mudo, clique em **Ativar áudio**.

Para validar dois viewers: abra o mesmo link no Chrome e no Edge, ou em duas janelas anônimas.

## Amigos pela internet (túnel HTTPS)

Não precisa que o amigo esteja na sua rede. O Cloudflare Quick Tunnel (grátis, sem conta) cria um `https://….trycloudflare.com` que aponta para este PC. O espectador só abre o link no navegador.

1. Encerre o `npm run dev` se estiver usando a porta `8787`.
2. Neste computador, com internet:

```bash
npm run share
```

Isso sobe o túnel HTTPS e o aplicativo host juntos. A primeira vez baixa o `cloudflared` e pode levar um minuto. No terminal aparece:

```text
Público: https://algo-aleatorio.trycloudflare.com
```

3. No host, **Criar sala**, áudio, tela, **Copiar link**
4. Envie o link `https://….trycloudflare.com/room/ABCD-1234`

O Electron deve continuar no signaling `ws://127.0.0.1:8787/ws` (o padrão). Quem entra pelo túnel consegue assistir, mas não criar sala — o Cloudflare chega como localhost, então o servidor exige conexão local *sem* cabeçalhos de proxy, ou o token impresso no terminal.

Os dois processos ainda podem ser iniciados separados (`npm run dev:public` e, em outro terminal, `npm run dev:host`).

O signaling (sala/SDP/ICE) passa pelo túnel em HTTPS/WSS. O vídeo continua WebRTC direto do host para o amigo. O túnel **não** retransmite o vídeo.

O endereço `trycloudflare.com` muda a cada vez que o túnel sobe. Sempre copie o link da sala atual. Túnel nomeado (conta Cloudflare + domínio fixo) é outro caminho, ainda no plano gratuito.

Host e viewer mandam ping no WebSocket para o túnel não cortar a sala por ociosidade. Se o socket ainda cair, o viewer tenta reconectar sozinho.

Se a página abrir e ficar em “Conectando…”, o HTTP funcionou e o NAT está bloqueando o P2P — aí entra TURN (veja a seção Internet).

## Rede local (outros computadores)

O servidor escuta em `0.0.0.0` e imprime os IPs da máquina ao iniciar.

No host, use **Abrir viewer** para testar neste computador (`http://127.0.0.1:8787/room/...`). O link de amigos usa o IP da LAN, por exemplo `http://192.168.0.10:8787/room/ABCD-1234`.

O espectador precisa estar **na mesma rede IP** do adaptador que gerou o link. Ethernet nos dois PCs não garante isso: o que importa é o IPv4 de cada um. Se o host é `192.168.15.11`, o amigo precisa ser `192.168.15.x` e conseguir abrir `http://192.168.15.11:8787/health`. Casas diferentes, outro roteador ou outra faixa (`192.168.0.x`, `192.168.1.x`) nunca alcançam um IP `192.168.x` — mesmo com cabo e firewall desligado. Nesse caso o caminho é um túnel/VPN/HTTPS público, não o link local.

No computador dos amigos:

1. Mesma rede Wi-Fi/cabo.
2. Abrir o link com o **IP local** do host, não `localhost`.
3. No **computador que está compartilhando** (não no dos amigos), liberar a porta **8787** no firewall se a página não carregar. Veja a seção abaixo.

### Liberar a porta 8787 no firewall (Windows)

Isso só é necessário para **outros computadores** na mesma rede. Neste PC, use **Abrir viewer** (`127.0.0.1`); o firewall não entra nessa rota.

O Windows bloqueia conexões **de entrada**. O amigo tenta abrir `http://SEU-IP:8787/...`; se a porta estiver fechada, o Chrome mostra *conexão recusada* ou *tempo esgotado*. A regra precisa existir no PC do **host**.

**Opção A — PowerShell como administrador** (mais rápido):

1. Menu Iniciar → digite `PowerShell`.
2. Clique com o botão direito em **Windows PowerShell** → **Executar como administrador**.
3. Cole:

```powershell
New-NetFirewallRule -DisplayName "Streamae (TCP 8787)" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -Profile Private
```

`Private` cobre Wi-Fi/rede doméstica. Se a rede estiver marcada como pública:

```powershell
New-NetFirewallRule -DisplayName "Streamae (TCP 8787)" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -Profile Private,Public
```

Para conferir:

```powershell
Get-NetFirewallRule -DisplayName "Streamae (TCP 8787)"
```

Para remover depois:

```powershell
Remove-NetFirewallRule -DisplayName "Streamae (TCP 8787)"
```

**Opção B — interface gráfica:**

1. `Win + R`, digite `wf.msc`, Enter.
2. **Regras de entrada** → **Nova regra…**
3. **Porta** → Avançar.
4. **TCP**, **Portas locais específicas:** `8787` → Avançar.
5. **Permitir a conexão** → Avançar.
6. Marque **Particular** (e **Público** só se a rede Wi-Fi estiver como pública) → Avançar.
7. Nome: `Streamae (TCP 8787)` → Concluir.

Não é preciso abrir as portas `5173` (Vite do viewer em `npm run dev`) nem `5174` (UI do Electron). Amigos na LAN usam só a **8787**.

O vídeo WebRTC (UDP em portas altas) em geral **não** precisa de regra extra na LAN: o host inicia a sessão e o firewall do Windows costuma permitir o retorno. Se o viewer abrir a página mas ficar em “Conectando…” para sempre, aí o bloqueio já é NAT/WebRTC, não essa porta HTTP.

WebRTC em HTTP fora de `localhost` pode ser bloqueado pelo Chrome/Edge.

Opções, da mais simples à mais correta:

1. Testar primeiro no mesmo computador com **Abrir viewer**.
2. Marcar a origem em `chrome://flags/#unsafely-treat-insecure-origin-as-secure`  
   exemplo: `http://192.168.0.10:8787`
3. Usar HTTPS local com [mkcert](https://github.com/FiloSottile/mkcert):

```bash
mkcert -install
mkcert localhost 127.0.0.1 192.168.0.10
```

```powershell
$env:SSL_CERT="C:\caminho\localhost+2.pem"
$env:SSL_KEY="C:\caminho\localhost+2-key.pem"
$env:PUBLIC_URL="https://192.168.0.10:8787"
npm start
```

Com HTTPS, o viewer compilado e o WebSocket (`wss://`) ficam no mesmo servidor. O host Electron continua sendo um processo à parte (`npm run dev:host`), com **Servidor de signaling** em `wss://192.168.0.10:8787/ws`.

## Internet

Para amigos fora da sua rede, o caminho curto é `npm run share`. Em produção própria:

| Requisito | Por quê |
| --- | --- |
| **HTTPS** | Chrome/Edge exigem contexto seguro para WebRTC fora de localhost. |
| **WSS** | O viewer usa `wss://` automaticamente em páginas HTTPS. |
| **STUN** | Descobre o IP público de cada peer. Já vem com `stun.l.google.com` e `stun.cloudflare.com`. |
| **TURN** | Relê só o caminho de rede quando o NAT impede P2P (4G, CGNAT, redes corporativas). O TURN **não** deve ser um SFU de vídeo; é fallback de conectividade. |
| **HOST_TOKEN** | Só o app neste PC cria sala. Se o Electron conectar em `wss://seu-dominio/ws` (não em `127.0.0.1`), cole o token do terminal no campo **Token do host**. |

Exemplo de produção atrás do Caddy:

```caddyfile
share.exemplo.com {
  reverse_proxy 127.0.0.1:8787
}
```

```powershell
$env:PUBLIC_URL="https://share.exemplo.com"
$env:HOST_TOKEN="um-segredo-longo"
$env:TURN_URL="turn:turn.exemplo.com:3478"
$env:TURN_USERNAME="streamae"
$env:TURN_CREDENTIAL="segredo"
npm run build
npm start
```

No host desktop, o campo **Servidor de signaling** deve ser `wss://share.exemplo.com/ws`, e **Token do host** o mesmo `HOST_TOKEN`. O Electron ainda precisa estar rodando neste Windows (`npm run dev:host`).

Sem TURN, muitos pares ainda conectam via STUN. Se o viewer ficar em “Conectando…” para sempre, falta TURN.

## Deploy do signaling

```text
npm run build
npm start
```

`npm run build` gera o viewer estático e a UI do host; o servidor de signaling continua rodando via `tsx`. `npm start` **não** abre o aplicativo de captura — só o signaling + a página de assistir na porta `8787`:

```text
Desktop Host (Electron)  →  signaling  →  gera https://dominio/room/ABCD-1234
Amigos abrem o link no navegador
```

Não há banco, filas nem CDN obrigatória. O viewer é uma SPA estática; o único processo de backend é o signaling.

Variáveis úteis: veja `.env.example`.

## Estrutura

```text
apps/host       aplicativo desktop (captura de tela + WASAPI + WebRTC)
apps/viewer     página de assistir (Chrome, Edge, Firefox)
apps/server     salas, SDP, ICE, túnel; não transporta vídeo
packages/shared protocolo e sessões WebRTC usadas pelos dois clientes
```

## Limites conscientes

- Até 10 espectadores por sala (cada um recebe um fluxo P2P do host).
- O áudio é o do **Windows do host** (WASAPI loopback), não o microfone do espectador. Dá para mandar o mixer completo, excluir um app (Discord, etc.) ou só um aplicativo.
- O loopback do Chromium no Electron falha neste Windows (Voicemod/dispositivos virtuais); o helper nativo é o caminho que funciona.
- Se o Chrome bloquear autoplay, o espectador usa **Ativar áudio**.
- Safari não é alvo inicial.
- O host precisa permanecer ligado; se ele sair, a sala fecha.
- Não há `.exe` empacotado ainda: outro PC precisa de Node e deste repositório (ou de um build Electron futuro).
