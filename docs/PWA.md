# DrivePad como aplicativo instalável (PWA)

## Visão geral

| Peça | Onde |
|------|------|
| Plugin, manifest e Workbox | `vite.config.ts` (`vite-plugin-pwa`, estratégia `generateSW`) |
| Registro do service worker e atualização | `src/services/pwa/serviceWorker.ts` |
| Proteção dos dados antes de recarregar | `src/services/pwa/updateGuard.ts` (+ testes) |
| Instalação (prompt nativo e plataforma) | `src/services/pwa/install.ts` (+ testes) |
| Aviso de atualização | `src/components/pwa/AppUpdatePrompt.tsx` |
| Instruções de instalação | `src/components/pwa/InstallDialog.tsx` (Arquivo → Instalar o DrivePad…) |
| Ícones (fonte SVG) | `assets/brand/icon.svg`, `assets/brand/icon-maskable.svg`, `public/favicon.svg` |
| Ícones gerados | `public/icons/` (192, 512, maskable 192/512, apple-touch-icon 180, favicon 32) |

O service worker só existe no build de produção (`npm run build` / `npm run preview`). Em `npm run dev` ele fica desligado, para não servir arquivos antigos durante o desenvolvimento.

## Manifest

| Campo | Valor | Motivo |
|-------|-------|--------|
| `name` / `short_name` | DrivePad | Nome na lista de aplicativos e sob o ícone |
| `description` | Minimalist notes synchronized with Google Drive. | |
| `id`, `start_url`, `scope` | `/` | Identidade estável do app instalado |
| `display` | `standalone` | Janela própria, sem barra do navegador |
| `orientation` | `any` | Anotações são escritas em retrato e paisagem (tablets, teclado do celular): não travamos a rotação |
| `theme_color`, `background_color` | `#f3f3f3` | Cinza da barra do DrivePad (estilo Bloco de Notas). O `theme-color` da página acompanha o tema claro/escuro em tempo real |
| `icons` | 192 e 512 (`any`), 192 e 512 (`maskable`) | O maskable tem fundo cheio e o desenho dentro da área segura de 80% |
| `lang` | `pt-BR` | |

No iOS, que ignora parte do manifest, o `index.html` define `apple-touch-icon` (180 px, sem transparência), `apple-mobile-web-app-title` e `apple-mobile-web-app-capable`.

## Estratégias de cache

- **Precache** (Workbox) de todo o *app shell* gerado pelo build: `index.html`, JS, CSS, ícones, favicon e manifest (12 arquivos, cerca de 700 KB). Cada arquivo tem revisão; uma nova versão só substitui o cache quando é ativada.
- **Navegação:** qualquer URL do app sem extensão de arquivo é respondida com o `index.html` em cache (`navigateFallback`). Por isso o app abre sem internet.
  - **Exceções** (`navigateFallbackDenylist`, em `src/services/pwa/navigationDenylist.ts`): tudo sob `/api/` e URLs com extensão de arquivo. Assim, as navegações do login pelo servidor (`/api/auth/start`, `/api/auth/callback?code=…&state=…`) sempre chegam à função na Vercel e nunca recebem o `index.html` do cache. O Workbox compara o padrão com caminho + query; por isso a regra de extensão só olha o último segmento do caminho (um `state` ou `code` com ponto não a dispara). As chamadas `fetch` para `/api/auth/*` não passam por rota nenhuma do service worker (a única rota em tempo de execução é a dos diagramas, abaixo, e só atende `/assets/*.js`) e as respostas trazem `Cache-Control: no-store`.
