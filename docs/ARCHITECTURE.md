# DrivePad: arquitetura e plano de implementação

Este documento registra a análise dos requisitos, os riscos identificados, as estruturas de dados, os fluxos principais e as decisões técnicas. Ele é atualizado ao fim de cada fase.

## 1. Riscos arquiteturais identificados

| # | Problema | Decisão |
|---|----------|---------|
| R1 | O escopo `drive.file` só enxerga arquivos **criados pelo próprio app** (mesmo Client ID). Um arquivo criado à mão na pasta do Drive não aparece. | Aceito: é o escopo mínimo e funciona entre dispositivos, porque todos usam o mesmo Client ID. Fica documentado para o usuário. Importar arquivos externos, se um dia for necessário, deve usar o Google Picker, que concede acesso arquivo a arquivo, sem ampliar o escopo. |
| R2 | O Google Identity Services, no modelo de token para SPA, **não fornece refresh token** nem renovação silenciosa. O access token dura o que o Google informar em `expires_in` (cerca de 1 h), e um novo só pode ser pedido com `requestAccessToken()` a partir de um gesto do usuário. | O token fica só em memória. Persistimos apenas o e-mail (como `login_hint`) e o fato de a conta estar conectada. **Não há renovação automática.** Quando o token expira, é rejeitado ou a página é recarregada, a sincronização para, a fila fica intacta e o indicador mostra "Sincronização pausada" (perda durante o uso) ou "Reautorização necessária" (app recém-aberto). Cerca de 5 min antes da pausa, um aviso oferece a renovação. O clique em "Renovar" usa `prompt: ''` + `login_hint`, então quem já consentiu não vê a tela de consentimento de novo. A edição local continua normalmente. Detalhes na seção 7.1. |
| R3 | A Drive API v3 **não tem escrita condicional** (não há `If-Match`/ETag). Entre o "verificar `md5Checksum`" e o "enviar", outro dispositivo pode escrever. | A janela é pequena: a verificação é feita imediatamente antes do upload. Se ela ocorrer, o Drive guarda as revisões anteriores do arquivo (via `revisions` API), então nada é perdido de forma irrecuperável. A limitação fica documentada. |
| R4 | O Chrome **não deixa a página interceptar Ctrl+N** em aba comum (a tecla abre uma nova janela). | Ctrl+N funciona no PWA instalado. Na aba do navegador há a alternativa **Alt+N** e o menu Arquivo. Com **Ctrl+Tab** é igual, no Chrome e no Firefox: a anotação anterior usa **Alt+Q**. |
| R5 | O IndexedDB pode ser apagado pelo navegador quando falta espaço, ou pelo Safari após 7 dias sem uso, se o app não estiver instalado. | Chamamos `navigator.storage.persist()` na inicialização e mostramos o resultado nas configurações. A sincronização com o Drive é a garantia definitiva. |
| R6 | Fechar a aba durante o debounce de salvamento. | Debounce curto (400 ms), mais *flush* imediato em `visibilitychange` (hidden), `pagehide`, troca de nota, perda de foco e Ctrl+S. Se ainda houver alteração não gravada, o `beforeunload` pede confirmação. |
| R7 | Várias abas abertas ao mesmo tempo. | O Dexie (`liveQuery` com BroadcastChannel) propaga as mudanças entre abas. Na Fase 2, a sincronização roda sob `navigator.locks` (um único executor por origem). Limitação: editar **a mesma** nota em duas abas ao mesmo tempo faz valer a última gravação local. |
| R8 | Undo/redo e posição do cursor em textarea controlado pelo React. | O editor (textarea ou CodeMirror, ver seção 9) é **não controlado**; `useEditorSession` troca o texto manualmente ao mudar de nota e só aplica mudanças externas quando não há digitação pendente. Assim o histórico nativo de desfazer e o cursor ficam intactos. No textarea, inserções programáticas usam `execCommand('insertText')`, que preserva a pilha de undo. |
| R9 | Background Sync não é confiável em todos os navegadores. | Não dependemos dele. A sincronização dispara ao abrir o app, ao recuperar a conexão (`online`), ao voltar para o primeiro plano (`visibilitychange`), quando há itens pendentes (debounce) e por um temporizador enquanto a página está visível. |

## 2. Estruturas de dados (Dexie / IndexedDB)

```ts
type SyncStatus = 'pending' | 'syncing' | 'synced' | 'error' | 'conflict'

interface Note {
  id: string              // UUID v4 (crypto.randomUUID)
  title: string           // sem extensão; o nome do arquivo vem de toFileName() (seção 9.1)
  format?: 'text' | 'markdown' // ausente = texto simples (notas anteriores ao Markdown)
  content: string
  createdAt: number       // epoch ms
  updatedAt: number
  deletedAt: number | null   // tombstone (exclusão lógica)
  folderId?: string | null       // pasta (seção 10); null ou ausente = raiz
  syncedFolderId?: string | null // pasta na última sincronização
  driveFileId: string | null
  syncStatus: SyncStatus
  localVersion: number    // +1 a cada alteração local (conteúdo, título, exclusão)
  syncedVersion: number   // localVersion confirmada no Drive
  remoteMd5: string | null          // md5Checksum do Drive na última sincronização (base do conflito)
  remoteModifiedTime: string | null
  conflict: NoteConflict | null     // preenchido na Fase 2
}

interface SyncQueueItem {
  id?: number             // auto-incremento
  noteId: string          // ID da nota ou da pasta
  entity?: 'folder'       // ausente = nota
  operation: 'upsert' | 'delete'
  createdAt: number
  retryCount: number
  status: 'pending' | 'processing' | 'failed'
  nextAttemptAt: number
  lastError: string | null
}

interface Settings {
  id: 'app'
  theme: 'light' | 'dark' | 'system'
  preferences: { wordWrap; fontSize; showStatusBar; sidebarOpen; lastOpenedNoteId; recentNoteIds; recentCommandIds; expandedFolders }
}
```

**Regras de invariância**

- Toda alteração local acontece numa transação `rw` sobre `notes` e `syncQueue`: a nota e o item da fila são gravados juntos, ou nenhum dos dois.
- A fila é **coalescida por nota**: existe no máximo um item pendente por `noteId`. Um `delete` substitui um `upsert` pendente, e uma restauração substitui um `delete` pendente.
- "Há alterações não sincronizadas" equivale a `localVersion > syncedVersion`. A fila diz *o que* fazer; as versões dizem *se ainda é necessário*.
- Um item só sai da fila depois que o Drive confirma a operação. Se a nota mudou durante o envio (`localVersion` maior que a versão enviada), o item volta a `pending`.
- Notas excluídas viram tombstones (`deletedAt`). Elas só podem ser removidas fisicamente depois que a exclusão for confirmada no Drive e ficar mais antiga que a janela de retenção (Fase 4).

## 3. Fluxos principais

### 3.1 Edição (Fase 1)
```
editor (input) ─► debounce 400ms ─► notesRepository.updateContent()
                                          └─ transação: note.content, localVersion+1,
                                             syncStatus='pending' + enqueue('upsert')
liveQuery ─► lista lateral / indicador atualizam sozinhos
```

### 3.2 Sincronização e conflitos
O plano original desta seção foi substituído pela implementação descrita na **seção 8**.

## 4. Configuração externa necessária (Fase 2)

1. Google Cloud Console: criar um projeto e **ativar a Google Drive API**.
2. Tela de consentimento OAuth: tipo *External*, escopo `https://www.googleapis.com/auth/drive.file` (não sensível). Adicionar usuários de teste enquanto o app não for publicado.
3. Credenciais: *OAuth Client ID*, tipo **Web application**. Em *Authorized JavaScript origins*, cadastrar `http://localhost:5173` e o domínio de produção. O modelo de token não usa redirect URI.
4. Criar `.env.local` com `VITE_GOOGLE_CLIENT_ID=...`. O Client ID não é segredo, mas fica fora do repositório. **Nenhum client secret** é usado nem deve ser criado para este app.
5. Os dados da conta (nome, e-mail, foto) vêm de `about.get?fields=user`, que funciona com `drive.file`. Não são necessários escopos extras.

## 5. Fases

- **Fase 1: fundação e editor local.** Concluída (ver seção 6).
- **Fase 2: Google.** Concluída: autenticação e pasta do DrivePad (seção 7), sincronização bidirecional, fila persistente, conflitos e versões guardadas (seção 8, banco versão 3).
- **Fase 3: PWA.** Concluída: manifest, ícones próprios, precache do app shell, atualização controlada pelo usuário e instalação nativa. Detalhes em [PWA.md](PWA.md).
- **Pastas.** Concluída: hierarquia local e no Drive (seção 10, banco versão 4).
- **Imagens.** Em andamento: só a base local existe (seção 11, banco versão 5, **ainda não publicada**).
- **Fase 4: refinamento.** Busca no conteúdo, histórico de revisões, limpeza de tombstones, testes de cenários de falha.

## 6. Decisões da Fase 1

- **Tailwind v4 + shadcn/ui (base Radix, preset Nova)**, com as variáveis de tema substituídas por uma paleta neutra no estilo do Bloco de Notas do Windows 11 e um único azul de destaque.
- **Fonte**: pilha do sistema (Segoe UI Variable no Windows) para a interface e Consolas/monoespaçada para o editor. A fonte Geist que o preset instala foi removida (dependência a menos).
- **Correção de registro**: os componentes gerados pelo shadcn importavam `cn` de um pacote npm chamado `cn`, sem relação com o projeto. Os imports foram trocados para `@/lib/utils` (`clsx` + `tailwind-merge`) e o pacote foi removido. O mesmo vale para `next-themes`, já que o tema é gerenciado pelo app.
- **Testes**: Vitest + `fake-indexeddb` (apenas em dev) testam a camada de persistência real do Dexie, sem mocks.
- **Desfazer/Refazer no menu** usam `document.execCommand('undo'|'redo')`. A API é obsoleta, mas é a única forma de acionar o histórico nativo do textarea. Pelo teclado, o comportamento é o nativo.

## 7. Pasta do DrivePad no Google Drive

Regra: ao conectar uma conta, o app garante uma pasta exclusiva chamada `DrivePad` e salva o ID dela localmente, associado à conta. Toda a sincronização acontece só dentro dessa pasta.

### Integração

```
Configurações ─► accountService.connect()            (gesto do usuário)
                   ├─ googleAuth.authorize()          popup do GIS, escopo drive.file, token só em memória
                   ├─ drive.getUser()                  permissionId = chave da conta
                   ├─ accountsRepository.connect()     Dexie v2, tabela driveAccounts
                   └─ appFolderService.ensure(id)      sob lock por conta (Web Locks)
                         └─ accountsRepository.setFolder(id, folderId)
```

- `services/google/driveClient.ts` tem uma superfície **estreita** de propósito. Fora da pasta, as únicas consultas possíveis são as buscas por marcadores privados do app: a da própria pasta e a das subpastas criadas pelo DrivePad. Toda listagem de arquivos exige o ID da pasta (`'<id>' in parents`), e os IDs são validados antes de entrar na query, para impedir injeção.
- O motor de sincronização (seção 8) obtém o `folderId` por `ensure()` a cada execução e nunca consulta nada fora dele.
- Ao abrir o app, a conta lembrada volta como `needs-auth`, **sem popup e sem rede** (offline first). O usuário reautoriza com um clique quando quiser sincronizar. Essa restauração só vale se o estado ainda for `disconnected`: uma leitura lenta do IndexedDB nunca sobrescreve uma conexão feita nesse meio-tempo.

### 7.1 Ciclo de vida do token (`services/google/googleAuth.ts`)

- **Obtenção:** `initTokenClient` + `requestAccessToken`, sempre a partir de um clique. A validade vem de `expires_in` (3600 s se ausente ou inválido). O token é entregue até 60 s antes de vencer.
- **Script pré-carregado:** com uma conta lembrada e internet, o script do Google é baixado logo ao abrir o app (`gisPreload.ts`), sem abrir janela nem pedir token. Assim o clique em Renovar abre a janela na hora: uma janela aberta depois de esperar um download pode ser bloqueada pelo navegador. Sem conta ou offline, nada é baixado. Se falhar, nada muda na conta; tenta de novo quando a conta muda ou a rede volta, e o clique ainda carrega o script como antes.
- **Sem pedidos duplicados:** um segundo `authorize()` com o popup aberto reutiliza o pedido em andamento, e o mesmo vale para `connect`/`reauthorize` no `accountService`.
- **Timeout:** se o Google não responder em 3 min (o GIS pode não chamar o callback quando o popup é fechado), o pedido é abandonado e pode ser repetido. Uma resposta tardia é ignorada.
- **Motivo da perda** (`AuthLossReason`), que acompanha `AuthRequiredError`, `DriveApiError.authCause` e o estado `needs-auth`:

  | Motivo | Quando |
  |---|---|
  | `no-token` | A página nunca obteve token (abertura, recarga, outra aba). |
  | `expired` | Passou da validade pelo relógio local, inclusive um 401 recebido dentro da margem final. |
  | `rejected` | O Google recusou (401) um token ainda válido pelo relógio local: concessão revogada, troca de senha ou encerramento antecipado pelo Google. **Um 401 não é tratado como revogação** sem considerar a validade local. |
  | `scope` | 403 com `ACCESS_TOKEN_SCOPE_INSUFFICIENT` (ou `insufficientPermissions` cuja mensagem cita escopo). |

