# Onda 2 — Contrato Backend → Frontend

Branch `onda2-backend` (repo `claude-zap`). Tickets: **01c808** (Drafts/Action Inbox), **ca4843** (resumo pós-ligação), **74f17a / 8e05b2 / 1bbfa0** (viewer noVNC do Computador ao Vivo), **0cb331** (semáforo de confiabilidade).

Convenções:
- O painel acessa a ponte pelo proxy `/api/bridge/<rota>`, que vira `/admin/<rota>`. Exemplo: `POST /api/bridge/drafts/ID/approve` chega como `POST /admin/drafts/ID/approve`. Neste documento as rotas aparecem como `/admin/...`.
- Os erros seguem o padrão `{ "error": "mensagem" }` e podem trazer campos extras (`code`, `draft`). O status HTTP vem do backend: 400 para validação, 404 quando não encontra, 409 para conflito ou idempotência.
- Eventos em tempo real chegam pelo SSE global `GET /admin/web/events` (proxy `/api/bridge/web/events`) e pelo SSE de cada chat `GET /admin/web/:hex/events`.

---

## 1. Drafts / Action Inbox — 01c808

### Modelo `Draft`
```json
{
  "id": "7bbdcfd2",
  "channel": "whatsapp",            // "whatsapp" | "email"
  "to": "5511988887777",            // e-mail quando channel=email
  "subject": "",                    // só e-mail
  "from": "",                       // e-mail: "agentmail" | "gmail"
  "body": "Oi João, confirmo amanhã às 10h!",
  "bot": "default",
  "chatId": "web:ab12cd34ef56",     // chat de origem (pode ser "")
  "note": "contexto curto",
  "kind": "third-party",            // "third-party" | "self" | "call-summary" | "other"
  "source": "agent",                // quem criou: agent | panel | call-summary ...
  "status": "draft",                // draft | scheduled | sending | sent | error | cancelled
  "scheduledAt": "",
  "created": "2026-12-05T11:11:01.792Z",
  "updated": "2026-12-05T11:11:02.332Z",
  "approvedAt": "…", "approvedVia": "panel",   // depois de aprovado
  "sentAt": "…", "sentVia": "panel",           // depois de enviado
  "attempts": 1,
  "delivery": { "chatId": "5511988887777@c.us" },  // e-mail: { "via": "agentmail-api", "messageId": "…" }
  "error": "…",                     // quando status=error
  "uncertain": true,                // envio interrompido por reinício: exige confirmResend
  "cancelledAt": "…",
  "log": [
    { "at": "…", "event": "created", "via": "agent" },
    { "at": "…", "event": "edited", "via": "panel" },
    { "at": "…", "event": "approved", "via": "panel" },
    { "at": "…", "event": "sending", "via": "panel", "attempt": 1 },
    { "at": "…", "event": "sent", "via": "panel", "chatId": "5511988887777@c.us" },
    { "at": "…", "event": "duplicate-blocked", "via": "panel", "key": "tap-2" }
  ]
}
```
Eventos possíveis no `log`: `created`, `edited`, `approved`, `sending`, `sent`, `error`, `duplicate-blocked`, `cancelled`, `reopened`, `interrupted`. O log guarda no máximo 30 entradas.

### Endpoints (painel)
- `GET /admin/drafts` lista os rascunhos, do mais novo para o mais antigo.
- `GET /admin/drafts/:id` traz um rascunho. **(novo)**
- `PATCH /admin/drafts/:id` edita `{to?, subject?, body?, note?, scheduledAt?, reopen?}`. Retorna 400 se o rascunho já foi enviado, está em envio ou foi cancelado (este último sem `reopen:true`).
- `POST /admin/drafts/:id/approve` é o **Aprovar & Disparar**. **(novo)**
- `POST /admin/drafts/:id/cancel` com `{reason?}` descarta o rascunho e mantém o histórico. **(novo)**
- `POST /admin/drafts/:id/send` é o envio legado, agora também idempotente. Aceita `{idempotencyKey?, confirmResend?}`.
- `DELETE /admin/drafts/:id` apaga de vez.
- `GET /admin/inbox` traz `.drafts` com os status `draft | scheduled | error | sending`.

