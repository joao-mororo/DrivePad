# DrivePad: arquitetura e plano de implementação

Este documento registra a análise dos requisitos, os riscos identificados, as estruturas de dados, os fluxos principais e as decisões técnicas. Ele é atualizado ao fim de cada fase.

## 1. Riscos arquiteturais identificados

| # | Problema | Decisão |
|---|----------|---------|
| R1 | O escopo `drive.file` só enxerga arquivos **criados pelo próprio app** (mesmo Client ID). Um `.txt` criado à mão na pasta do Drive não aparece. | Aceito: é o escopo mínimo e funciona entre dispositivos, porque todos usam o mesmo Client ID. Fica documentado para o usuário. Importar arquivos externos, se um dia for necessário, deve usar o Google Picker, que concede acesso arquivo a arquivo, sem ampliar o escopo. |
| R2 | O Google Identity Services, no modelo de token para SPA, **não fornece refresh token** nem renovação silenciosa. O access token dura o que o Google informar em `expires_in` (cerca de 1 h), e um novo só pode ser pedido com `requestAccessToken()` a partir de um gesto do usuário. | O token fica só em memória. Persistimos apenas o e-mail (como `login_hint`) e o fato de a conta estar conectada. **Não há renovação automática.** Quando o token expira, é rejeitado ou a página é recarregada, a sincronização para, a fila fica intacta e o indicador mostra "Sincronização pausada" (perda durante o uso) ou "Reautorização necessária" (app recém-aberto). Cerca de 5 min antes da pausa, um aviso oferece a renovação. O clique em "Renovar" usa `prompt: ''` + `login_hint`, então quem já consentiu não vê a tela de consentimento de novo. A edição local continua normalmente. Detalhes na seção 7.1. |
| R3 | A Drive API v3 **não tem escrita condicional** (não há `If-Match`/ETag). Entre o "verificar `md5Checksum`" e o "enviar", outro dispositivo pode escrever. | A janela é pequena: a verificação é feita imediatamente antes do upload. Se ela ocorrer, o Drive guarda as revisões anteriores do arquivo (via `revisions` API), então nada é perdido de forma irrecuperável. A limitação fica documentada. |
| R4 | O Chrome **não deixa a página interceptar Ctrl+N** em aba comum (a tecla abre uma nova janela). | Ctrl+N funciona no PWA instalado. Na aba do navegador há a alternativa **Alt+N** e o menu Arquivo. |
| R5 | O IndexedDB pode ser apagado pelo navegador quando falta espaço, ou pelo Safari após 7 dias sem uso, se o app não estiver instalado. | Chamamos `navigator.storage.persist()` na inicialização e mostramos o resultado nas configurações. A sincronização com o Drive é a garantia definitiva. |
| R6 | Fechar a aba durante o debounce de salvamento. | Debounce curto (400 ms), mais *flush* imediato em `visibilitychange` (hidden), `pagehide`, troca de nota, perda de foco e Ctrl+S. Se ainda houver alteração não gravada, o `beforeunload` pede confirmação. |
| R7 | Várias abas abertas ao mesmo tempo. | O Dexie (`liveQuery` com BroadcastChannel) propaga as mudanças entre abas. Na Fase 2, a sincronização roda sob `navigator.locks` (um único executor por origem). Limitação: editar **a mesma** nota em duas abas ao mesmo tempo faz valer a última gravação local. |
| R8 | Undo/redo e posição do cursor em textarea controlado pelo React. | O editor é um único textarea **não controlado**; `useEditorSession` troca o texto manualmente ao mudar de nota e só aplica mudanças externas quando não há digitação pendente. Assim o histórico nativo de desfazer e o cursor ficam intactos. Inserções programáticas usam `execCommand('insertText')`, que preserva a pilha de undo. |
| R9 | Background Sync não é confiável em todos os navegadores. | Não dependemos dele. A sincronização dispara ao abrir o app, ao recuperar a conexão (`online`), ao voltar para o primeiro plano (`visibilitychange`), quando há itens pendentes (debounce) e por um temporizador enquanto a página está visível. |

## 2. Estruturas de dados (Dexie / IndexedDB)