- **Token rejeitado é invalidado:** o `driveClient` informa o token usado (`onTokenRejected`) e o `googleAuth` o descarta, se ainda for o atual. Se um token mais novo já existir, a requisição é repetida uma vez com ele.
- **Classificação dos demais erros:** 403 `storageQuotaExceeded` → `storage-quota` (tenta de novo com backoff); 403 `dailyLimitExceeded`/`quotaExceeded`/`rateLimitExceeded`/`userRateLimitExceeded`/`sharingRateLimitExceeded` e 429 → `rate-limit`; outros 403 → `permission` (falha só daquela operação); 408/5xx → `server`; falha de `fetch` → `network` (offline). **Nenhum deles leva a `needs-auth`.**
- **Várias abas:** cada aba tem o seu token, que nunca é compartilhado. `disconnect()` revoga a concessão no Google e avisa as outras abas por `BroadcastChannel` (`drivepad:account`, só com o `accountId`), que se desconectam em vez de falhar com 401.
- **Aviso e expiração** (`services/google/sessionMonitor.ts`): o monitor acompanha a validade e só informa; nunca abre popup. As fases são `active`, `expiring` (5 min antes de o token deixar de ser usado, ou metade da validade em tokens curtos) e `none`. Ele reavalia por temporizador (no máximo a cada 30 s) e quando a janela volta a ter foco ou visibilidade, porque temporizadores param com o computador suspenso. No vencimento, passa a conta para `needs-auth` (origem `expiry-check`), mesmo offline.
- **Renovação** (`accountService.renew`), sempre por clique no aviso, no indicador ou nas configurações:
  - *Antes do vencimento:* a conta continua `connected` e a sincronização em andamento não é cancelada. O token antigo segue em uso até o novo ser verificado (`authorize({ verify })` consulta `about.get` com o token novo). Se for de outra conta, é recusado: a sincronização nunca usa o token de uma conta na pasta de outra.
  - *Depois do vencimento:* é a reautorização normal. A conta volta a `connected` e a fila retoma sozinha.
  - Popup bloqueado, fechado ou sem resposta: a mensagem diz o motivo e oferece nova tentativa. O token atual, se ainda vale, é mantido.
  - Desconectar durante uma autorização vence: o token que chegar depois é descartado.
- **Diagnóstico temporário** (`services/google/authDiagnostics.ts`): cada passagem para `needs-auth` gera um registro com causa, origem (`startup`, `sync`, `folder-setup`, `expiry-check`), idade e validade do token, status/razão HTTP do Google, visibilidade, tipo de navegação, `document.wasDiscarded`, tempo de vida da página e um resumo da página anterior da aba (se terminou com `pagehide`, se ainda tinha token válido). O registro sai no console e fica em `sessionStorage` (últimos 30, sobrevive a recarga e descarte). Basta rodar `drivepadAuthDiagnostics()` no console. O campo `verdict` resume o caso: `page-reload`, `tab-discarded`, `page-killed`, `new-session`, `token-expired`, `token-rejected-by-google`, `scope-insufficient` ou `no-token-in-page`. Não grava token, e-mail, ID de conta nem conteúdo.

### 7.2 Login pelo servidor (fase 0, experimental)

Ativado só com `VITE_DRIVEPAD_AUTH_MODE=server` **no build**. Sem a variável, o fluxo GIS da seção 7.1 é o único e o código do modo servidor nem entra no bundle. Com a variável, mas sem Web Locks no navegador, o app também usa o GIS (`serverAuthUnavailable === 'no-web-locks'`) e avisa em Configurações.

**Peças.** `api/auth/{start,callback,token,logout,revoke,sessions}.ts` (Vercel Functions, Node) só chamam `server/auth/handlers.ts`. No navegador, `services/google/serverAuth.ts` implementa a mesma interface `GoogleAuth` do GIS; o resto do app (driveClient, sincronização, monitor) não sabe qual está em uso. Não há banco de dados: o estado de cada sessão fica num cookie criptografado.

**Fluxo de autorização.** Authorization Code + PKCE S256, `state` e `nonce` aleatórios num cookie temporário `__Host-dp_oauth` (10 min, uso único, comparação em tempo constante). Escopos pedidos: `openid` e `drive.file`, com `access_type=offline` e `include_granted_scopes=true`. Primeira rodada sem `prompt` (ou `select_account`); se o Google não devolver refresh token, uma segunda rodada com `prompt=consent` para a mesma conta. Tokens da primeira rodada são descartados, nunca revogados. No callback, o ID token é validado com `jose` (assinatura pela JWKS do Google, `iss`, `aud`, `azp`, `exp`, `iat`, `nonce`) e o `about.get` precisa responder com a conta. O `sid` só é decidido aí: HMAC(`DRIVEPAD_SID_KEY`, `sub`), nunca um identificador enviado pelo navegador.

**Cookies.** Dois tipos, com prefixos diferentes de propósito:

| Cookie | Prefixo exige | Atributos | Por quê |
|---|---|---|---|
| `__Host-dp_oauth` (tentativa de login: `state`, `nonce`, verificador PKCE) | `Secure`, `Path=/`, sem `Domain` | `Path=/`, sem `Domain`, `HttpOnly; Secure; SameSite=Lax`, 10 min, uso único | `__Host-` impede que um subdomínio injete ou sobrescreva o cookie que protege o `state`. O custo é ir em toda requisição ao site por até 10 min (cifrado, `HttpOnly`). |
| `__Secure-dp_s_<sid>` (sessão, um por conta) | só `Secure` | `Path=/api/auth`, sem `Domain`, `HttpOnly; Secure; SameSite=Lax`, 180 dias | `Path=/api/auth` faz as até 5 sessões só irem às funções de login. `__Host-` exigiria `Path=/` (todas as requisições, inclusive arquivos estáticos), por isso não é usado aqui. |

Nenhum cookie leva `Domain` (`server/auth/http.ts` nunca escreve esse atributo) e as exclusões usam o mesmo `Path` da criação. Limite conhecido: com `__Secure-`, um subdomínio do mesmo domínio poderia colocar no navegador um cookie de sessão **dele próprio** com o mesmo nome. Um valor forjado não abre (o nome entra na autenticação da cifra), e a retomada só aceita o `permissionId` da conta lembrada, mas essa sessão estranha apareceria em "Sessões neste navegador". Em `*.vercel.app` isso não se aplica (Public Suffix List); num domínio próprio, ele não deve ter subdomínios controlados por terceiros. Em `http://localhost` o Chromium aceita cookies `Secure`; outros navegadores podem recusar (só afeta desenvolvimento local).

Sessão: 180 dias. Conteúdo AES-256-GCM (`v1.<kid>.<iv>.<dados>`, AAD = nome do cookie + versão) com refresh token, `sub`, `permissionId`, e-mail e escopos. Até 5 contas por navegador; a sexta é recusada (`session_limit`), nada é removido em silêncio. Chaves em `DRIVEPAD_SESSION_KEYS` (a primeira cifra, todas decifram; o cookie é recifrado na próxima renovação); `DRIVEPAD_RETIRED_KEY_IDS` invalida cookies de chaves retiradas. Cookie de chave desconhecida, formato mais novo ou configuração quebrada é tratado como **indisponível**: 503, nunca apagado.

**Proteção dos POST** (`server/auth/guard.ts`): `Origin` na lista `DRIVEPAD_ALLOWED_ORIGINS`, `Sec-Fetch-Site: same-origin` quando presente, cabeçalho `X-DrivePad: 1`, JSON, corpo ≤ 1 KB. O refresh token nunca sai do servidor: as respostas trazem só access token, validade, `permissionId`, e-mail e `sid`. Toda resposta tem `Cache-Control: no-store`.

**Escopos.** `scope` ausente na resposta do Google significa "o pedido" no login e "o já concedido" na renovação (RFC 6749 §5.1 e §6). `scope` presente sem `drive.file` → 401 `scope`. `about.get` com 403 de escopo também → `scope`. Um `about.get` bem-sucedido confirma acesso ao Drive, **não** que o token tem `drive.file`.

**Renovação (`/api/auth/token`).** Troca o refresh token, confere a identidade (`about.get` com o mesmo `permissionId`; se vier `id_token`, o mesmo `sub`) e só regrava o cookie se o Google rotacionou o refresh token, se a chave não é a primária ou se o cookie tem mais de 150 dias. Nunca apaga cookie. `invalid_grant` → 401 `reauth`.

**Concorrência e tempos.** O Web Lock `drivepad:server-auth` serializa as chamadas **deste navegador** (todas as abas). Não é lock distribuído: dois aparelhos podem renovar ao mesmo tempo, o que o Google aceita para o mesmo refresh token. Tempos, amarrados por `server/auth/contract.test.ts`:

| Valor | Onde | Por quê |
|---|---|---|
| 4 s | cada chamada ao Google | no máximo 3 em sequência numa função |
| 15 s | `maxDuration` em `vercel.json` | a função certamente terminou depois disso |
| 20 s | espera da resposta no navegador | — |
| 25 s após o envio | lock retido quando não houve resposta | abortar o `fetch` não para a função; a próxima renovação só sai quando a anterior com certeza acabou (15 s + 10 s de folga) |
| 35 s | espera máxima pelo lock | depois disso, erro temporário; **nunca renova sem o lock** |

Sem Web Locks, nada é enviado: erro temporário, sessão preservada. Erros temporários (rede, 5xx, resposta inesperada) viram `DriveApiError` `server`/`network`: a sincronização tenta de novo e a conta não vai para `needs-auth`. Só `reauth` duas vezes seguidas, `scope` ou sessão ilegível levam a `needs-auth`; nos casos de sessão morta o navegador chama `/logout` ainda segurando o lock.

**Reconexão automática** (`services/google/resumeScheduler.ts`). Todas as tentativas sem janela passam por ele: a retomada no início, a renovação antes de o token vencer (o `sessionMonitor` só avisa que está na hora, `onRenewalDue`) e as novas tentativas depois de uma falha temporária. Não há intervalo fixo.
- **Backoff:** 30 s, 1, 2, 4, 8 e 15 min (teto), com ±20 % de variação aleatória. Depois de 8 falhas seguidas (≈ 45 min) as tentativas automáticas param: só a volta da rede (`online`, uma tentativa), um clique em Reautorizar/Renovar (que tenta sem janela antes de abrir o Google) ou uma recuperação em outra aba recomeçam.
- **`Retry-After`:** os 503 de `/api/auth/token` trazem 30 s (Google lento ou fora) ou 300 s (configuração do deploy); a próxima tentativa nunca é antes disso (teto de 1 h).
- **Não contam como falha:** `auth_busy` (outra aba segurava a trava de login) e uma autorização perdida (esta encerra o agendamento: precisa do usuário).
- **Quando não tenta:** offline (`navigator.onLine === false`) ou com a aba oculta; espera o evento `online` ou a aba ficar visível. Foco, visibilidade e mudanças de estado nunca encurtam a espera; `online` e um clique pulam a espera, mas respeitam 10 s entre tentativas.
- **Entre abas:** só uma aba sonda por vez (Web Lock `drivepad:resume-probe`, `ifAvailable`; as outras desistem dessa vez). O agendamento é compartilhado em `localStorage` (`drivepad:auth-backoff`), lido e escrito sob o Web Lock `drivepad:resume-state`. O registro tem versão, hash SHA-256 do ID da conta (nunca o ID, e-mail ou token), número de falhas, horários e validade de 2 h; registro de outra conta, de outra versão, vencido ou malformado é ignorado. É removido no sucesso, no logout, na revogação e na troca de conta. **Não é fonte de verdade da autenticação:** só adia tentativas automáticas. Sem `localStorage`, as mesmas regras valem dentro da aba.
- **Depois de uma recuperação:** a aba que conseguiu avisa as outras (`BroadcastChannel` `drivepad:auth-resume`, mensagem `session-available` com o hash da conta). A mensagem não faz nenhuma aba buscar token: cada uma só tenta quando ela mesma precisa (visível e em `needs-auth`, ou com o próprio token perto de vencer), e sempre pela trava de login. Uma aba oculta espera ficar visível; uma aba conectada não faz nada. Os cookies são do navegador (compartilhados entre abas), os access tokens continuam separados por aba.