#### Aprovar & Disparar
Request:
```http
POST /api/bridge/drafts/7bbdcfd2/approve
Idempotency-Key: 3f1c…            (opcional; também aceito no body)
{ "body": "texto final editado (opcional)", "to": "(opcional)", "subject": "(opcional)", "idempotencyKey": "3f1c…", "confirmResend": false }
```
Respostas:
- `200` com o draft (`status: "sent"`, `sentAt`, `delivery`, `log`) quando enviou agora.
- `200` com o draft e `"alreadySent": true` quando já tinha sido enviado. Nada é reenviado; trate como sucesso.
- `409 {"error":"envio já em andamento","code":"in_progress","draft":{…}}` quando houve duplo toque ou outra aba. Mostre "Enviando…" e aguarde o evento SSE.
- `409 {"code":"cancelled"}` quando o rascunho foi cancelado.
- `409 {"code":"uncertain","draft":{…}}` quando a ponte reiniciou no meio do envio e a mensagem pode ter chegado. Mostre o aviso "Talvez já tenha sido enviado. Reenviar mesmo assim?" e, se confirmar, reenvie com `{"confirmResend": true}`.
- `400 {"error":"…"}` quando o envio falhou (WAHA ou e-mail). O draft fica `status:"error"`, com `error` e entrada no `log`, e continua na Inbox para tentar de novo.
- `404` quando não existe.

Recomendação de UI: desabilite o botão no primeiro toque e gere um `idempotencyKey` (uuid) por toque. A garantia contra envio duplicado está no backend (lock em memória + status `sending` persistido + `sent` terminal).

### Deep link e notificações
- Push e ntfy de rascunho novo: `{ title: "Aprovar envio (WhatsApp|e-mail)", body, tag: "draft-<id>", url: "/#/inbox?draft=<id>", kind: "draft", draftId: "<id>", chatId }`.
- Push e ntfy de falha: `{ title: "Falha ao enviar rascunho", url: "/#/inbox?draft=<id>", kind: "draft", draftId }`.
- O painel (`mirrorToNtfy`) já converte `url` em `shortcuts://run-shortcut?name=Abrir%20Agent&input=text&text=inbox%3Fdraft%3D<id>`. O `/api/nav/go` aceita `?` e `=`, então o hash pendente chega como `#/inbox?draft=<id>`.
- **Frontend:** a rota `#/inbox` precisa ler `?draft=<id>`, rolar até o item, destacá-lo e abrir o editor/aprovação.
- A ponte deixou de exigir uma assinatura Web Push para chamar `/api/push/dispatch`. Agora o ntfy funciona mesmo sem assinatura (caso do WebApp no iPhone).
- O aviso no WhatsApp do dono também leva o link do painel para `/#/inbox?draft=<id>`.

### SSE global (`/admin/web/events`)
```json
{ "type": "draft", "id": "7bbdcfd2", "channel": "whatsapp", "to": "5511…", "status": "sent", "error": "(se houver)", "tag": "draft-7bbdcfd2", "url": "/#/inbox?draft=7bbdcfd2" }
```
É emitido na criação, edição, cancelamento, envio e falha. Basta recarregar `GET /admin/drafts/:id` ou atualizar o item local.

### Para os bots (já na ponte)
A instrução de sistema agora manda: "toda PRÉVIA para terceiros vira `POST /drafts` (com `chatId`, `bot` e `note`), sem texto solto e sem `/send`; o envio acontece na aprovação". Os agentes podem `GET /drafts/:id` e `POST /drafts/:id/cancel`. **Agentes não podem aprovar.**

---

## 2. Resumo pós-ligação — ca4843

### Quando é gerado
- Ligação WaCalls (`/calls/ai`, de saída ou recebida com atendimento automático) que chegou a ter transcrição.
- Ligação de voz do painel (Gemini Live, WS `/admin/voice/ws`) com pelo menos uma fala do usuário.
- Não é gerado quando não atenderam, recusaram, deu erro antes de conectar ou não houve transcrição.
- Roda em segundo plano depois do encerramento, normalmente em poucos segundos. Se o LLM falhar, o resumo heurístico entra no lugar (`engine:"heuristic"`, `fallback:true`) e o encerramento nunca é afetado.

