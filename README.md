# DrivePad

*Your notes, everywhere.* Um bloco de notas minimalista, inspirado no Bloco de Notas do Windows 11, que funciona offline e sincroniza cada anotação como um arquivo Markdown (`.md`) numa pasta DrivePad do Google Drive. Anotações `.txt` antigas continuam como estão.

## Estado atual

| Fase | Status |
|------|--------|
| 1. Fundação e editor local | ✅ Concluída |
| 2. Google Drive (auth, pasta, sincronização bidirecional, conflitos) | ✅ Concluída |
| 3. PWA (instalação, offline, atualização segura) | ✅ Concluída |
| 4. Markdown (`.md`, edição tradicional e visual) | ✅ Concluída |
| 5. Pastas e subpastas (locais e no Drive) | ✅ Concluída |
| 6. Refinamento | ⏳ |

A arquitetura, os riscos e as decisões estão em [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Para conectar o Google Drive, veja [docs/GOOGLE_SETUP.md](docs/GOOGLE_SETUP.md). Instalação, offline e atualizações: [docs/PWA.md](docs/PWA.md).

## Comandos

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # Vitest (persistência real com fake-indexeddb)
npm run typecheck
npm run lint       # oxlint
npm run build      # inclui o service worker (PWA)
npm run preview    # http://localhost:4173: testar instalação e modo offline
```

> **Windows:** se o Vitest falhar com *"failed to find the runner"*, rode-o a partir de um caminho com a letra do drive em maiúscula (`cd C:\...`). O terminal do VS Code às vezes abre em `c:\...`, e isso faz o Vitest carregar dois módulos diferentes. É um bug conhecido do Vitest, não do projeto.

## Atalhos

| Ação | Windows / Linux | macOS |
|------|-----------------|-------|
| Nova anotação | Ctrl+N (no app instalado) · Alt+N | ⌘N · ⌥N |
| Abrir / pesquisar anotações | Ctrl+O | ⌘O |
| Voltar à anotação anterior (de novo: alterna entre as duas) | Alt+Q | ⌥Q |
| Paleta de comandos: anotações, pastas e ações | Ctrl+K | ⌘K |
| Localizar na anotação | Ctrl+F | ⌘F |
| Salvar agora (o salvamento já é automático) | Ctrl+S | ⌘S |
| Desfazer / Refazer | Ctrl+Z / Ctrl+Y | ⌘Z / ⌘⇧Z |
| Renomear | F2 | F2 |
| Inserir hora/data | F5 | F5 |
| Painel de anotações (com o cursor no modo visual, o atalho é negrito) | Ctrl+B | ⌘B |
| Zoom | Ctrl + / − / 0 | ⌘ + / − / 0 |

### Formatação visual

É o modo padrão. As ferramentas ficam ao lado do título; quando falta espaço, parte delas vai para o menu **⋯ Mais formatação**. Para ver a sintaxe, escolha **Markdown tradicional** em **Configurações → Editor → Modo de edição** ou desmarque **Exibir → Formatação visual**. Só muda a aparência: o arquivo continua em Markdown.

| Ação | Windows / Linux | macOS |
|------|-----------------|-------|
| Negrito / Itálico / Código | Ctrl+B / I / E | ⌘B / I / E |
| Tachado | Ctrl+Shift+X | ⌘⇧X |
| Link (com texto selecionado ou o cursor em um link; senão, abre a paleta) | Ctrl+K | ⌘K |
| Lista numerada / com marcadores / de tarefas | Ctrl+Shift+7 / 8 / 9 | ⌘⇧7 / 8 / 9 |
| Título 1 a 6 / texto normal | Ctrl+Alt+1…6 / 0 | ⌘⌥1…6 / 0 |
| Marcar tarefa / sair do bloco | Ctrl+Enter | ⌘Enter |
| Recuar / desfazer recuo | Tab / Shift+Tab | Tab / ⇧Tab |
| Abrir link | Ctrl+clique | ⌘+clique |

O Chrome não permite que páginas interceptem Ctrl+N em uma aba comum; por isso existe o Alt+N. Com Ctrl+Tab é igual (no Firefox também): por isso a anotação anterior é Alt+Q.

### Paleta de comandos

Sem digitar nada, mostra as anotações recentes e as ações. Para procurar só um tipo de coisa, comece com `>` (comandos), `@` (anotações) ou `#` (pastas).

Abaixo do nome de cada anotação aparece o caminho da pasta em que ela está. Enter abre a anotação escolhida. Tab, o botão **⋯** ou o botão direito mostram o que fazer com ela: abrir em nova aba, renomear, duplicar, mover ou excluir (sempre com confirmação). Digitar o nome de uma dessas ações, sem escolher uma anotação antes, vale para a que está aberta. Esc volta um passo.

## Pastas

- Clique na linha de uma pasta para abrir ou fechar.
- **Nova pasta** e **Nova anotação** (no topo da lista ou em *Arquivo*) criam na raiz. Para criar dentro de uma pasta, use **Novo arquivo** ou **Nova subpasta** no menu dela (botão direito ou `…`).
- Para tirar algo de uma pasta, arraste até uma área vazia da lista, uma anotação fora de pastas ou a faixa que aparece embaixo durante o arraste.
- Arraste anotações e pastas, ou use **Mover para…** no menu de cada uma. No celular, use o menu.
- **Exibir → Mostrar ícones** e **Mostrar setas** mudam a aparência da lista, só neste dispositivo. Pelo menos um dos dois fica sempre ativo.
- Na lista: setas do teclado para navegar, abrir e fechar pastas; F2 renomeia; Del exclui; o botão direito abre o menu.
- Excluir uma pasta não exclui anotações: elas voltam para a raiz. No Google Drive, a pasta **não** é excluída: ela fica lá, sem as anotações, e deixa de fazer parte do DrivePad. O app só enxerga os arquivos que criou e não tem como garantir que não há outros dentro dela. Para excluí-la, confira o conteúdo no site do Drive.
- **Duplicar** mantém o tipo do arquivo: `nota.md` vira `nota (cópia).md`, e `nota.txt` vira `nota (cópia).txt`. A cópia fica na mesma pasta.
- No Google Drive, são pastas de verdade dentro de **DrivePad**. Pastas criadas à mão no Drive não aparecem no app.

## Estrutura

```text
src/
├── app/            App.tsx e providers (tema, workspace)
├── components/     layout, editor, folders, notes, settings, sync, ui (shadcn customizado)
├── features/       regras de negócio puras (títulos, busca, pastas) e hooks de domínio
├── editor/         interface comum dos editores, regras de lista e editor visual (CodeMirror)
├── hooks/          sessão do editor (autosave), atalhos, media queries
├── services/       storage (repositórios Dexie), google (auth, cliente Drive, pasta), sync (motor, fila, agendador, conflitos), pwa (service worker, atualização, instalação)
├── database/       Dexie: schema versionado
├── types/ utils/ lib/ styles/
```

A interface nunca acessa o IndexedDB diretamente: ela passa pelos repositórios em `services/storage`, que gravam a nota e a intenção de sincronização na mesma transação.