**Desconectar × revogar** (Opção A, só neste modo):
- *Desconectar este dispositivo* (`/logout`): apaga o cookie deste navegador. **Não chama o Google.** Outras abas são avisadas com `scope: 'device'`.
- *Revogar acesso em todos os dispositivos* (`/revoke`, com confirmação): revoga o refresh token no Google. Resultados: `revoked` (cookie apagado, conta desconectada, abas avisadas com `scope: 'global'`); `pending` (Google indisponível — nada muda, pode repetir); `unconfirmed` (o Google não reconhece mais a concessão — nada muda localmente, o usuário confere em myaccount.google.com/connections); `failed` (recusado — nada muda). O botão "Desconectar" antigo, neste modo, equivale a desconectar este dispositivo.
- *Sessões neste navegador*: lista as contas com cookie (sem tokens) e permite encerrar uma, para liberar vaga.

**Início e retorno.** Ao abrir, a conta lembrada é retomada sem janela (`resumeSilently`), pelo agendador abaixo, só depois de concluído o início do app e o eventual retorno do Google (`startSessionMonitor({ after })`), para as duas coisas nunca disputarem a conexão. Ao sair para o Google, o app primeiro grava o que está sendo digitado (`setBeforeAuthNavigation`, o mesmo preparo de uma atualização). O callback volta para `/?drivepad_auth=…`; `features/authentication/authRedirect.ts` lê e apaga esses parâmetros com `history.replaceState` e conclui a conexão (`completeServerSignIn`).

**Pasta.** Neste modo o app **não cria** a pasta DrivePad (`allowCreate: false`), a menos que `VITE_DRIVEPAD_ALLOW_FOLDER_CREATE=true`. Motivo: com outro client OAuth, a pasta criada pelo GIS pode ficar invisível para `drive.file`, e criar outra duplicaria. `drivepadFolderProbe()` no console verifica (só leitura) se a pasta salva é visível.

**Variáveis do servidor** (nomes; valores nunca no repositório): `GOOGLE_CLIENT_ID` (ou `VITE_GOOGLE_CLIENT_ID`), `GOOGLE_CLIENT_SECRET`, `DRIVEPAD_REDIRECT_URI`, `DRIVEPAD_ALLOWED_ORIGINS`, `DRIVEPAD_SESSION_KEYS`, `DRIVEPAD_SID_KEY`, `DRIVEPAD_RETIRED_KEY_IDS`. Sem nenhuma delas, os endpoints respondem 404; com configuração incompleta, 503 com os nomes do que falta.

### Identificação da pasta

- **Pelo ID**, nunca pelo nome: renomear ou mover a pasta no Drive não afeta o app.
- A pasta recebe um marcador privado, `appProperties: { drivepad: 'app-folder' }`. `appProperties` só são visíveis ao projeto OAuth que as gravou, e com `drive.file` o app nem enxerga pastas criadas à mão. Assim, outra pasta chamada "DrivePad" nunca é confundida com a do app nem importada.

### Algoritmo `ensure(accountId)`

1. Se há ID salvo para a conta, o app confere com `files.get` se a pasta existe, não está na lixeira e tem o marcador.
   - Se sim e não houver duplicata mais antiga, é **reutilizada**.
   - Se ela for uma duplicata **vazia** de uma pasta mais antiga, o app troca para a canônica (não apaga nada).
2. Se o ID salvo sumiu ou está na lixeira, ele é reportado em `lostFolderId` e o app procura pastas com o marcador. Encontrando, **recupera** a canônica.
3. Se nenhuma pasta existe, ele **cria** uma e lista de novo. Se outro dispositivo criou uma ao mesmo tempo, as duas escolhem a canônica (a mais antiga; empate pelo menor ID), e quem perdeu libera a *própria* pasta recém-criada, se não houver nada do app nela (nunca a exclui: seção 10.5).
   - O ID é gravado logo depois da confirmação, antes de qualquer outra requisição.

**Criação confirmada, pasta que não aparece.** Enquanto o Drive não mostrar a pasta nem por ID nem na busca, não se sabe se ela existe, e o app **nunca cria outra sozinho**, sem prazo. O ID e `folderUnseenSince` ficam gravados, e as notas continuam pendentes.
   - Nas primeiras 24 h ela é usada pelo ID. Depois disso, a sincronização para com o erro `unconfirmed`, que explica a situação e pode ser tentado de novo. A pasta é consultada a cada execução, e tudo segue sozinho quando ela aparece.
   - Isso vale para uma pasta que nunca apareceu. Uma que já foi vista e sumiu é uma perda (abaixo).
   - A pasta `Assets` segue a mesma regra (seção 11.8).
   - Se a **resposta** da criação se perder, não há ID para guardar: a tentativa seguinte procura a pasta pelo marcador e, se a busca ainda não a mostrar, cria outra, que depois é unida. Um ID reservado resolveria isso; falta confirmar no Drive real que ele vale para pastas (verificação 1.6 de `scripts/drive-check`).

### Duplicatas: o que é garantido e o que não é

O Drive não tem nomes únicos nem criação condicional. As defesas são:

- **Mesmo dispositivo / várias abas:** lock por conta (`navigator.locks`). Duplicata impossível.
- **Dispositivos diferentes:** regra canônica determinística e limpeza da pasta vazia perdedora. Convergem.
- **Risco residual:** a busca do Drive tem consistência eventual. Se dois dispositivos criarem ao mesmo tempo e nenhum enxergar a pasta do outro na nova listagem, podem sobrar duas pastas. Na próxima conexão de cada dispositivo, a duplicata vazia é abandonada. Se as duas já tiverem arquivos, nada é apagado: os IDs extras são reportados em `duplicateFolderIds`, para o motor de sincronização unificar.

### Perda da pasta

A perda da pasta DrivePad nunca é tratada como exclusão das notas.

- **Fica registrada.** Quem percebe a perda pode não ser quem a resolve: a conexão chama `ensure()` antes da sincronização. Por isso o ID antigo é gravado em `driveAccounts.lostFolderId`, junto com a pasta nova, e todo `ensure()` o informa até `relinkAfterFolderLoss()` apagá-lo, na mesma transação em que prepara o reenvio. Fechar o app no meio não perde o aviso.
- **Durante a sincronização**, antes de aceitar que notas ou pastas sumiram, o motor confere se a própria pasta DrivePad continua lá (`assertRoot`). Se não, a execução para e a próxima resolve.
- **Na lixeira por causa da pasta** (`explicitlyTrashed: false`) não é exclusão da nota. Se a nota está numa pasta DrivePad anterior, trocada por uma versão antiga do app que não deixou registro, ela é reenviada.
- **Outro dispositivo já reenviou:** o arquivo dele é adotado. Se o texto não é o último que este dispositivo viu no Drive (`remoteMd5`, mantido na perda) nem o que ele tem agora, vira conflito, e nenhum dos dois é substituído.
- **Conflitos pendentes** continuam pendentes, e a versão escolhida é enviada à pasta nova.
- **Sem permissão para criar pasta** (seção 7.2) e sem outra para usar, há um erro e nada muda neste dispositivo.

**União de pastas duplicadas** (`mergeDuplicate`): pastas, notas e a pasta `Assets` vão para a pasta em uso, sem sobrescrever nada. Se já existe uma `Assets`, os arquivos vão para ela. A duplicada vazia é liberada. Se só sobram cópias do que a outra já tem (a pasta voltou da lixeira depois de trocada), ela recebe o marcador `drivepad: 'replaced'` e deixa de ser usada, com as cópias dentro. Se sobra algo que não se reconhece como cópia, ela continua como está.

### Desconexão

`disconnect()` revoga o token no Google e marca a conta como desconectada. **A pasta e os arquivos ficam intactos no Drive, e o ID da pasta continua salvo**, então reconectar a mesma conta reutiliza a pasta sem criar outra. Cada conta tem o seu registro e o seu ID de pasta; trocar de conta nunca reaproveita a pasta de outra.

### Pendente para o motor de sincronização

- Associar cada nota à conta (`accountId`) antes do primeiro envio, para que notas vinculadas à conta A nunca sejam enviadas para a pasta da conta B.
- Tratar `lostFolderId` (re-vincular as notas) e `duplicateFolderIds` (unificar o conteúdo).

Os dois itens foram implementados na seção 8.

## 8. Sincronização bidirecional

### 8.1 Vínculo nota ↔ conta

- `note.accountId: string | null`. `null` significa **somente local**: a nota nunca é enviada a lugar nenhum.
- Notas criadas **antes** de qualquer conexão continuam `null`. Na primeira conexão de uma conta, um diálogo lista essas notas **sem nenhuma pré-marcada**. Só as escolhidas são vinculadas, e a decisão fica registrada em `driveAccounts.linkDecisionAt`. O diálogo não fecha sem uma escolha explícita ("Sincronizar selecionadas" ou "Manter só neste dispositivo"). Depois, a ação "Sincronizar com <e-mail>" no menu de cada nota local continua disponível.
- Notas criadas **enquanto** uma conta está conectada (mesmo em `needs-auth`) já nascem vinculadas a ela. Isso não é vínculo automático de dados existentes: é onde a nota é criada.
- O vínculo é **imutável** depois que a nota foi enviada (`driveFileId != null`). O motor só processa notas cujo `accountId` é a conta em execução. Uma nota da conta A nunca vai para a pasta da conta B, nem mesmo se um arquivo remoto de B tiver o mesmo `drivepadNoteId`. Nesse caso o arquivo é ignorado.
- Desconectar ou trocar de conta não altera nenhum `accountId`. As notas de outra conta continuam editáveis localmente e ficam pendentes até aquela conta voltar.

### 8.2 Detecção de mudanças (base de três vias)

A Drive API v3 **não expõe ETag de arquivo** nem escrita condicional, e `modifiedTime` muda até quando só os metadados mudam. A base de comparação, gravada a cada sincronização bem-sucedida, é:

| Campo | Significado |
|-------|-------------|
| `remoteMd5` | `md5Checksum` do arquivo no Drive (hash do conteúdo) |
| `remoteName` | nome do arquivo no Drive |
| `remoteVersion` | `version` do Drive (aumenta a cada mudança; serve para pular arquivos intactos sem baixar nada) |
| `syncedContentHash` | MD5 do conteúdo **local** no momento da sincronização |
| `syncedTitle` | título local no momento da sincronização |

- Mudança local no conteúdo: `md5(content) ≠ syncedContentHash`. No título: `title ≠ syncedTitle`.
- Mudança remota no conteúdo: `md5Checksum ≠ remoteMd5`. No nome: `name ≠ remoteName`.
- **Conflito** só existe quando o *conteúdo* mudou dos dois lados e os textos finais são diferentes. Se os dois lados chegaram ao mesmo texto, não há conflito. Título é metadado: se mudar dos dois lados, vence o local, sem perda de conteúdo.
- Um arquivo só é baixado quando `md5Checksum` difere da base.

### 8.3 Ciclo do motor (`services/sync/syncEngine.ts`)

Cada execução é para uma conta e roda sob o lock `drivepad:sync`, um único executor entre abas:

0. **Recuperação:** itens da fila presos em `processing` (aba fechada no meio) voltam a `pending`. Notas `.md` registradas como texto por uma versão antiga são reconhecidas (seção 9.7).
1. **Pasta:** `appFolder.ensure()`.
   - Se a pasta foi removida (`lostFolderId`), as notas da conta são **reenviadas** para a nova pasta. Não interpretamos isso como "apagar todas as notas".
   - Pastas duplicadas são unidas à que está em uso (seção 7, "Perda da pasta").