### Onde aparece
- **Chat web de origem:** nova mensagem `assistant` com `provider: "call-summary"`, `text` em markdown (fallback de leitura) e `meta.card`:
```json
{
  "id": "msg-id", "role": "assistant", "provider": "call-summary", "bot": "default",
  "text": "📋 *Resumo da ligação* — …",
  "meta": {
    "callSummary": true,
    "summaryId": "a1b2c3d4",
    "aiCallId": "e5f6a7b8",
    "card": {
      "type": "call-summary",
      "version": 1,
      "summaryId": "a1b2c3d4",
      "callId": "e5f6a7b8",
      "source": "wacalls",               // "wacalls" | "voice-live"
      "direction": "outbound",           // "outbound" | "inbound" | "panel"
      "peer": "+5511984691018",          // voice-live: "Ligação no painel"
      "durationSec": 42,
      "status": "completed",
      "endedAt": "2026-12-05T11:20:00.000Z",
      "title": "Lembrete da reunião das 15h",
      "keyPoints": ["Reunião confirmada às 15h"],
      "decisions": ["Caio vai participar"],
      "nextSteps": [{ "text": "Enviar pauta da reunião", "owner": "Caio", "due": "hoje" }],
      "engine": "gemini:gemini-3.8-flash", // ou "heuristic"
      "fallback": false,
      "actions": [
        { "id": "ticket", "label": "Virar Ticket", "method": "POST", "endpoint": "/admin/call-summaries/a1b2c3d4/actions/ticket",
          "prefill": { "title": "Follow-up: …", "description": "…", "priority": "medium", "bot": "default", "chatId": "web:…" } },
        { "id": "draft", "label": "Criar Rascunho", "method": "POST", "endpoint": "/admin/call-summaries/a1b2c3d4/actions/draft",
          "prefill": { "channel": "whatsapp", "to": "5511984691018", "body": "Oi! Resumo da nossa ligação: …", "chatId": "web:…", "bot": "default", "note": "Resumo da ligação a1b2c3d4" } },
        { "id": "followup", "label": "Agendar follow-up", "method": "POST", "endpoint": "/admin/call-summaries/a1b2c3d4/actions/followup",
          "disabled": false,
          "prefill": { "at": "2026-12-06T09:00:00-03:00", "chatId": "web:…", "description": "Follow-up: …", "prompt": "…" } }
      ],
      "done": {
        "ticket": { "type": "ticket", "id": "f00d12", "title": "…", "url": "/#/board?ticket=f00d12", "at": "…" }
      }
    }
  }
}
```
- **Chat WhatsApp/Telegram de origem:** o texto do resumo é enviado no próprio chat (com link do painel). O mesmo card entra na **sessão espelho** do painel (`web:` mirror) e aparece no Chat do painel.
- **Delegação/tarefa ou sem chat:** o resumo é só armazenado (`GET /admin/call-summaries`) e gera push.
- Para converter o `endpoint` do card no proxy: troque o prefixo `/admin/` por `/api/bridge/`.
- `actions[].disabled: true` vem com `disabledReason` (follow-up sem chat válido para agendar).

### Endpoints
- `GET /admin/call-summaries?chatId=<id>` devolve uma lista de `CallSummaryView` (`{…summary, text, card}`). Filtra pelo chat de origem ou pela sessão espelho onde foi postado.
- `GET /admin/call-summaries/:id` devolve um `CallSummaryView`.
- `POST /admin/call-summaries/:id/actions/:action`, com `action` em `ticket | draft | followup`.
  - Body: overrides opcionais do `prefill` (ex.: `{ "title": "…", "priority": "high" }`, `{ "to": "55…", "body": "…" }`, `{ "at": "ISO", "prompt": "…" }` ou `{ "cron": "0 9 * * 1" }`). Use `"again": true` para repetir uma ação já feita.
  - `200 { ok: true, action, result, summary }`, onde `result` é um destes:
    - ticket: `{ type: "ticket", id, title, url: "/#/board?ticket=<id>", at }`
    - draft: `{ type: "draft", id, status, url: "/#/inbox?draft=<id>", at }` (o rascunho segue o fluxo da seção 1)
    - followup: `{ type: "schedule", id, at, cron, url: "/#/schedules", at }`
  - Idempotente: repetir a ação devolve `200 { alreadyDone: true, action, result, summary }` sem criar outro item.
  - `400` para ação inválida, rascunho sem `to` ou follow-up sem chat. `404` quando o resumo não existe.