```ts
type SyncStatus = 'pending' | 'syncing' | 'synced' | 'error' | 'conflict'

interface Note {
  id: string              // UUID v4 (crypto.randomUUID)
  title: string           // sem extensão; o arquivo no Drive é `${title}.txt`
  content: string
  createdAt: number       // epoch ms
  updatedAt: number
  deletedAt: number | null   // tombstone (exclusão lógica)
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
  noteId: string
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
  preferences: { wordWrap; fontSize; showStatusBar; sidebarOpen; lastOpenedNoteId }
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
textarea (input) ─► debounce 400ms ─► notesRepository.updateContent()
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

- `services/google/driveClient.ts` tem uma superfície **estreita** de propósito. Fora da pasta, a única consulta possível é a busca pela própria pasta (pelo marcador). Toda listagem de arquivos exige o ID da pasta (`'<id>' in parents`), e os IDs são validados antes de entrar na query, para impedir injeção.
- O motor de sincronização (seção 8) obtém o `folderId` por `ensure()` a cada execução e nunca consulta nada fora dele.
- Ao abrir o app, a conta lembrada volta como `needs-auth`, **sem popup e sem rede** (offline first). O usuário reautoriza com um clique quando quiser sincronizar. Essa restauração só vale se o estado ainda for `disconnected`: uma leitura lenta do IndexedDB nunca sobrescreve uma conexão feita nesse meio-tempo.

### 7.1 Ciclo de vida do token (`services/google/googleAuth.ts`)

- **Obtenção:** `initTokenClient` + `requestAccessToken`, sempre a partir de um clique. A validade vem de `expires_in` (3600 s se ausente ou inválido). O token é entregue até 60 s antes de vencer.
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

### Identificação da pasta

- **Pelo ID**, nunca pelo nome: renomear ou mover a pasta no Drive não afeta o app.
- A pasta recebe um marcador privado, `appProperties: { drivepad: 'app-folder' }`. `appProperties` só são visíveis ao projeto OAuth que as gravou, e com `drive.file` o app nem enxerga pastas criadas à mão. Assim, outra pasta chamada "DrivePad" nunca é confundida com a do app nem importada.

### Algoritmo `ensure(accountId)`

1. Se há ID salvo para a conta, o app confere com `files.get` se a pasta existe, não está na lixeira e tem o marcador.
   - Se sim e não houver duplicata mais antiga, é **reutilizada**.
   - Se ela for uma duplicata **vazia** de uma pasta mais antiga, o app troca para a canônica (não apaga nada).
2. Se o ID salvo sumiu ou está na lixeira, ele é reportado em `lostFolderId` e o app procura pastas com o marcador. Encontrando, **recupera** a canônica.
3. Se nenhuma pasta existe, ele **cria** uma e lista de novo. Se outro dispositivo criou uma ao mesmo tempo, as duas escolhem a canônica (a mais antiga; empate pelo menor ID), e quem perdeu move a *própria* pasta recém-criada para a lixeira, mas só se ela estiver vazia.

### Duplicatas: o que é garantido e o que não é

O Drive não tem nomes únicos nem criação condicional. As defesas são:

- **Mesmo dispositivo / várias abas:** lock por conta (`navigator.locks`). Duplicata impossível.
- **Dispositivos diferentes:** regra canônica determinística e limpeza da pasta vazia perdedora. Convergem.
- **Risco residual:** a busca do Drive tem consistência eventual. Se dois dispositivos criarem ao mesmo tempo e nenhum enxergar a pasta do outro na nova listagem, podem sobrar duas pastas. Na próxima conexão de cada dispositivo, a duplicata vazia é abandonada. Se as duas já tiverem arquivos, nada é apagado: os IDs extras são reportados em `duplicateFolderIds`, para o motor de sincronização unificar.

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

0. **Recuperação:** itens da fila presos em `processing` (aba fechada no meio) voltam a `pending`.
1. **Pasta:** `appFolder.ensure()`.
   - Se a pasta foi removida (`lostFolderId`), as notas da conta são **reenviadas** para a nova pasta. Não interpretamos isso como "apagar todas as notas".
   - Pastas duplicadas com arquivos têm os arquivos movidos para a canônica.
2. **Pull:** lista a pasta (inclusive a lixeira) e reconcilia cada arquivo com `appProperties.drivepadNoteId` (ver 8.5).
3. **Push:** processa a fila. Cada operação é marcada `processing` e tem a tentativa contada **antes** de executar. Ela só sai da fila depois que o Drive confirma e a nota continua na versão enviada.
4. **Erros:**
   - Rede, 5xx e 429: backoff exponencial com jitter (até 1 h), e a execução para.
   - 401: a conta vai para `needs-auth`; a fila fica intacta.
   - 404 da pasta: na próxima execução, `ensure` recria ou recupera a pasta.
   - Outros 4xx: a operação faz backoff e as demais continuam.
   - Nada é descartado depois de N tentativas.

### 8.4 Idempotência

- **Criação:** o arquivo carrega `appProperties.drivepadNoteId`. Antes de criar, o motor procura esse ID na pasta. Se uma tentativa anterior criou o arquivo e caiu antes de gravar o ID, o arquivo é **adotado** em vez de duplicado.
- **Atualização:** se o upload terminou mas a base não foi gravada, a próxima execução vê o remoto diferente da base, baixa, encontra o mesmo texto e só atualiza a base.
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
- **Edição durante a sincronização:** se uma versão nova chega (sync ou outra aba) enquanto há digitação ainda não gravada na mesma nota, o texto na tela vence. A versão que chegou é guardada em `noteRevisions` (`replaced-while-editing`) antes de ser substituída, e o usuário é avisado. Assim nada é sobrescrito em silêncio.

### 8.6.1 Quando sincronizar (`services/sync/syncScheduler.ts`)

O agendador decide *quando* rodar o motor e não depende da interface:

- **Gatilhos:** a conta passa a `connected` (conexão ou reautorização); mudança local (debounce de 2 s, detectada por itens novos ou reiniciados na fila); a rede volta (`online`); o app fica visível; a cada 60 s enquanto visível; e quando o backoff de uma operação vence (`retryAt`).
- **Sem sobreposição:** um pedido feito durante uma execução gera exatamente mais uma. Entre abas, o lock `drivepad:sync` (Web Locks) serializa as execuções.
- **Cancelamento:** `shouldContinue` confere, a cada passo, se a mesma conta continua conectada. Desconectar ou trocar de conta interrompe a execução em andamento, e o resultado dela não é mostrado para a outra conta.
- **Autorização:** um resultado `needs-auth` (só para perda de token: rede, cota e servidor nunca geram esse estado) passa a conta para `needs-auth` com o motivo (`accountService.markNeedsAuth`). Nada roda até o usuário reautorizar, e a fila continua intacta: o item interrompido volta a `pending` sem backoff e sem contar tentativa (`releaseItem(..., { undoAttempt: true })`). Ao reautorizar, a conta volta a `connected` e a sincronização retoma sozinha.

### 8.6.2 Interface

- **Indicador** (barra superior), com estados reais: Salvo localmente, Aguardando sincronização, Sincronizando, Sincronizado, Offline/Aguardando conexão, Erro de sincronização, Conexão expira em breve, Sincronização pausada, Reautorização necessária e Conflito detectado. Os estados de erro e de conflito são clicáveis; nos três de conexão, o clique já inicia a renovação.
- **Faixa no editor** para a nota em conflito, com "Resolver…". Ela não bloqueia a digitação.
- **Lista de notas:** ícones para conflito, "só neste dispositivo" e "vinculada a outra conta".
- **Arquivo → Sincronizar agora** e **Arquivo → Versões guardadas…**.

### 8.7 Tombstones

- `deletedAt` preserva `id`, `accountId` e `driveFileId`, então a exclusão chega ao Drive (lixeira) e, de lá, aos outros dispositivos.
- Um dispositivo que nunca teve a nota ignora arquivos na lixeira, e um que tem a nota a transforma em tombstone. Ela não reaparece.
- Tombstones ainda não são expurgados. A limpeza com janela de retenção fica para a Fase 4.

### 8.8 Limitações (sem compare-and-swap no Drive)

- Entre a verificação (`files.get`) e o upload, outro dispositivo pode gravar, e o último upload vence no Drive. A janela é de uma requisição. O Drive guarda revisões anteriores de arquivos binários/texto (cerca de 30 dias ou 100 revisões), por onde é possível recuperar. **Não prometemos eliminar essa corrida.**
- Editar a mesma nota em duas abas do mesmo navegador continua sendo "última gravação local vence" (R7). A versão substituída fica em Versões guardadas quando a aba que gravou tinha digitação pendente.
- O token do Google fica só em memória (sem refresh token em SPA) e não é renovado automaticamente. Depois de recarregar a página, de um descarte da aba pelo navegador ou de o sistema encerrar o PWA, e também ao fim da validade do token (cerca de 1 h), a sincronização espera um clique para renovar. A edição local não é afetada.
- Arquivos movidos para fora da pasta DrivePad são tratados como removidos (conflito se houver alteração local; caso contrário, a nota vira tombstone com cópia guardada).
- Todos os dispositivos precisam usar o mesmo Client ID: `appProperties` são visíveis só ao projeto OAuth que as gravou.