2. **Pull:** lê a árvore de pastas (seção 10.4), lista as notas de todas elas (inclusive na lixeira) e reconcilia cada arquivo com `appProperties.drivepadNoteId` (ver 8.5).
3. **Push:** processa a fila. Cada operação é marcada `processing` e tem a tentativa contada **antes** de executar. Ela só sai da fila depois que o Drive confirma e a nota continua na versão enviada.
4. **Erros:**
   - Rede, 5xx e 429: backoff exponencial com jitter (até 1 h), e a execução para.
   - 401: a conta vai para `needs-auth`; a fila fica intacta.
   - 404 da pasta: na próxima execução, `ensure` recria ou recupera a pasta.
   - Outros 4xx: a operação faz backoff e as demais continuam.
   - Nada é descartado depois de N tentativas.

### 8.4 Idempotência

- **Resposta perdida:** uma requisição sem resposta pode ter sido aplicada ou não, e o motor não supõe nenhuma das duas coisas. Antes de cada envio de texto ele grava na nota o que vai sair (`unconfirmed`: MD5, título, nome, pasta e `localVersion`). Se o Drive recusa o pedido (4xx), o registro é desfeito; quando uma base nova é gravada, todos são apagados.
  - Se o arquivo remoto tem um desses textos, o envio tinha chegado: ele vira a base (`confirmEarlierUpload`) e a comparação de três vias segue normalmente, sem conflito com o próprio texto.
  - Se tem outro texto, alguém mudou a nota depois. Sem alteração local desde o envio, o texto novo é baixado; com alteração local, abre-se um conflito com as duas versões.
- **Criação:** o ID do arquivo é pedido ao Drive antes (`files.generateIds`) e gravado na nota (`reservedDriveId`). Toda nova tentativa usa o mesmo ID, e por isso nunca cria um segundo arquivo.
  - Antes de tentar de novo, o motor lê o arquivo por esse ID, o que não depende da busca, que pode demorar a mostrar arquivos novos. Só depois procura por `appProperties.drivepadNoteId`.
  - 409: o arquivo existe, embora a leitura ainda não o mostre. Nada é enviado; a operação espera e consulta de novo. 400: o ID não serve mais (arquivo apagado de vez), e a próxima tentativa usa outro.
  - Um arquivo achado pela busca com um texto que este dispositivo não conhece nunca é substituído: abre-se um conflito. Se ele está na lixeira e vai ser restaurado, o texto que tinha é guardado em `noteRevisions`.
- **Arquivo confirmado que ainda não aparece:** depois de criar um arquivo ou pasta, o motor o lê uma vez por ID. Enquanto o Drive não o mostrar (por ID ou na listagem), o 404 não significa nada: `unseen` fica na nota, `unseenSince` na pasta e `folderUnseenSince` na conta (pasta raiz).
  - A nota mantém o ID reservado e o registro do envio, não é dada como excluída e não entra em conflito. Nada é criado de novo. Edições e exclusões feitas nesse meio tempo esperam na fila.
  - A consulta se repete com espera progressiva (a mesma do backoff, até 1 h), e `retryAt` avisa o agendador.
  - Uma pasta ainda invisível conta como estando onde foi criada, com as notas dentro.
  - Basta aparecer uma vez: dali em diante, não achar o arquivo volta a significar que ele foi removido. Se não aparecer em 24 h (`UNSEEN_MS`), é dado como removido, com cópia do texto. Esse prazo **não vale para as pastas DrivePad e `Assets`** (seção 7).
- **Atualização:** sem envio em dúvida, um remoto diferente da base é baixado; se o texto é o mesmo, só a base é atualizada.
- **Exclusão de nota com criação em dúvida:** se o arquivo não aparece, a exclusão espera até 10 minutos depois do último envio antes de concluir que ele não existe. Se outro dispositivo mudou o texto, o conflito é `modified-after-delete`.
- **Exclusão:** mandar para a lixeira um arquivo que já está na lixeira é um no-op.
- **Escritas locais do motor:** são feitas em transação, condicionadas à `localVersion` observada. Se o usuário digitou no meio, a gravação é abandonada e refeita na próxima execução.

### 8.5 Matriz de reconciliação (pull)

| Local \ Remoto | inalterado | conteúdo/nome mudou | na lixeira / sumiu |
|---|---|---|---|
| **inalterado** | — | aplica o remoto | tombstone local + cópia de recuperação |
| **alterado** | push envia | 3 vias: mesmo texto → ok; senão **conflito** | conflito `deleted-remotely` |
| **excluído (tombstone)** | push manda para a lixeira | conflito `modified-after-delete` | finaliza (as duas exclusões coincidem) |
| **não existe** | baixa como nota nova da conta | baixa | ignora |

### 8.6 Conflitos e recuperação

- A nota fica em `syncStatus: 'conflict'`. `note.conflict` guarda a versão remota inteira, e a edição local continua livre.
- As duas versões são copiadas para a tabela `noteRevisions` no momento da detecção, e a versão descartada é copiada de novo na resolução. Elas ficam acessíveis em **Arquivo → Versões guardadas**, de onde podem ser restauradas como nota nova.
- Opções: **Manter a deste dispositivo**, **Manter a do Drive**, **Manter as duas** (a do Drive vira uma nova nota) e **Combinar** (editor livre, sem mesclagem automática). Para exclusões há duas: **Restaurar** e **Confirmar exclusão**.
- A resolução (`services/sync/conflictResolution.ts`) é local e transacional. Ela move a base de três vias para a versão remota vista no conflito e enfileira o envio quando necessário.
  - Se o Drive mudar **de novo** antes do envio, o push detecta e abre um novo conflito; a escolha anterior nunca sobrescreve uma edição mais nova.
  - "Restaurar no Drive" esquece o `driveFileId` antigo. O push encontra o mesmo arquivo pelo `drivepadNoteId` e o tira da lixeira; se ele foi apagado de vez, cria outro com o mesmo ID de nota.
- **Texto substituído por outra alteração** (`overwritten`): quem grava no Drive pode não ter visto o que havia lá (seção 8.8). Por isso a cópia é feita **no dispositivo que enviou o texto**, na mesma transação e antes de aceitar a versão que o substitui. `sentMd5` diz qual foi o último texto que este dispositivo pôs no Drive.
  - Não há limite de tempo: o outro dispositivo pode ter continuado a escrever por horas.
  - Não é feita se nada se perde (o texto novo só acrescenta, `keepsAllText`), se já existe uma cópia idêntica, ou num dispositivo que só recebeu o texto.
  - Ao excluir, o motor compara o arquivo que foi para a lixeira com o que tinha verificado. Se era outro, guarda uma cópia também aqui.
  - Uma edição gravada sobre um arquivo que acabou de ir para a lixeira abre um conflito `deleted-remotely`.
- **Edição durante a sincronização:** se uma versão nova chega (sync ou outra aba) enquanto há digitação ainda não gravada na mesma nota, o texto na tela vence. A versão que chegou é guardada em `noteRevisions` (`replaced-while-editing`) antes de ser substituída, e o usuário é avisado. Assim nada é sobrescrito em silêncio.

### 8.6.1 Quando sincronizar (`services/sync/syncScheduler.ts`)

O agendador decide *quando* rodar o motor e não depende da interface:

- **Gatilhos:** a conta passa a `connected` (conexão ou reautorização); mudança local (debounce de 2 s, detectada por itens novos ou reiniciados na fila); a rede volta (`online`); o app fica visível; a cada 60 s enquanto visível; e quando o backoff de uma operação vence (`retryAt`).
- **Sem sobreposição:** um pedido feito durante uma execução gera exatamente mais uma. Entre abas, o lock `drivepad:sync` (Web Locks) serializa as execuções.
- **Cancelamento:** `shouldContinue` confere, a cada passo, se a mesma conta continua conectada. Desconectar ou trocar de conta interrompe a execução em andamento, e o resultado dela não é mostrado para a outra conta.
- **Autorização:** um resultado `needs-auth` (só para perda de token: rede, cota e servidor nunca geram esse estado) passa a conta para `needs-auth` com o motivo (`accountService.markNeedsAuth`). Nada roda até o usuário reautorizar, e a fila continua intacta: o item interrompido volta a `pending` sem backoff e sem contar tentativa (`releaseItem(..., { undoAttempt: true })`). Ao reautorizar, a conta volta a `connected` e a sincronização retoma sozinha.

### 8.6.2 Interface

- A barra superior reúne os menus e, à direita, o estado do documento: este indicador e, ao lado, quando a nota aberta foi editada (`EditedIndicator`). Em telas estreitas ele mostra só o tempo e, abaixo de 410 px, só um ícone; os menus nunca encolhem.
- **Indicador** (barra superior), com estados reais: Salvo localmente, Aguardando sincronização, Sincronizando, Sincronizado, Offline/Aguardando conexão, Erro de sincronização, Conexão expira em breve, Sincronização pausada, Reautorização necessária e Conflito detectado. Os estados de erro e de conflito são clicáveis; nos três de conexão, o clique já inicia a renovação.
- **Faixa no editor** para a nota em conflito, com "Resolver…". Ela não bloqueia a digitação.
- **Lista de notas:** ícones para conflito, "só neste dispositivo" e "vinculada a outra conta".
- **Arquivo → Sincronizar agora** e **Arquivo → Versões guardadas…**.

### 8.7 Tombstones

- `deletedAt` preserva `id`, `accountId` e `driveFileId`, então a exclusão chega ao Drive (lixeira) e, de lá, aos outros dispositivos.
- Um dispositivo que nunca teve a nota ignora arquivos na lixeira, e um que tem a nota a transforma em tombstone. Ela não reaparece.
- Tombstones ainda não são expurgados. A limpeza com janela de retenção fica para a Fase 4.

### 8.8 Limitações (sem compare-and-swap no Drive)

Os casos abaixo estão reproduzidos em `concurrencyLimits.test.ts`. A substituição **no Drive não está resolvida**; o que existe é a recuperação.

- **Janela entre a verificação e a gravação.** O motor lê o arquivo por ID (`files.get`) e, em seguida, grava. Se outro dispositivo gravar entre as duas requisições, o último envio vence, sem conflito. O texto substituído fica em Versões guardadas **do dispositivo que o enviou**, a partir da próxima sincronização dele (seção 8.6). Ninguém é avisado na hora.
- **Atualização abandonada que chega depois.** O navegador desiste de um envio, mas o Drive o aplica depois de outro mais novo. O texto antigo volta, e o mais novo fica em Versões guardadas de quem o enviou. Na **criação** isso não acontece: o ID reservado já está em uso, e o Drive recusa (409).
- **Quando a cópia não existe.** Se o dispositivo que enviou o texto não voltar a sincronizar (dados apagados, aparelho perdido), ou se o texto foi enviado por uma versão do app anterior a esta proteção. Resta o histórico do Drive.
- **Arquivo que já apareceu e deixa de aparecer por um momento.** É igual a um arquivo apagado de vez: a nota vai para a lixeira local com cópia (ou entra em conflito, se foi editada) e volta quando ele reaparece. Falta medir se o Drive real chega a fazer isso.
- **Escrita condicional.** A documentação da v3 não oferece `If-Match` nem outro parâmetro de condição em `files.update` (a v2 tinha `etag`; na v3 o campo não existe). Não usar sem comprovar que o Drive aplica a condição.
- **Recuperação.** O Drive guarda as versões anteriores de um arquivo, em geral por 30 dias ou até 100 versões; elas podem ser consultadas pelo site, em "Gerenciar versões". Pela API, a documentação só permite **baixar** versões marcadas como "manter para sempre", então o app não conta com isso.
- **Teste com o Drive real.** `npx vite --config scripts/drive-check/vite.config.ts` abre uma página (`http://localhost:5173`) que usa o cliente e o motor do app numa pasta própria de uma conta de teste. Ela mede tudo o que acima depende do Drive. Com `?ensaio`, roda contra um Drive em memória, o que só mostra que a página funciona. Os resultados ficam em `node_modules/.drive-check/results.jsonl`, sem tokens nem e-mail.
- Editar a mesma nota em duas abas do mesmo navegador continua sendo "última gravação local vence" (R7). A versão substituída fica em Versões guardadas quando a aba que gravou tinha digitação pendente.
- O token do Google fica só em memória (sem refresh token em SPA) e não é renovado automaticamente. Depois de recarregar a página, de um descarte da aba pelo navegador ou de o sistema encerrar o PWA, e também ao fim da validade do token (cerca de 1 h), a sincronização espera um clique para renovar. A edição local não é afetada.
- Arquivos movidos para fora da pasta DrivePad, ou para uma subpasta criada à mão (invisível para o app), são tratados como removidos (conflito se houver alteração local; caso contrário, a nota vira tombstone com cópia guardada).
- Todos os dispositivos precisam usar o mesmo Client ID: `appProperties` são visíveis só ao projeto OAuth que as gravou.