- Depois de cada ação, a mensagem do card é atualizada no chat e chega pelo SSE do chat como `{ type: "update", id: <msgId>, patch: { meta: { …card com done atualizado } } }`. Use `card.done.<acao>` para trocar o botão por "✓ Ticket #id" (com link para `result.url`).
- `GET /calls/ai/:id` (local) agora traz `callSummaryId`.

### SSE global e push
- `{ "type": "call-summary", "id": "<summaryId>", "chatId": "web:…", "title": "…", "url": "/#/chat/<hex>" }`
- Push e ntfy: `{ title: "Resumo da ligação", body: "<título> · N próximo(s) passo(s)", tag: "call-summary-<id>", url: "/#/chat/<hex>" | "/#/inbox", kind: "call-summary" }`

### Variáveis de ambiente (opcionais)
`CALL_SUMMARY=off` desliga. `CALL_SUMMARY_MODEL=gemini-3.8-flash,gemini-2.5-flash` define os modelos, tentados em ordem. Também existem `CALL_SUMMARY_TIMEOUT_MS=45000`, `CALL_SUMMARY_API_BASE` e `CALL_SUMMARY_NOTIFY=off` (este último não envia o texto no WhatsApp de origem).

---

## 3. Viewer noVNC ↔ painel (postMessage) — 74f17a, 8e05b2, 1bbfa0

O viewer é o iframe `GET /admin/computer/viewer` (proxy do painel). Toda mensagem é **same-origin**: o viewer só aceita `e.source === parent && e.origin === location.origin` e só posta para `location.origin`. Os campos `id` são opcionais e, quando enviados, voltam no ack.

### 3.1 Viewer → painel

**`computer-connecting`** (74f17a) é enviado ao iniciar e a cada reconexão.
```json
{ "type": "computer-connecting", "attempt": 2, "reconnect": true }
```

**`computer-connected`** é enviado quando o VNC conecta.
```json
{ "type": "computer-connected", "fb": { "w": 1280, "h": 800 }, "attempt": 2 }
```

**`computer-disconnected`** (74f17a) é enviado na queda. O viewer tenta de novo sozinho depois de `reconnectInMs` e emite `computer-connecting`.
```json
{ "type": "computer-disconnected", "clean": false, "attempt": 2, "reconnectInMs": 2000 }
```

**`computer-canvas-rect`** é emitido em resize, conexão e queda, e também como resposta a `computer-rect-request`.
```json
{ "type": "computer-canvas-rect",
  "connected": true,
  "rect": { "left": 10, "top": 20, "width": 640, "height": 400 },  // null quando desconectado
  "fb": { "w": 1280, "h": 800 },                                    // resolução REAL do desktop remoto
  "viewport": { "x": 0, "y": 0, "w": 1280, "h": 800 },              // região do fb visível no rect (novo)
  "scale": 0.5 }                                                    // px CSS por px do fb (novo)
```
Para mapear uma coordenada do fb para a tela (cursor ao vivo): `left + (fbX - viewport.x) * rect.width / viewport.w`, e o mesmo para Y. No modo "Ajustar", `viewport` cobre o fb inteiro, então a fórmula antiga (`rect.width / fb.w`) continua valendo.

Status de UI sugerido: `computer-connecting` com `attempt === 1` mostra o skeleton "Conectando…". Com `reconnect: true` mostra "Reconectando…". `computer-connected` ou `canvas-rect.connected` mostra "Conectado · {fb.w}x{fb.h}". Depois de `computer-disconnected`, se não vier `connecting` em cerca de 2,5 s, mostre "Desconectado".

**`computer-view-state`** é o estado completo. É enviado em toda mudança de zoom, modo de ponteiro ou viewOnly, no fim de um gesto de pan e como resposta a `computer-state-request`.
```json
{ "type": "computer-view-state",
  "connected": true, "connecting": false, "attempt": 1, "viewOnly": false,
  "fb": { "w": 1280, "h": 800 },
  "viewport": { "x": 320, "y": 200, "w": 640, "h": 400 },
  "zoom": { "mode": "scale", "scale": 1, "fitScale": 0.5, "min": 0.25, "max": 4 },  // mode: "fit" | "scale"
  "pointerMode": "touch",          // "touch" | "pan" | "right"
  "rightSticky": false }
```