- **Diagramas Mermaid** (`drivepad-diagrams`): ver a seção [Diagramas Mermaid offline](#diagramas-mermaid-offline).
- **Nada mais é armazenado.** O script do Google Identity Services (`accounts.google.com`), o OAuth e a Drive API (`googleapis.com`) não passam por nenhuma rota do service worker: vão direto à rede e nunca entram em cache. Tokens ficam só na memória da página, como antes.
- `cleanupOutdatedCaches`: caches de versões antigas do Workbox são removidos ao ativar a nova.
- As anotações continuam no IndexedDB (Dexie), que o service worker não toca. O esquema do banco não mudou nesta fase.

### Diagramas Mermaid offline

A biblioteca Mermaid (cerca de 3,3 MB em 72 arquivos JS, um por tipo de diagrama) só é carregada quando uma nota mostra um diagrama no modo Formatação visual. Ela **não** entra no precache, para não pesar na instalação nem em cada atualização do app:

- `vite.config.ts` (`findDiagramFiles`) separa os arquivos que só são alcançados pelo `import('mermaid')` e os tira do precache (`manifestTransforms`). A lista vai para `diagram-files.json`.
- Rota `CacheFirst` (`drivepad-diagrams`) só para arquivos `/assets/*.js` da própria origem que não estão no precache. Os nomes têm hash e nunca mudam, por isso a cópia guardada é usada para sempre (`ignoreVary`, até 200 arquivos).
- Depois do primeiro diagrama desenhado com o service worker ativo, o app busca em segundo plano, um arquivo por vez, os outros tipos de diagrama da lista. A partir daí qualquer diagrama funciona offline.

**Limitações:**

- **Primeiro uso sem internet:** se nenhum diagrama foi aberto com internet desde a instalação (ou desde a última atualização que mudou os arquivos do Mermaid), o diagrama não é desenhado. Aparece "Os diagramas ainda não estão disponíveis sem internet. Com internet, reabra o DrivePad para vê-los." O código continua visível e editável ao clicar.
- **Voltar a conexão não basta no Chromium:** o navegador guarda a falha do carregamento até a página ser recarregada. É preciso reabrir o DrivePad com internet (o app tenta de novo sozinho ao voltar a conexão, o que pode funcionar em outros navegadores).
- **Primeira visita ao site:** a página ainda não é controlada pelo service worker (`clientsClaim: false`). Diagramas abertos nessa visita só ficam guardados para offline a partir da próxima abertura.

## Comportamento do service worker e das atualizações

1. **Primeira visita com internet:** o service worker é instalado e baixa o app shell. Aparece "DrivePad pronto para uso offline".
2. **Nova versão publicada:** o navegador verifica ao abrir o app e a cada hora enquanto ele está visível. O novo service worker é instalado em segundo plano e **fica esperando** (`skipWaiting: false`, `clientsClaim: false`). Nada recarrega sozinho.
3. Aparece o aviso "Nova versão do DrivePad disponível", com **Atualizar** e **Depois**. É um toast: não tira o foco do editor.
4. **Atualizar:**
   1. grava imediatamente o que estiver pendente no editor (sem esperar o *debounce*);
   2. se o navegador recusar a gravação, **cancela** a atualização e avisa;
   3. espera até 5 s pela sincronização em andamento (a fila está no IndexedDB, e uma operação interrompida é retomada na próxima abertura);
   4. grava de novo o que tiver sido digitado nesse intervalo;
   5. só então ativa o novo service worker e recarrega.
5. **Outras janelas/abas** abertas não recarregam sozinhas: mostram "O DrivePad foi atualizado em outra janela" e só recarregam quando o usuário pede, com o mesmo cuidado de gravar antes. O código antigo continua funcionando nelas, porque já está carregado.
6. **Falhas:** se o service worker não puder ser registrado (navegador sem suporte, modo privado restrito, erro), o app funciona normalmente, só sem o cache offline. Nada no editor ou na sincronização depende dele.
7. **Depois:** o aviso some e não volta nesta sessão. A versão nova continua esperando e é ativada quando todas as janelas do DrivePad forem fechadas; a próxima abertura já usa a versão nova.
8. **Recarga recusada:** se a gravação falhar no momento da recarga, a atualização é adiada e o usuário é avisado. Nenhuma recarga é feita depois sem um novo pedido do usuário.
9. **Sincronização interrompida pela recarga:** é segura. Os itens da fila ficam no IndexedDB. Um item que estava em processamento volta para pendente na próxima execução, e o envio é idempotente: o app compara a versão e o md5 do arquivo e adota um arquivo órfão em vez de duplicá-lo.

### Requisitos de hospedagem

- HTTPS (ou `localhost`).
- `sw.js` e `index.html` devem ser servidos **sem cache HTTP** (`Cache-Control: no-cache`). Caso contrário, o navegador demora a perceber uma versão nova. Os arquivos em `assets/` têm hash no nome e podem ter cache longo.
- Rotas desconhecidas devem devolver `index.html` (SPA), como na primeira visita.

## Sincronização

O service worker **não** sincroniza nada e não usa Background Sync. O `syncScheduler.ts` continua responsável e é acionado:

- ao abrir o app e ao conectar ou reautorizar;
- quando a rede volta e quando o app volta ao primeiro plano;
- após edições;
- periodicamente;
- quando o *backoff* de uma falha vence.

Offline, as alterações ficam na fila e aguardam conexão e autorização válida.

## Ajustes de interface para o app instalado

- **Áreas seguras** (`env(safe-area-inset-*)`, com `viewport-fit=cover`):
  - a barra superior desce abaixo do entalhe;
  - o conteúdo respeita as bordas arredondadas e o indicador de início;
  - o painel lateral móvel também respeita essas áreas.
- **Instalação:** Arquivo → **Instalar o DrivePad…** aparece só quando o app não está instalado.
  - Se o navegador ofereceu o prompt nativo (Edge, Chrome, Android), ele é aberto.
  - Caso contrário, o item mostra instruções para a plataforma (iOS, Android, Edge, Chrome, Safari no Mac; o Firefox para computador não instala).
  - O mini-infobar automático do Chrome no Android é suprimido, para não cobrir o editor; o prompt fica disponível pelo menu.
- Nada foi redesenhado.

## Testes executados

**Automatizados (Vitest), na conclusão da fase PWA:** 176 testes.
- Novos:
  - `updateGuard.test.ts`: grava antes de recarregar; recusa recarregar se não conseguir gravar; espera a sincronização; não espera para sempre; grava a digitação feita durante a espera.
  - `install.test.ts`: detecção de Edge, Chrome, Firefox, Android, iPhone, iPadOS e Safari no Mac.
- Todos os testes das Fases 1 e 2 continuam passando.

**Navegador real** (Microsoft Edge e Google Chrome, sem interface; build de produção num servidor estático, com Google simulado). Todos passaram nos dois navegadores, sem erros no console:

1. Primeira abertura com internet: SW instalado, todos os arquivos do precache presentes.
2. Instalabilidade pelo DevTools Protocol: manifest sem erros e `getInstallabilityErrors` vazio. O evento `beforeinstallprompt` foi disparado nos dois navegadores, e o item de menu usa o prompt nativo.
3. As requisições ao Google chegam à rede e nada de outra origem entra no cache.
4. O navegador foi **fechado** e reaberto **sem internet**: o app abre do cache, com as anotações.
5. Offline: criar, editar, renomear e excluir. A sincronização fica pendente (fila no IndexedDB).
6. Fechar e reabrir offline de novo: tudo persiste.
7. A conexão volta e a conta é reautorizada: as pendências (inclusive a exclusão) são enviadas.
8. Uma edição offline com a conta autorizada é enviada sozinha quando a rede volta.
9. Nova versão no servidor: o aviso aparece. Durante 3 s de digitação a página **não** recarrega.
10. Atualização com texto ainda dentro do *debounce* e uma operação na fila offline: depois da recarga roda a versão nova, o texto está completo, a fila foi preservada e a outra aba não recarregou.
11. Depois da atualização, a operação da fila é enviada quando a rede volta.
12. Layout em iPhone 13 e Pixel 7 (emulação com toque): sem rolagem horizontal, painel lateral, toque e diálogos dentro da tela.

**Regressão no navegador:** Fase 1 (15/15), pasta do Drive (10/10) e sincronização (16/16).

## Limitações conhecidas

- **A instalação real** (o clique em "Instalar" no diálogo do navegador) não foi automatizada: isso criaria atalhos no sistema. Foram verificados os critérios de instalabilidade do Chromium e a presença do prompt nativo. O roteiro manual está abaixo.
- **iOS e Android não foram testados em aparelhos.** Foi usada emulação de tela no Chromium. No iOS:
  - a instalação é manual (Compartilhar → Adicionar à Tela de Início);
  - o armazenamento de sites não instalados pode ser apagado após 7 dias sem uso. Instalar o app evita isso.
- Background Sync e Periodic Background Sync não são usados de propósito, porque o suporte varia. A sincronização acontece com o app aberto.
- Após reabrir o app, a sincronização com o Google exige reautorização (o token não é persistido, por segurança). A edição local não é afetada.
- `npm audit` aponta 4 vulnerabilidades moderadas em dependências **de build** (`glob`/`minimatch`, via `workbox-build`). Nenhuma está no código entregue ao navegador (`npm audit --omit=dev`: 0).
- A proteção da atualização cobre o texto do editor e a fila. Texto digitado e não confirmado **dentro de um diálogo aberto** pode se perder se o usuário clicar em Atualizar com o diálogo aberto. Isso inclui o campo de renomear e a edição em "Combinar" no diálogo de conflito. A nota em si não é afetada.
- **Mudança no esquema do IndexedDB (versão 5, ainda não publicada):** uma aba antiga aberta solta o banco sozinha e continua gravando. Se alguma não soltar, a versão nova mostra "Feche as outras abas do DrivePad para continuar a atualização." e espera, sem forçar nada (detalhes em [ARCHITECTURE.md](ARCHITECTURE.md), seção 11.2). Testado no Chromium e no Firefox. **Falta testar no iPhone**, onde abas em segundo plano ficam suspensas: a versão 5 não deve ser publicada antes disso.
- O app é um único pacote JS de cerca de 630 KB (190 KB com gzip). Funciona offline, mas a primeira visita baixa tudo de uma vez.

## Como testar a instalação em navegadores reais

Requisito: HTTPS ou `localhost`. O service worker só existe no build de produção.

```bash
npm run build
npm run preview          # http://localhost:4173
```

Para o Google funcionar, cadastre `http://localhost:4173` (e o domínio de produção) em *Origens JavaScript autorizadas*. Veja [GOOGLE_SETUP.md](GOOGLE_SETUP.md).

**Windows: Microsoft Edge**
1. Abra `http://localhost:4173`. Clique no ícone *Aplicativo disponível* na barra de endereços, ou em Arquivo → Instalar o DrivePad….
2. Confirme. O DrivePad abre em janela própria, com o ícone do bloco azul e o nome "DrivePad" no menu Iniciar e na barra de tarefas.
3. Para desinstalar: `edge://apps`, ou Configurações do Windows → Aplicativos.

**Windows: Google Chrome**
1. Abra `http://localhost:4173`. Clique no ícone *Instalar* na barra de endereços, ou em Arquivo → Instalar o DrivePad….
2. Confira a janela própria, o ícone e o nome. Para desinstalar: `chrome://apps` → botão direito → Remover.

**Offline (em qualquer um)**
1. Abra o app instalado uma vez com internet e espere "pronto para uso offline".
2. Feche o app, desligue a rede (modo avião ou cabo) e abra pelo menu Iniciar. As anotações aparecem e é possível criar, editar, renomear e excluir.
3. Religue a rede. Se a conta Google estiver conectada, clique em "Reautorizar" e as alterações são enviadas.

**Atualização**
1. Com o app aberto, mude algo no código, rode `npm run build` e reinicie o `npm run preview`.
2. Volte ao app (ou espere a verificação). Aparece "Nova versão do DrivePad disponível".
3. Digite algo e clique em Atualizar logo em seguida. Depois da recarga o texto está completo.

**Android (Chrome)**
1. Publique o build em HTTPS (o celular não acessa o `localhost` do computador). Uma opção é o *port forwarding* do `chrome://inspect`, que expõe `localhost:4173` no aparelho.
2. Menu ⋮ → *Instalar app* (ou Arquivo → Instalar o DrivePad…). O ícone aparece na tela inicial e abre sem a barra do navegador.

**iPhone/iPad (Safari)**
1. Abra o endereço HTTPS no Safari → Compartilhar → *Adicionar à Tela de Início*.
2. Abra pelo ícone: a tela cheia respeita o entalhe e o indicador de início. Teste também com o aparelho em modo avião.