## 9. Markdown e modos de edição

O documento é sempre o texto Markdown, salvo e sincronizado como foi escrito. Nunca há HTML nem outro modelo de documento guardado.

### 9.1 Formato e nome do arquivo (`features/notes/noteRules.ts`)

- `Note.format` é opcional e não indexado, então **não houve mudança de versão do Dexie nem migração**. Campo ausente significa texto simples. Registros antigos não são regravados para recebê-lo.
- Toda nota nova é `markdown` (`.md`, `text/markdown`). Nenhuma nota muda de formato sozinha. **Duplicar** cria uma nota independente com o mesmo conteúdo e o mesmo tipo de arquivo: o sufixo entra antes da extensão (`nota.markdown` → `nota (cópia).markdown`; sem extensão, continua sem). O campo opcional `newFileExtension` guarda a extensão até o arquivo existir no Drive; depois vale o nome do arquivo.
- Um arquivo que já está no Drive mantém a extensão exata que tem (`.txt`, `.MD`, `.markdown` ou nenhuma). O nome só é enviado quando o usuário renomeia a nota.
- **Nome na tela** (`features/notes/displayName.ts`): a interface mostra o nome sem extensão, por `nameOf()` do workspace. É só exibição: nada disso é gravado nem enviado, e o arquivo continua usando `toFileName()`. A exceção são notas da mesma pasta que ficariam com nomes visíveis iguais (`a.txt` e `a.md`): só elas mostram o nome do arquivo. Confirmar **Renomear** sem mudar o texto não grava nada.
- `identifyFile()` decide o formato de um arquivo do Drive pela extensão, depois pelo tipo MIME e por fim pelo que já se sabia dele. Ele também reconhece `x.md.txt`, nome que uma versão antiga do app gera ao editar uma nota `.md` (seção 9.7).
- Quebras de linha: um documento todo em CRLF é editado com `\n` e salvo de novo em CRLF (`utils/eol.ts`).

### 9.2 Dois editores, uma sessão

| | Markdown tradicional | Formatação visual (padrão) |
|---|---|---|
| Componente | `<textarea>` nativo (`SourceEditor`) | CodeMirror 6 (`VisualEditor`, carregado sob demanda) |
| Sintaxe | Visível | Escondida, inclusive na linha do cursor |
| Notas de texto simples | Sempre este | Nunca |

- Os dois implementam `EditorSurface` (`src/editor/surface.ts`). Autosave, conflitos, menus, atalhos e busca só conhecem essa interface.
- Ao trocar de modo, `useEditorSession` entrega ao novo editor o texto **que está na tela**, com o cursor, e não o último salvo. A troca não marca a nota como alterada. O histórico de desfazer recomeça: o do textarea pertence ao navegador, que não permite lê-lo nem preenchê-lo, e reaplicar um histórico sobre um texto alterado no outro modo poderia corromper a nota.
- Se o editor visual não puder ser carregado, a nota continua aberta no textarea, com um aviso. O service worker guarda esse código na instalação, então o modo visual abre offline mesmo na primeira vez.
- A preferência fica em `settings.preferences.editorMode`, só neste dispositivo. O padrão vale apenas para quem não tem esse valor salvo; `withDefaults()` nunca substitui um valor existente. O editor só é escolhido depois que a preferência é lida, para que o padrão não apareça por um instante a quem escolheu o outro modo.

**Barra do editor.** Título e ferramentas dividem uma barra de 36 px (40 px, com botões de 32 px, quando `pointer: coarse`). A barra é do `NoteEditor` e existe em todos os modos, com a mesma altura; o `VisualEditor` desenha as ferramentas nela por um portal (`toolbarSlot`), sempre depois do título. A largura da própria barra, e não a da janela, decide quantas aparecem (`FormatToolbar`: 640, 440 e 360 px); as outras vão para **Mais formatação**.

### 9.3 Por que CodeMirror 6

Critério eliminatório: abrir e salvar sem editar não pode alterar o arquivo. Em 14 amostras de Markdown, o ciclo abrir e salvar devolveu o texto idêntico em:

| Opção | Idênticas | Motivo |
|---|---|---|
| CodeMirror 6 | 14 de 14 | O documento é o próprio texto |
| Milkdown (remark) | 2 de 14 | Reescreve a partir de uma árvore |
| Tiptap | 1 de 14 | Idem |
| Lexical | 1 de 14 | Idem |

Com os outros, abrir uma nota já geraria alterações, envios e conflitos falsos. O preço é desenhar a formatação por conta própria.

### 9.4 Como o modo visual funciona (`src/editor/visual/`)

- `scan.ts` é a única leitura da árvore sintática. Dela saem o que desenhar (`decorations.ts`), onde o cursor pode parar (`caret.ts`) e o que os comandos alteram (`commands.ts`, `format.ts`).
- `caret.ts` garante que nenhuma edição deixe metade de uma marca invisível (`**` sem par).
- `pending.ts` mantém o negrito enquanto se digita um espaço no fim dele (`**palavra **` não é negrito em Markdown). Ao sair, o espaço vai para fora das marcas.
- Só a parte visível é decorada. Clicar numa checkbox troca um único caractere.
- O CodeMirror interrompe a análise depois de 20 ms por tecla e, num documento grande, entrega uma árvore que pode terminar antes do cursor. Decidir uma edição com ela deixaria marcas órfãs. Por isso `tree.ts` sempre espera a árvore chegar ao ponto editado: num aparelho lento a tecla demora, mas não erra.
- As linhas escondidas são lidas por bloco e reaproveitadas entre edições, porque o parser mantém o mesmo objeto para um bloco que não mudou.
- Nada que seja escondido ou substituído pode conter uma quebra de linha (o CodeMirror lança uma exceção). Links e imagens divididos em duas linhas aparecem como foram escritos.

### 9.5 Segurança

- O conteúdo do Drive não é confiável. Nada do documento passa por `innerHTML`: os widgets usam a API do DOM e `textContent`. **HTML no documento aparece como texto** e nunca é interpretado, por isso não há sanitizador.
- `links.ts` só abre `http`, `https`, `mailto` e `tel`, com `noopener`, e só por ação deliberada (Ctrl+clique ou o botão do balão).
- Imagens externas só carregam por `https`, sem `referrer`. As demais viram um rótulo, exceto as guardadas pelo DrivePad (§11.6). Abrir uma nota com imagem remota ainda revela o endereço IP ao servidor da imagem.

### 9.6 Limitações

- Links por referência (`[a][1]`), notas de rodapé e HTML aparecem como foram escritos.
- O alinhamento de colunas (`:---:`) é preservado no arquivo, mas não é desenhado.
- Documentos muito grandes ficam lentos nos dois modos. No tradicional, o custo é do próprio textarea do navegador.
- No Windows com teclado ABNT2, Ctrl+Alt+1 a 6 equivale a AltGr e digita `¹²³£¢¬` em vez de aplicar o título. Use o menu de título ou digite `# `.

### 9.7 Convivência com versões anteriores ao Markdown

A versão antiga monta o nome como `${título}.txt` e, a cada envio, corrige o nome do arquivo se ele for diferente. Para ela, `nota.md` é uma nota chamada "nota.md".

| Na versão antiga | Nome do arquivo depois | Na versão nova |
|---|---|---|
| Só sincronizar, ou excluir | `nota.md` | Sem efeito |
| Editar, restaurar ou resolver um conflito a favor do texto local | `nota.md.txt` | Continua sendo a nota Markdown "nota" |
| Renomear para "agenda" | `agenda.txt` | Vira texto simples, com o mesmo conteúdo |

- O conteúdo não se perde e não surgem duplicatas: o vínculo é o ID da nota em `appProperties`, não o nome.
- O app novo não devolve o nome sozinho. Com uma versão antiga ainda em uso, as duas renomeariam o arquivo sem parar. O nome volta a `.md` quando a nota é renomeada no app novo.
- **Reconhecimento:** um dispositivo que recebeu a nota na versão antiga a registrou como texto, com o título "nota.md". No início de cada sincronização, `recognizeMarkdown()` corrige as notas cujo último nome conhecido no Drive termina em `.md` (ou `.markdown`). Só mudam formato e título locais, inclusive os guardados no conflito e na base de comparação. Conteúdo, datas, versões, hash e fila ficam iguais, e nada é enviado ao Drive. Repetir não tem efeito.
- Uma nota que o dispositivo já conhecia como `nota.md.txt` continua como texto: pelo nome, ela pode ser uma nota antiga chamada "nota.md".

## 10. Pastas

### 10.1 Modelo (banco versão 4)

```ts
interface Folder {
  id: string                 // UUID, o mesmo em todos os dispositivos
  name: string
  parentId: string | null    // null = raiz (a própria pasta DrivePad)
  accountId: string | null   // null = só neste dispositivo
  createdAt; updatedAt; deletedAt
  syncStatus: 'pending' | 'synced'
  // Base de três vias, gravada quando o Drive confirma:
  driveFolderId; remoteName; remoteVersion; syncedName; syncedParentId
}
```

- A hierarquia é feita de **IDs**, nunca de nomes ou caminhos. As regras puras ficam em `features/folders/folderRules.ts`, sem recursão.
- A migração só **acrescenta** a tabela `folders` e um índice em `notes`. Nenhuma nota é reescrita: `folderId` ausente significa raiz. Nada entra na fila, nada é enviado. Uma janela ainda aberta na versão anterior continua gravando.
- Uma pasta está pendente quando difere da base (`name ≠ syncedName`, `parentId ≠ syncedParentId` ou sem `driveFolderId`).
- Limites: 50 níveis (o Drive aceita 100) e nomes únicos entre irmãs, sem diferenciar maiúsculas.

### 10.2 Regras

- **Toda nota nova nasce na raiz**, exceto a criada por **Novo arquivo** no menu de uma pasta. A regra da raiz vale também para cópias ("Duplicar", "Manter as duas") e versões restauradas como nota nova. Desfazer uma exclusão devolve a nota à pasta dela, se ainda existir.
- **Novo arquivo** usa o mesmo fluxo de criação, com a pasta de destino. A nota pertence à conta da pasta, como uma subpasta: dentro de uma pasta só local, ela também fica só local. Se a pasta foi excluída nesse meio-tempo, a nota vai para a raiz.
- Pastas não são selecionáveis: clicar na linha só abre ou fecha. **Nova pasta** cria na raiz; **Nova subpasta**, no menu, dentro da pasta.
- A raiz não tem linha própria na lista. Ela é o destino de soltar na área vazia, sobre uma nota da raiz ou na faixa que aparece embaixo durante o arraste. As folgas entre linhas e as margens não são destino. Pastas abertas só por pairar voltam a fechar, exceto no caminho até onde o item foi solto.
- Mover muda só o lugar: ID, texto, data de edição, histórico e arquivo do Drive continuam os mesmos.
- Recusados: mover uma pasta para ela mesma ou para uma descendente, nome repetido no destino, pasta de outra conta.
- Uma nota que sincroniza, ao entrar numa pasta só local, faz essa pasta (e as de cima) sincronizar também. O contrário não acontece: uma nota local continua local dentro de uma pasta sincronizada.

### 10.3 No Drive

Cada pasta é uma pasta real do Drive, com `appProperties: { drivepad: 'folder', drivepadFolderId: <uuid> }`. Mover usa `addParents`/`removeParents`, sem reenviar conteúdo. Edição, nome e lugar de uma nota vão na mesma requisição.

### 10.4 Sincronização

**Pull** (`services/sync/remoteTree.ts`, `folderStore.ts`):

1. Uma única busca traz todas as pastas do app (inclusive na lixeira). As alcançáveis a partir da pasta DrivePad formam a árvore viva.
2. As notas de todas as pastas são listadas em grupos de 40, sem uma consulta por pasta.
3. As pastas são aplicadas numa transação, comparando campo a campo com a base, e a hierarquia é conferida (`repairHierarchy`).
4. As notas são reconciliadas (seção 8.5). Notas cuja pasta deixou de existir vão para a raiz.

**Push**: pastas criadas, renomeadas ou movidas (pais primeiro) → notas → exclusões de pastas (de dentro para fora). Uma nota espera a pasta dela: nunca é criada em outro lugar.

| Situação | Resultado |
|---|---|
| Movida ou renomeada em dois lugares | Vale a alteração local de quem sincroniza por último |
| Editada em um lugar e movida em outro | As duas mudanças valem, sem conflito |
| A movida para B aqui, B movida para A lá | O movimento ainda não enviado é descartado |
| Mesmo nome criado offline em dois dispositivos | As duas ficam; uma vira "Nome 2", a mesma em todos |
| Pasta excluída aqui, nota ou subpasta nova nela lá | A nota ou subpasta vai para a raiz |
| Resposta perdida ao criar | A pasta ou o arquivo é reconhecido pelo ID e adotado |
| Pasta DrivePad perdida | A hierarquia é recriada na pasta nova |