**`computer-key-ack`** (8e05b2) responde a `computer-key` e `computer-shortcut`.
```json
{ "type": "computer-key-ack", "id": "k1", "key": "Escape", "ok": true }
{ "type": "computer-key-ack", "id": "k2", "combo": "cmd+v", "ok": true }
{ "type": "computer-key-ack", "key": "Foo", "ok": false, "error": "unknown_key" }   // readonly | unknown_key | unknown_modifier | invalid_combo
```

**`computer-clipboard-ack`** (8e05b2):
```json
{ "type": "computer-clipboard-ack", "id": "c1", "ok": true, "mode": "clipboard", "chars": 9, "pasted": true }
{ "type": "computer-clipboard-ack", "ok": false, "error": "too_long", "max": 20000 }  // invalid_text | empty | too_long | disconnected | readonly
```

**`computer-pointer-ack`** (1bbfa0) é enviado depois do clique direito no modo `right`.
```json
{ "type": "computer-pointer-ack", "action": "right-click", "ok": true }
```

### 3.2 Painel → viewer

As mensagens que já existiam continuam iguais: `viewOnly {value}`, `computer-focus`, `computer-keyboard {action:"open"}`, `computer-type {text}` e `computer-rect-request`.

Conexão (74f17a):
```js
iframe.contentWindow.postMessage({ type: 'computer-state-request' }, location.origin) // -> computer-view-state + canvas-rect
iframe.contentWindow.postMessage({ type: 'computer-reconnect' }, location.origin)     // força nova conexão agora
```

Teclas especiais e clipboard (8e05b2):
```js
post({ type: 'computer-key', key: 'Escape', id: 'k1' })
// key: Escape|Esc, Tab, Enter, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight,
//      Home, End, PageUp, PageDown, F1..F12, ou 1 caractere ('a', '1', 'é')
// modifiers (opcional): ['ctrl'|'cmd'|'meta'|'shift'|'alt'|'option']
post({ type: 'computer-key', key: 'Tab', modifiers: ['shift'] })
post({ type: 'computer-shortcut', combo: 'ctrl+a', id: 'k2' })   // também 'cmd+c', 'Ctrl+V', 'ctrl+shift+t'
post({ type: 'clipboard', text: 'texto', id: 'c1' })              // só define o clipboard remoto
post({ type: 'clipboard', text: 'texto', paste: true })           // define e envia Ctrl+V (colar no campo focado)
post({ type: 'clipboard', text: 'senha ção 😀', mode: 'type' })   // digita tecla a tecla (Unicode seguro)
```
- No remoto (Linux/Chromium), `cmd`/`meta` vira **Control**, então Cmd+C/V/A do iPhone e do Mac funcionam.
- O clipboard VNC (ClientCutText) é Latin-1 em servidores sem a extensão de clipboard estendido. Para texto com emoji ou caracteres fora do Latin-1, use `mode: 'type'`. Uma sugestão para o botão "Colar": usar `paste: true` e cair para `mode: 'type'` se o texto tiver caractere acima de U+00FF.
- Limite de 20000 caracteres. Mensagens não-string, vazias ou com o viewer em viewOnly são recusadas com ack `ok:false`.
- O campo de texto interno do viewer já envia com Enter.