A busca do Drive pode demorar a refletir mudanças. Por isso uma pasta ou nota que falta na listagem é conferida com `files.get` antes de ser considerada removida, e uma listagem mais antiga que a base é ignorada.

### 10.5 Exclusão

**O app nunca manda uma pasta para a lixeira.** Isso levaria junto tudo o que há nela, e com o escopo `drive.file` não há como saber o que é "tudo": arquivos de outros programas ficam fora de toda listagem, sem nenhum sinal (`incompleteSearch` e `nextPageToken` só dizem se a busca terminou, e `canTrashChildren` só existe em drives compartilhados). Uma listagem vazia não prova que a pasta está vazia. Ver e listar tudo exigiria `drive` ou `drive.metadata.readonly`, escopos restritos, com verificação do Google e acesso aos dados de todo o Drive do usuário.

Em vez disso, a pasta é **liberada**: só o marcador privado muda (`drivepad: 'folder'` → `'released'`). Ela continua no Drive com o que tiver dentro e some do app em todos os dispositivos.

1. Numa transação local, as notas da pasta e das subpastas vão para a raiz e as pastas viram tombstones.
2. No Drive, as notas e subpastas saem primeiro, de dentro para fora. Enquanto houver uma nota ou subpasta do app lá dentro, a pasta não é liberada. Se algo falhar no meio, a próxima sincronização continua de onde parou. Uma listagem incompleta é um erro, nunca uma lista vazia.
3. O que outro dispositivo puser na pasta nesse instante conta como estando na raiz, e a próxima sincronização o leva para lá (`leaveReleased`).
4. Se alguém mandar uma pasta com notas para a lixeira pelo site do Drive, ela é tirada de lá, as notas vão para a raiz e a pasta é liberada: **excluir uma pasta nunca exclui notas**. Uma nota mandada sozinha para a lixeira continua sendo uma exclusão.
5. Pastas **DrivePad** duplicadas (dois dispositivos criando ao mesmo tempo) seguem a mesma regra: são liberadas, não excluídas.

### 10.6 Interface

- `features/folders/treeRows.ts` transforma pastas e notas numa lista plana de linhas visíveis. As linhas são memorizadas: digitar não redesenha a árvore.
- Cada nível desloca a linha inteira (seta, ícone e título juntos; `indent` em `rowStyles.ts`): 14 px até o 4º nível, 6 px até o 8º, e para, para sobrar espaço ao nome. A dica do título mostra o caminho inteiro.
- Ícones e setas são preferências do dispositivo (`showTreeIcons`, `showTreeArrows`; padrão: só ícones), puramente visuais: clique, teclado, arraste e menus são da linha. `setTreeIndicator()` recusa esconder os dois, porque uma pasta vazia ficaria igual a uma nota. Com as setas visíveis, as notas começam onde começam os ícones das pastas; sem elas, nada é reservado.
- O arrastar e soltar é o nativo do navegador, sem dependência nova, com um tipo de dado próprio (soltar no editor não faz nada). Parar sobre uma pasta fechada só a abre. Em telas de toque o arrastar é desligado, e o caminho é o menu ("Mover para…").
- As pastas abertas ficam nas preferências do dispositivo e não sincronizam.

### 10.7 Limitações

- **Pastas e arquivos criados à mão no Drive não aparecem** (escopo `drive.file`). Por isso pastas excluídas no app ficam no Drive (seção 10.5), e o usuário as remove por lá se quiser.
- **Versões anteriores do app ainda mandam pastas para a lixeira.** Atualize todos os dispositivos.
- **Versões anteriores do app não conhecem subpastas.** Num dispositivo desatualizado, notas que foram para uma pasta aparecem como removidas (com cópia em Versões guardadas). Os arquivos do Drive não são tocados, e as notas voltam quando o dispositivo é atualizado. Atualize todos os dispositivos antes de organizar em pastas.
- O Drive não tem escrita condicional. Dois dispositivos mudando a mesma pasta no mesmo instante podem levar mais de uma sincronização para concordar. Não é uma consistência instantânea.
- Uma nota em conflito dentro de uma pasta excluída segura a remoção da pasta no Drive até o conflito ser resolvido.
- O nome das notas continua único no app inteiro, não por pasta.

## 11. Imagens (em andamento)

**O que existe:** tabelas locais, validação de arquivos, repositório, leitura das referências no Markdown, ajuste da busca, **exibição** nos dois modos de edição (§11.6), **sincronização** com o Drive (§11.8), **inserção** pela interface: escolher, colar e soltar, descrição e remoção no modo visual (§11.9), e **otimização automática** das imagens novas (§11.10).

**O que não existe:** limpeza de imagens sem uso (nem no dispositivo, nem no Drive), redimensionar pela interface e inserir em anotações `.txt`.

### 11.1 Modelo (banco versão 5)

| Tabela | Chave e índices | Conteúdo |
|---|---|---|
| `assets` | `id`, `sha256` | `mime`, `size`, `width`, `height`, `sha256`, `originalName`, `createdAt`, `lastUsedAt` |
| `assetBlobs` | `id` (o mesmo de `assets`) | `blob` |
| `assetFiles` | `[accountId+assetId]`, `assetId` | `driveFileId`, `reservedDriveId`, `status`, `retryCount`, `nextAttemptAt`, `lastError` |

- **Imagens são imutáveis.** Um ID representa sempre os mesmos bytes. Substituir uma imagem é criar outra.
- **Os bytes ficam numa tabela própria**, para que listar imagens nunca os carregue.
- **`assetFiles` é por conta.** A mesma imagem pode estar em várias contas ou em nenhuma. Só a sincronização de imagens escreve nela (§11.8).
- **Imagens não entram na `syncQueue`.** Versões anteriores tratam todo item que não é pasta como nota e apagariam os das imagens (`cleanupOrphans`).
- `width` e `height` são as dimensões **exibidas**, já com a rotação EXIF dos JPEG.

### 11.2 Migração 4 → 5

- Só cria tabelas. Não há função de migração, e nenhum registro existente é lido ou gravado. Se falhar, o navegador desfaz tudo e o banco continua na versão 4.
- **Aba antiga aberta:** o Dexie fecha a conexão dela ao receber `versionchange`, depois de terminar as gravações em andamento, e a reabre no próximo uso. Ela continua gravando.
- **Aba que não solta o banco** (evento `blocked`): `databaseStatus.ts` acompanha a abertura e `DatabaseNotice` pede "Feche as outras abas do DrivePad para continuar a atualização.". Nada é forçado, e a atualização segue sozinha quando a aba é fechada.
- O código da versão 4 abre e grava num banco já na versão 5, sem tocar nas tabelas novas.

### 11.3 Validação (`features/assets/`)

- `validateImage()` é a única entrada. Aceita PNG, JPEG, WebP e GIF. Os limites ficam em `assetLimits.ts`: 10 MB, 50 megapixels e 16.384 pixels de lado.
- **O formato vem dos bytes.** Extensão e `File.type` não são usados: um PNG chamado `.jpg` é aceito e registrado como PNG, e uma página chamada `.png` é recusada. SVG é recusado com mensagem própria.
- `imageFormats.ts` percorre a estrutura do arquivo até o fim **sem decodificar pixels**, então as dimensões são conhecidas antes de qualquer memória ser reservada para elas.
- O que é guardado é uma cópia em memória dos bytes verificados, sem alteração. Os metadados do arquivo, inclusive a localização das fotos, são mantidos.
- **Limitação:** só o PNG tem verificação interna (CRC). Num JPEG, WebP ou GIF, um dano no meio dos pixels que não quebre a estrutura passa, e aparece como defeito na imagem.

### 11.4 Repositório (`services/storage/assetsRepository.ts`)

- Metadados e bytes são gravados e removidos na mesma transação. As notas nunca participam da gravação: uma imagem que não cabe não impede uma nota de ser salva.
- A mesma imagem (SHA-256, tamanho e formato iguais) reaproveita o asset existente, mesmo com duas abas ao mesmo tempo.
- `AssetStorageError` informa `quota` ou `failed`. O Dexie pode relatar falta de espaço como `AbortError`, com a causa em `inner`: `isQuotaError()` procura por ela.
- `removeUnused()` recusa remover uma imagem citada em qualquer nota (inclusive excluídas e os dois lados de um conflito), em cópias de recuperação ou vinculada a uma conta. **Nada a chama: não há limpeza automática.**

### 11.5 Referências no Markdown

```md
![Descrição](drivepad-asset:<uuid>#w=400)
```

- `#w=` é a largura de exibição em pixels, opcional, de 1 a 4096. Nunca altera o arquivo. Uma largura inválida, ou outra opção depois do `#`, é ignorada: a imagem continua sendo aquela, para não parecer sem uso.
- `findAssetReferences()` só lê, e devolve as posições no texto. Ignora o que está em código (crases, blocos cercados e blocos recuados com 4 espaços ou tab), em blocos e comentários HTML e referências em mais de uma linha. Não usa o analisador do editor visual, que só é carregado com ele; os testes comparam os dois.
- `blockReader()` acompanha, linha a linha, em que citações e itens de lista o texto está, pelas mesmas regras do analisador do editor visual (inclusive onde ele se afasta do CommonMark), para que os dois modos mostrem as mesmas imagens:
  - uma cerca termina com a citação ou o item em que foi aberta, fechada ou não, e só é fechada por outra no mesmo lugar;
  - o recuo é contado a partir do texto do item ou da citação; logo depois de um parágrafo, uma linha recuada o continua e não é código;
  - num bloco HTML não há Markdown, nem cercas. `HTML_BLOCKS` tem as sete formas de começar um e onde cada uma termina. `<div>` e semelhantes vão até uma linha vazia, e não até `</div>`. Uma tag qualquer sozinha na linha só começa um bloco se não continuar um parágrafo. O resto é HTML em linha, e as imagens ao redor valem;
  - um comentário no meio de um parágrafo vai até o primeiro `-->` do mesmo parágrafo; sem ele, é texto. Entre comentário e crases, vale o que abre primeiro;
  - numa tabela, cada célula é lida à parte: o que abre numa célula não fecha em outra. Só o necessário para isso é interpretado (a segunda linha faz a tabela, e `|` não escapado separa as células).
- **Diferenças conhecidas** (construções que o leitor não interpreta): uma referência dentro de um atributo de tag no meio de um parágrafo, ou do título de uma definição de link (`[a]: …`), entra na faixa, mas não aparece no modo visual, assim como uma imagem de tabela com `|` sem escape na descrição; crases dentro de `<endereço>` são lidas como código e deixam a imagem fora da faixa.
- **Busca:** nas notas Markdown, o endereço e a largura são trocados por espaços antes da busca (`searchableContent`). A descrição continua pesquisável, e as posições no texto não mudam.
- **Fora do DrivePad** a referência não abre: o arquivo `.md` baixado, ou aberto em outro programa, mostra só a descrição. Versões anteriores do app mostram o rótulo e preservam o texto.

### 11.6 Exibição

- `assetImages` (`features/assets/assetImages.ts`) é a única origem das imagens na tela, para os dois modos. Cada imagem é lida uma vez e tem um só endereço `blob:`, por mais vezes que apareça. Quem mostra uma imagem chama `use()`, e 2 s depois de o último sair o endereço é revogado. A espera evita reler ao rolar, editar ou trocar de modo.
- As imagens que aparecem juntas são procuradas numa só consulta aos metadados.
- **Estados:** `loading`, `ready`, `unavailable` (não está neste dispositivo, ou a leitura falhou) e `invalid` (está, mas não pode ser exibida). Depois de 15 s sem resposta do banco, `loading` vira `unavailable`. Uma imagem indisponível é procurada de novo quando volta a ser aberta.
- **Como se detecta uma imagem inválida:** o evento `error`, um `load` com largura 0 (o Firefox faz isso) ou um tamanho em bytes diferente do registrado (o Chromium aceita um PNG cortado e não desenha nada). Um dano que mantém o tamanho e ainda deixa o navegador desenhar algo aparece como defeito na imagem.
- **Modo visual:** `assetWidget.ts` substitui a referência, só na parte visível do documento. A largura é a menor entre a original (ou `#w=`), a do editor e a que resulta em 24rem de altura. O espaço é reservado com as dimensões guardadas e, ao carregar, vale a proporção da própria imagem. O balão e o diálogo de links não se aplicam a estas imagens.
- **Modo tradicional:** `AssetStrip` fica abaixo do `textarea` e mostra uma miniatura por referência, com a linha e a descrição. Só as miniaturas à vista são lidas. Um clique leva o cursor à referência, procurada no texto daquele instante.
- Imagens externas seguem o caminho de antes (`ImageWidget`): não são guardadas e não aparecem na faixa.