Zoom e modo de ponteiro (1bbfa0):
```js
post({ type: 'computer-zoom', action: 'fit' })          // Ajustar à tela (padrão)
post({ type: 'computer-zoom', action: '100' })          // 100% (1 px fb = 1 px CSS); 'reset' é sinônimo
post({ type: 'computer-zoom', action: 'in' })           // x1.25 (ou { step: 1.5 })
post({ type: 'computer-zoom', action: 'out' })          // ÷1.25; abaixo do fit volta para 'fit'
post({ type: 'computer-zoom', action: 'set', scale: 2 })// 0.25..4 (para pinça feita no painel, se preferir)
post({ type: 'computer-pointer-mode', mode: 'touch' })  // padrão: toques/cliques vão para o remoto (noVNC: 2 dedos = clique direito)
post({ type: 'computer-pointer-mode', mode: 'pan' })    // arrastar move a área ampliada, pinça = zoom local; NENHUM clique remoto
post({ type: 'computer-pointer-mode', mode: 'right' })  // o próximo toque/clique vira clique direito e depois volta ao modo anterior
post({ type: 'computer-pointer-mode', mode: 'right', sticky: true }) // fica em clique direito até trocar
post({ type: 'computer-pan', dx: 100, dy: 0 })          // pan programático (px CSS) quando há zoom
```
- O zoom usa a escala interna do noVNC com o viewport recortado (não usa CSS transform), então o mapeamento do clique (`absX/absY`) continua exato em qualquer zoom.
- A pinça é tratada **dentro do iframe** no modo `pan`. No modo `touch`, gestos de 2 dedos continuam indo para o remoto (scroll). Por isso o alternador Toque/Pan do mobile deve ficar visível sempre que houver zoom.
- Depois de cada mudança chega um `computer-view-state`. Use `zoom.mode`, `zoom.scale` e `pointerMode` para o estado ativo dos botões. O controle "Ajustar" fica ativo quando `zoom.mode === 'fit'`.

---

## 4. Semáforo de confiabilidade — 0cb331

Protótipo aprovado: `proto-onda2/p2-semaforo.html`. Regra de UI: **com `healthy: true` o semáforo não aparece**. Só existe faixa/pílula quando `alerts.length > 0`.

### `GET /admin/reliability`
Leve e próprio para polling (sugestão: a cada 60 s e ao voltar o foco da aba). A ponte não chama APIs externas aqui. Ela só lê o estado em memória (rotinas, cache de uso dos provedores) e alguns arquivos locais pequenos (fim do `audit.log`, `rclone.conf` e `credential-expiry.json`). O resultado fica em cache por `RELIABILITY_CACHE_MS` (padrão 45 s).

Query (opcional):
- `fresh=1`: ignora o cache. Use só em "Atualizar" manual.
- `all=1`: inclui `all[]` com todos os alertas, inclusive os silenciados.

Resposta 200:
```json
{
  "healthy": false,
  "severity": "err",
  "checkedAt": "2026-12-05T12:00:00.000Z",
  "cacheMs": 45000,
  "alerts": [
    {
      "id": "quiet:35689e",
      "category": "quiet",
      "severity": "err",
      "short": "Rotina quiet \"ms-rewards\" falhou 2x seguidas (última há 18 min)",
      "title": "Rotina quiet com falhas consecutivas",
      "detail": "A rotina silenciosa #35689e (ms-rewards, cron 0 6 * * *) falhou nas últimas 2 execuções. …",
      "log": "[2026-12-05T09:00:14Z] 35689e schedule status=error\nError: ETIMEDOUT …",
      "action": { "label": "Abrir rotina e log", "href": "/#/schedules?id=35689e", "type": "open-routine", "targetId": "35689e" },
      "secondary": { "label": "Rodar agora", "type": "run-routine", "targetId": "35689e", "method": "POST", "endpoint": "/admin/schedules/35689e/run" },
      "since": "2026-12-04T09:00:14.000Z",
      "count": 2
    }
  ],
  "snoozed": [ { "id": "token:rclone:gphotos", "category": "token", "until": "2026-12-05T18:00:00.000Z" } ]
}
```
Estado saudável: `{ "healthy": true, "severity": "ok", "alerts": [], "snoozed": [...], "checkedAt", "cacheMs" }`.

Campos de cada alerta:
- `id`: estável. Use como chave React e para silenciar. Formatos: `quiet:<scheduleId>`, `provider:failover:<provedor>`, `provider:limit:<provedor>:<janela>` e `token:<id>`. Os tokens do rclone usam `token:rclone:<remote>`.
- `category`: `quiet`, `provider` ou `token`. Rótulos sugeridos: "Rotina quiet", "Provedor IA" e "Credencial".
- `severity`: `warn` (amarelo) ou `err` (vermelho). `severity` no topo da resposta é o pior caso (`ok`, `warn` ou `err`).
- `short`: texto da faixa ou pílula. `title` e `detail` são para o card. `log` é opcional e vai no "Detalhe" (`<pre>`).
- `action`: o CTA principal. Navegue para `href`, que é um hash do painel. `type` serve para ícone e telemetria (`open-routine`, `switch-provider` ou `renew-token`). `targetId` aponta o recurso.
- `secondary` (opcional): a ação secundária do card. Se tiver `endpoint` e `method`, chame `POST /api/bridge/<endpoint sem /admin>`, por exemplo "Rodar agora" em `/admin/schedules/:id/run`. Senão, navegue para `href` (`/#/usage` ou `/#/envs`).
- `since`: ISO. Em `quiet` é a 1ª falha da sequência. Em `provider` é o 1º failover da janela ou a coleta do uso. Em `token` é a data de expiração (igual a `expiresAt`). Para "há X / expira em X", calcule pelo `since`, ou use o texto que já vem pronto em `short`.
- `count` (quiet e failover): número de falhas consecutivas ou de failovers. `expiresAt` (token): ISO.
- Ordem: primeiro os `err`, depois os `warn`, e dentro de cada grupo os mais recentes primeiro. `alerts[0]` é o destaque da faixa.