### 11.7 Pendências

**Antes de publicar a versão 5**
- Testar num iPhone: guardar e reabrir imagens após fechar o Safari e no app instalado, falta de espaço, memória e a migração com uma aba suspensa em segundo plano.

**Da sincronização (§11.8)**
- Validar no Drive real com `scripts/drive-check`, seção 5 (5.1 a 5.8 automáticas, 5.9 manual): ID reservado no upload resumable, `Location` e `Range` legíveis no navegador, `sha256Checksum` na resposta, onde o Drive recusa um ID em uso, retomada com a aba aberta, resposta perdida e aba fechada. Até lá, tudo isso foi testado só no Drive simulado e contra um Google simulado. **Se `Range` não for legível, nenhuma imagem maior que 2 MB é enviada** (o envio para com "não avança"): a 5.2 mostra isso.
- Ainda não verificado no Drive real: restaurar da lixeira movendo de pasta.
- Uma versão anterior aberta no mesmo dispositivo não conhece `assetFiles` nem a pasta `Assets`: não envia imagens, mas também não as atrapalha.
- Limpeza de imagens órfãs (no dispositivo e no Drive): etapa futura. Nada é apagado automaticamente.
- A limitação de texto da §8.8 (atualização abandonada que chega depois) continua pendente e independente das imagens.

### 11.8 Sincronização (`services/assets/`)

**Separada das notas.** Motor (`assetSyncEngine.ts`), registros (`assetSyncStore.ts`, tabela `assetFiles`) e agendador (`assetScheduler.ts`) próprios. A trava é `drivepad:assets`, e nunca `drivepad:sync`: uma nota nunca espera por uma imagem, e nenhuma falha de imagem (envio, download, cota, autorização) para a sincronização de notas. A `syncQueue` não é usada, e o motor de notas não foi alterado. As operações de imagem do Drive ficam em `AssetDriveApi`, fora da `DriveApi` das notas.

**No Drive.** Pasta `Assets` dentro da pasta DrivePad, marcada com `drivepad: 'assets-folder'`. Cada imagem é **um arquivo novo**, nunca atualizado: nome `<uuid>.<formato>`, `appProperties` `drivepadAssetId` e `drivepadSha256`. O app não apaga, não substitui e não sobrescreve arquivos de imagem.

**Pasta `Assets`** (mesmas proteções da pasta DrivePad, §7):
- O ID é reservado (`generateIds`) e gravado antes da criação. Uma resposta perdida é repetida com o mesmo ID: 409 quer dizer que ela existe.
- Criada e ainda não mostrada: é usada pelo ID e **nunca criada de novo**. As outras pastas `Assets` que o Drive já mostra são consideradas junto com ela, para que nenhuma imagem pareça ausente. Depois de 24 h sem aparecer, passa a ser só origem para restaurar, se houver outra; se não houver, a sincronização de imagens para com um erro que explica isso.
- Com mais de uma (dois dispositivos ao mesmo tempo), as imagens novas vão para a mais antiga, e os arquivos de todas são considerados: um arquivo numa pasta duplicada é baixado e adotado de lá, sem ser movido nem reenviado. Nenhuma é apagada, e elas **não são unidas**. Se a mais antiga for para a lixeira, outra que exista passa a ser usada, sem criar uma nova. Limite: só as 10 pastas perdidas mais recentes continuam como origem.
- Uma pasta na lixeira, ou que ficou numa pasta DrivePad substituída, é perdida: cria-se outra, e a antiga continua como origem para restaurar imagens.
- Fica gravada em `driveAccounts.assetsFolder`, preservada ao reconectar.

**Registros (`assetFiles`, por conta).** Estados `pending`, `uploading`, `synced`, `failed` e `missing`. São reconstruídos a cada execução a partir das referências `drivepad-asset:` das notas Markdown da conta (não excluídas, e os dois lados dos conflitos) e dos arquivos encontrados no Drive. Perder a tabela não faz nada ser enviado ou baixado de novo. A URL de uma sessão resumable **nunca** é gravada.

**Envio** (a imagem está aqui e não no Drive):
1. Confere os bytes locais (tamanho e SHA-256). Bytes danificados nunca são enviados (`failed`, `local-damaged`).
2. Se o Drive já tem um arquivo com o mesmo UUID, tamanho e SHA-256, ele é adotado; se está na lixeira, é restaurado.
3. Cota: `about.storageQuota`. Sempre ficam 10 MB livres para as notas; sem espaço, a imagem espera (`drive-quota`), e as outras do mesmo envio nem tentam.
4. Reserva um ID e o grava. **Toda repetição consulta esse ID primeiro**: se o arquivo existe e confere (UUID, tamanho, SHA-256 calculado pelo Drive), está sincronizado. Se existe com outros bytes, fica como está, a inconsistência é registrada e outro ID é usado.
5. Upload resumable em partes de 2 MB, cada uma com prazo (2 min). Se uma parte é cortada, o Drive é consultado (`Content-Range: bytes */total`) e o envio continua de onde parou. Se o endereço deixa de valer, volta ao passo 4. Um 409 (ao iniciar, ou na última parte, se for lá que o Drive confere o ID) quer dizer que o arquivo existe e ainda não aparece: espera.
   - **Aba aberta:** o endereço do envio fica **só na memória da aba**, por conta e imagem. Se a rede cai por mais tempo e a execução termina, a seguinte (na mesma aba) consulta o ID reservado, pergunta ao Drive quanto ele já tem e continua do byte certo, na mesma sessão. Outra conta nunca usa esse endereço.
   - **Aba fechada:** o endereço se perde, porque nunca é gravado. O registro volta a `pending` com o mesmo ID reservado; a próxima execução consulta esse ID e, se o arquivo não existe, faz um envio novo desde o primeiro byte, com o mesmo ID. Duplicar é impossível (o Drive não aceita dois arquivos com um ID) e nada é sobrescrito (uma criação com ID em uso é recusada com 409).
6. Só é `synced` quando o `sha256Checksum` do Drive é o da imagem.

**Download** (a nota está aqui e a imagem não):
- Antes de baixar: o `sha256Checksum` do arquivo tem de ser o declarado nas `appProperties`, e o tamanho no máximo 10 MB. Dois arquivos válidos com o mesmo UUID e bytes diferentes: **nenhum é escolhido** (`failed`, `divergent`), e os dois ficam registrados.
- Dois dispositivos podem enviar a mesma imagem, cada um com seu ID: ficam dois arquivos com os mesmos bytes, e vale o mais antigo (o registrado, se ainda serve). `driveFileId` é o arquivo que **este** dispositivo adotou.
- Na lixeira, ou numa pasta perdida: restaurado (movido para a `Assets` em uso) antes de baixar.
- Antes de gravar, confere o espaço local (`navigator.storage.estimate`, 50 MB de folga), e depois o tamanho, o SHA-256 e `validateImage`. Uma imagem inválida não é gravada.
- Grava com o mesmo UUID (`assetsRepository.storeAs`). Outros bytes já guardados com esse UUID nunca são substituídos.
- Download cortado: nada é gravado, e tenta de novo.

**Não encontrada no Drive.**
- Com cópia aqui: é reenviada, com um ID novo.
- Sem cópia: `missing`. Pode ser só que a nota chegou antes da imagem. Por isso é procurada de novo com espera progressiva (até 8 tentativas) e, depois disso, quando aparece na tela ou quando chegam notas.
- Uma nota que chega antes da imagem mostra "indisponível neste dispositivo". Quando a imagem chega, a tela a mostra sozinha (`assetImages.refresh`, também nas outras abas, por `BroadcastChannel`).

**Arquivos removidos do Drive** (imagens que estão aqui e já foram sincronizadas):
- Toda execução que lista os arquivos de imagens, por qualquer motivo, confere essas imagens na mesma listagem, sem requisição a mais.
- Sem isso, uma conferência só para isso é feita 24 h depois da última listagem: o resultado ocioso informa essa hora (`retryAt`) e o agendador acorda nela. Ela não depende de notas.
- A conferência custa uma leitura da pasta `Assets` e duas listagens (a pasta DrivePad e as imagens), seja qual for o número de imagens.
- Um arquivo que a listagem não mostra é lido pelo ID antes de ser reenviado, porque uma listagem atrasa e um arquivo recém-enviado não pode ser enviado duas vezes.
- Sem nenhuma imagem deste dispositivo no Drive, nunca acontece.

**Quando roda.**
- Depois de cada sincronização de notas, e quando uma imagem na tela não está aqui (300 ms, para juntar as de uma nota).
- Quando a rede volta, quando vence a espera de uma nova tentativa, e quando vence a conferência diária.
- Sem nada pendente, a execução só lê o banco local e **não faz requisição nenhuma**.

**Ordem.** Uma transferência por vez:
1. imagens na tela;
2. envios;
3. downloads das 20 notas alteradas mais recentemente;
4. os demais.

**Rede.**
- Downloads que não são para a tela só acontecem em Wi-Fi ou cabo.
- Se o navegador não informa a rede (Firefox e Safari não informam), celular e tablet (ponteiro principal de toque) são tratados como em dados móveis, e computador não.
- Em **Configurações → Armazenamento**, o usuário pode autorizar dados móveis.
- Imagens na tela sempre são baixadas.

**Falhas.**
- Rede, 5xx e 429: espera progressiva (até 1 h), e a execução para.
- Token perdido: para, a imagem volta a `pending` sem contar tentativa, e `needs-auth` não é marcado aqui (as notas fazem isso).
- Outras recusas: espera progressiva e, depois de 8 tentativas, `failed`. Uma imagem com `failed` é procurada de novo quando aparece na tela.
- `lastError` e `mismatches` (até 20 arquivos inconsistentes por imagem, com tamanho e SHA-256) ficam no registro para diagnóstico. Inconsistências também vão para o console.

**Troca de conta.**
- O agendador aborta a requisição em andamento.
- O cliente do Drive de cada execução confere, logo antes de cada requisição, se a conta ainda é a conectada, e recusa enviar se não for.
- Toda escrita local leva a conta da execução. Um resultado cancelado é descartado (os bytes baixados não são gravados), e o registro da conta antiga volta a `pending`.

**Várias abas:** a trava `drivepad:assets` (Web Locks) deixa uma execução por vez. Um envio interrompido por uma aba fechada volta a `pending` na execução seguinte, com o mesmo ID reservado. O endereço de um envio é da aba que o começou: outra aba começa um envio novo com o mesmo ID.

### 11.9 Inserção pela interface

Três caminhos, um só fluxo (`components/editor/useImageInsertion.ts` → `features/assets/insertImages.ts`):

1. **Guardar.** Cada arquivo, um por vez, passa por `validateImage` e `assetsRepository.create`. A mesma imagem (SHA-256, tamanho e tipo) reaproveita o asset existente. Um arquivo recusado não impede os outros; cada recusa vira uma mensagem curta com o nome do arquivo. Um arquivo que o navegador diz não ser imagem (vídeo, PDF) nem é lido.
2. **Conferir.** Antes de tocar no texto, o editor confere se ainda mostra o mesmo documento (`EditorHandle.document`, que muda a cada anotação carregada, mas não na troca de modo). Se outra anotação foi aberta, ou a anotação foi apagada, ou a conta mudou, nada é inserido em lugar nenhum e um aviso diz isso. As imagens guardadas ficam no dispositivo, sem referência, como qualquer imagem removida.
3. **Inserir.** `surface.insertText` coloca as referências como se fossem digitadas (desfazível, salvas pelo autosave), uma por linha, acrescentando quebras de linha só onde faltam. Uma seleção é substituída. Depois, `assetImages.refresh` mostra a imagem caso ela estivesse marcada como indisponível.

Nenhum componente envia nada ao Drive. A sincronização de imagens (§11.8) acha as referências novas sozinha, depois da sincronização das anotações. Offline, tudo funciona localmente, e o envio acontece quando a conexão volta.

**Os caminhos**
- **Escolher:** botão "Inserir imagem" (só modo tradicional, ao lado do título), item "Imagem…" no menu "+" da barra do modo visual e "Editar → Inserir imagem…". Usa um `<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple>`, que no celular abre o seletor nativo. Nenhuma permissão é pedida.
- **Colar (Ctrl+V):** só quando a área de transferência traz arquivos de imagem **e nenhum texto**. Planilhas e editores de texto põem uma imagem do que foi copiado junto do texto, e o texto é o que o usuário quer. Sem imagem, a colagem é a do editor, como sempre.
- **Soltar:** só arrastes de arquivos (`types` contém `Files`). Mover texto dentro do editor não é interceptado. Enquanto o arquivo está sobre o editor, aparece um contorno tracejado discreto, "Solte para inserir". No modo visual, a imagem vai para o ponto onde foi solta (`view.posAtCoords`); no tradicional, para o cursor (o textarea não informa a posição de um ponto). Arquivos soltos nunca chegam ao editor: sem isso, o navegador inseriria o nome ou os bytes.

Os eventos são capturados num elemento em volta do editor (fase de captura), antes do CodeMirror e do textarea. Em anotações `.txt`, soltar uma imagem mostra "Imagens só podem ser inseridas em anotações Markdown." e não insere nada; colar texto continua normal.

**No modo visual**, um clique na imagem a seleciona inteira, com contorno, e mostra "Descrição", "Abrir" e "Remover" (`editor/visual/assetActions.ts`):
- **Descrição** abre um diálogo. Muda só o texto entre colchetes (com `\`, `[` e `]` escapados e numa linha só). A descrição é opcional.
- **Abrir** mostra o arquivo guardado numa aba nova (`blob:` revogado depois de 60 s). Se a imagem não está neste dispositivo, aparece um aviso.
- **Remover** tira a referência, e a linha quando a imagem estava sozinha nela. A imagem continua no dispositivo e no Drive; Ctrl+Z a traz de volta.

Delete e Backspace também removem a imagem selecionada, como qualquer texto. As imagens já mantêm a proporção (§11.6).

**No modo tradicional**, a referência aparece no texto, com a sintaxe. A faixa de miniaturas continua igual: um clique leva à referência. Descrição e remoção são edições do próprio texto.

**Mensagens** (curtas, em português): formato não aceito, arquivo grande demais, imagem corrompida, sem espaço no dispositivo, falha ao guardar, anotação trocada ou apagada antes de terminar. "Guardando a imagem…" só aparece se demorar mais de 0,4 s.

### 11.10 Otimização automática (`features/assets/imageOptimization.ts`)

Toda imagem nova é otimizada antes de ser guardada, no navegador, sem enviar nada a lugar nenhum. As imagens já guardadas não são reprocessadas. A otimização acontece entre `validateImage` e `assetsRepository.create` (`storeImages`). O asset guardado, com seu SHA-256, tamanho, tipo e dimensões, é o da versão otimizada, e é ela que a sincronização envia e o Drive confere. Nada mudou no banco (sem migração), na fila ou no protocolo de envio.

**Por que não uma biblioteca.** Foram lidas as versões atuais (código, não só o README):
- `compresso.js` 1.0.3: núcleo pequeno, com worker. Porém:
  - para nunca ficar maior que o original, baixa a qualidade em busca binária até 0,1;
  - sem WebP (Safari), converte para JPEG com fundo branco, perdendo a transparência;
  - achata GIF, APNG e WebP animado;
  - traz um import opcional de `heic-to` (3 MB);
  - é muito nova (1.0.x, 2026).
- `browser-image-compression` 2.0.2:
  - o worker baixa o próprio script de `cdn.jsdelivr.net` por padrão, o que quebra offline e contraria "nada externo";
  - sem versão desde março de 2023;
  - também reduz qualidade e dimensões em laço até um tamanho-alvo.
- `compressorjs` 1.4.0:
  - só roda na página (sem worker);
  - converte PNG acima de 5 MB para JPEG por padrão (perde transparência).

Nenhuma confere o resultado (assinatura, decodificação, dimensões). O trabalho de fato são poucas chamadas nativas (`createImageBitmap`, `drawImage`, `convertToBlob`/`toBlob`): os codificadores são os do navegador, e a camada própria cuida só de decidir e conferir. Nenhuma dependência foi adicionada.

**Onde roda.** Num Web Worker com `OffscreenCanvas` (Chrome, Edge, Firefox 105+, Safari 16.4+); sem ele, na página. O worker:
- nasce na primeira imagem e é encerrado após 15 s ocioso;
- é encerrado se não responder em 60 s ou morrer (falta de memória);
- se não puder nem iniciar, a página faz o trabalho.

O worker (3,8 kB) e o codec (4,9 kB) são carregados sob demanda e entram no precache do PWA.

**Decisão** (`planOptimization`; todos os parâmetros em `IMAGE_OPTIMIZATION`):
- **Lado maior:** no máximo 2560 px, nunca ampliado, com a proporção mantida. O redesenho é por metades sucessivas e depois o passo final, com `imageSmoothingQuality: 'high'`.
- **Mantidos como estão:**
  - GIF, sempre;
  - qualquer imagem animada (APNG com `acTL`, WebP com `ANIM`/`ANMF`);
  - JPEG com rotação EXIF num navegador que não a aplica. Isso é detectado na hora, decodificando um JPEG 6×4 marcado como girado.
- **Com WebP:**
  - JPEG e WebP viram WebP com qualidade 0,85;
  - PNG vira WebP sem perdas, quando o navegador o escreve. O Chrome não escreve (pedir qualidade 1 dá WebP com perdas), e isso é conferido pelo chunk `VP8L`. Senão, vira WebP com qualidade 0,9. O WebP mantém a transparência.
- **Sem WebP (Safari):**
  - JPEG vira JPEG com qualidade 0,85;
  - PNG vira PNG menor, só se precisou reduzir, e nunca JPEG (texto e bordas);
  - WebP vira JPEG só se nenhum pixel for transparente; senão, PNG.
- **Critério de ganho:** a versão nova só substitui o original se for pelo menos 10% menor. Caso contrário, o original é guardado, byte a byte.

**Conferência antes de largar o original.** A versão nova passa por `validateImage` (assinatura, estrutura, limites, SHA-256). Também precisa:
- ser do tipo pedido;
- ter exatamente as dimensões planejadas;
- não ser animada;
- ser decodificada de novo pelo navegador, com as mesmas dimensões.

Qualquer erro mantém o original válido: falta de `createImageBitmap` ou canvas, memória, codificação, worker, um codificador que devolve outro formato (o Safari devolve PNG quando se pede WebP) ou um arquivo incompleto.

**Reaproveitamento.** Se os bytes originais já estão guardados (uma imagem anterior a esta otimização, ou mantida como era), esse asset é reaproveitado sem redesenhar. A mesma imagem otimizada duas vezes dá os mesmos bytes, o que foi conferido no Chrome e no Edge, e cai no mesmo asset pelo SHA-256.

**Troca de anotação ou conta durante a otimização:** `storeImages` pergunta de novo antes de guardar. Se a anotação mudou, nada é guardado nem inserido, e um aviso diz isso.

**Medições** (Chrome 159 e Edge 159, Windows, mesmos resultados). A qualidade é medida em PSNR contra o original reduzido pelo próprio navegador, com cada pixel composto sobre branco e sobre preto.

| Imagem real | Original | Guardado | Redução | PSNR |
|---|---|---|---|---|
| Foto 3840×2400 (JPEG) | 1.602.752 B | WebP 2560×1600, 127.144 B | 92,1% | 42,2 dB |
| Foto 3840×2160 (JPEG) | 1.033.330 B | WebP 2560×1440, 59.030 B | 94,3% | 46,6 dB |
| Foto 3840×2400 (JPEG) | 826.734 B | WebP 2560×1600, 38.310 B | 95,4% | 46,7 dB |
| Foto 1920×1200 (JPEG) | 542.091 B | WebP 1920×1200, 102.504 B | 81,1% | 39,8 dB |
| Foto com EXIF 6 (1200×1920 exibida) | 542.127 B | WebP 1200×1920, 99.000 B | 81,7% | 39,8 dB |
| 16000×3000 (JPEG, no limite de lado) | 2.848.530 B | WebP 2560×480, 85.152 B | 97,0% | 38,4 dB |
| 8660×5770 (JPEG, 50 MP) | 2.383.559 B | WebP 2560×1706, 133.402 B | 94,4% | 43,2 dB |
| PNG transparente 1536×1536 | 2.369.253 B | WebP 1536×1536, 494.582 B | 79,1% | 43,9 dB, alfa idêntico |
| Captura de tela com texto 1920×1080 (PNG) | 145.600 B | mantida | 0% | (WebP seria 212 a 250 kB) |
| Captura de tela com texto 2880×1800 (PNG) | 443.722 B | mantida | 0% | (WebP 0,9 a 2560 px: 407 kB) |
| GIF animado 576×324, 150 quadros | 814.995 B | mantido, mesmos bytes | 0% | |
| GIF animado 400×216, 412 quadros | 1.290.277 B | mantido, mesmos bytes | 0% | |

Na página, nenhuma tarefa longa (>50 ms) durante a otimização: o trabalho fica no worker. Uma foto de 50 MP leva cerca de 3 s.

**Limitações conhecidas**
- Capturas de tela com texto costumam ficar como PNG, inclusive acima de 2560 px: o WebP com perdas sai maior, e o Chrome não escreve WebP sem perdas.
- O redesenho converte as cores para sRGB e descarta EXIF e perfil ICC. Fotos em Display P3 (iPhone) podem perder um pouco de saturação nos extremos. A data e o local da foto não ficam no arquivo guardado.
- Firefox e Safari não foram testados em navegador real: o Firefox não está instalado nesta máquina, e o Safari será testado no iPhone. O caminho sem WebP foi testado no Chrome, forçando `webp: false` com os codificadores reais.
- A mesma imagem otimizada em navegadores diferentes pode dar bytes diferentes, e portanto dois assets.

## 12. Abrir arquivos do computador ("Abrir com DrivePad")

**Entradas, um só fluxo.** O sistema ("Abrir com", menu de contexto) entrega os arquivos ao PWA instalado pela File Handling API: `file_handlers` no manifesto (gerado de `src/features/files/textFileTypes.ts`), `launch_handler: focus-existing` (a janela aberta recebe os arquivos) e `window.launchQueue`, ouvido em `main.tsx` antes de o app montar. O menu e a paleta ("Abrir arquivo…") usam `showOpenFilePicker`, ou um `<input type=file>` onde ele não existe. Tudo cai em `openTextFiles` (`src/features/files/openFiles.ts`).

**Leitura.** Até 5 MB, só UTF-8 (BOM preservado), byte NUL = binário. O conteúdo nunca é convertido nem executado: `.md`/`.markdown` viram anotação Markdown; todo o resto, anotação de texto com o nome inteiro no título (`dados.json`, `newFileExtension: ''`), aberta no editor de texto simples.

**Armazenamento.** É uma anotação comum, local (`accountId: null`), com `localFile` (nome, tamanho, data, MD5 do texto lido ou gravado). Não vai ao Drive até o usuário vinculá-la a uma conta; outro aparelho recebe a anotação, nunca o vínculo com o arquivo.

**O handle do arquivo fica só em memória** (`sessionHandles`). No Chromium, um registro do IndexedDB com um `FileSystemFileHandle` relido não pode mais ser regravado ("DataError: Failed to write blobs"), o que impediria salvar a anotação; e handles relidos podem não responder. Por isso gravar no arquivo original (Ctrl+S, com permissão do navegador e sem sobrescrever mudanças feitas por outro programa) só vale para arquivos abertos na janela atual. Depois de reabrir o app, abrir o arquivo de novo devolve essa possibilidade.

**Reconhecer um arquivo de novo: nunca só pelo nome.** Entre as anotações de arquivos com o mesmo nome:
- *comprovado*: o navegador confirma que é o mesmo arquivo (handle desta sessão). Só então a anotação recebe o que o arquivo tem de novo, se não tinha texto próprio; se os dois mudaram, o arquivo abre numa anotação nova e a antiga fica como está;
- *provável* (sem handle para perguntar, ou o navegador não responde): a única anotação cujo arquivo tinha o mesmo tamanho, data e texto (MD5) quando o DrivePad o leu ou gravou pela última vez. Só reabre; o texto da anotação nunca é trocado;
- qualquer outro caso (mudou por fora entre sessões, duas anotações servem, nenhuma serve): nova anotação, a anterior intacta, e um aviso de que não foi possível confirmar que era o mesmo arquivo.