Regras de cada categoria (limiares configuráveis por env):
- **quiet**: rotina com `quiet` ou `nudge` ativo e não pausada, cuja última execução terminada deu `error` nas últimas 48 h (`RELIABILITY_QUIET_WINDOW_H`). Uma falha dá `warn`, duas ou mais seguidas dão `err`. Uma execução `ok` ou `quiet` depois do erro limpa o alerta. Execuções `queued`, `running` e `deferred` são ignoradas.
- **provider**:
  - failover (`provider-failover` no `audit.log`) nos últimos 60 min (`RELIABILITY_FAILOVER_WINDOW_MIN`): `warn`, ou `err` a partir de 3 failovers;
  - janela de uso já em cache (Claude 5h e semanais, grupos do Antigravity) com 90% ou mais (`RELIABILITY_PROVIDER_WARN_PCT`): `warn`, ou `err` a partir de 100%. Janelas que já resetaram são ignoradas. O cache é preenchido quando alguém abre Uso ou Provedores e pelo roteador automático. Este endpoint não força a consulta.
- **token**: alerta quando faltam 48 h ou menos para expirar (`RELIABILITY_TOKEN_WARN_H`): `warn`, ou `err` com menos de 6 h ou já expirado. Há duas fontes:
  1. o registro manual `DATA_DIR/credential-expiry.json`, no formato `[{ "id": "gdrive", "label": "Google Drive (gdrive:)", "expiresAt": "ISO", "href": "/#/computer", "note": "…" }]`;
  2. os remotes do rclone (`~/.config/rclone/rclone.conf` ou `RCLONE_CONFIG`) listados em `RELIABILITY_TESTING_REMOTES` (padrão `gphotos`). São apps OAuth do Google em modo Testando, e a validade estimada é a 1ª vez que a ponte viu o refresh token atual + 7 dias (`RELIABILITY_TESTING_TTL_DAYS`). Quando o remote é reautorizado, a contagem recomeça. Só um hash do token é guardado, nunca o token. Limitação: no 1º deploy a contagem começa no boot, porque não há como saber quando o token foi emitido. Para um prazo exato, cadastre o token no `credential-expiry.json`. A ação abre `/#/computer` (reautorização pelo Computador ao Vivo) com `targetId: "rclone:<remote>"`.

### Silenciar (snooze 6h)
- `POST /admin/reliability/snooze` com o corpo `{ "id": "<alert.id>", "hours": 6 }`. `hours` é opcional (padrão 6, mínimo 0.25, máximo 168). A resposta é `{ ok, id, until, ...mesma visão do GET }`, já sem o alerta. 400 se faltar `id`.
- `DELETE /admin/reliability/snooze/<id>` (id com URL-encode, por exemplo `quiet%3A35689e`) ou `DELETE /admin/reliability/snooze/all`: reativa o alerta e devolve a visão atualizada.
- O silêncio é **por alerta**, persiste no servidor (vale em todos os dispositivos e sobrevive a reinício) e expira sozinho. Um alerta silenciado não entra em `alerts` nem em `healthy`, e aparece em `snoozed`.
- O botão "Silenciar 6h" do protótipo chama esse POST e usa a resposta direto, sem refazer o GET.

### Teste
`test/reliability-test.mjs`: estado saudável, os 3 cenários, ordem e severidade, cache e `fresh=1`, snooze, unsnooze e persistência, reautorização do rclone e não vazamento do refresh token.

