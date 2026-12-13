# DrivePad

*Your notes, everywhere.* Um bloco de notas minimalista, inspirado no Bloco de Notas do Windows 11, que funciona offline e sincroniza cada anotação como um arquivo `.txt` numa pasta DrivePad do Google Drive.

## Estado atual

| Fase | Status |
|------|--------|
| 1. Fundação e editor local | ✅ Concluída |
| 2. Google Drive (auth, pasta, sincronização bidirecional, conflitos) | ✅ Concluída |
| 3. PWA (instalação, offline, atualização segura) | ✅ Concluída |
| 4. Refinamento | ⏳ |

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
| Localizar na anotação | Ctrl+F | ⌘F |
| Salvar agora (o salvamento já é automático) | Ctrl+S | ⌘S |
| Desfazer / Refazer | Ctrl+Z / Ctrl+Y | ⌘Z / ⌘⇧Z |
| Renomear | F2 | F2 |
| Inserir hora/data | F5 | F5 |
| Painel de anotações | Ctrl+B | ⌘B |
| Zoom | Ctrl + / − / 0 | ⌘ + / − / 0 |

O Chrome não permite que páginas interceptem Ctrl+N em uma aba comum; por isso existe o Alt+N.

## Estrutura

```text
src/
├── app/            App.tsx e providers (tema, workspace)
├── components/     layout, editor, notes, settings, sync, ui (shadcn customizado)
├── features/       regras de negócio puras (títulos, busca) e hooks de domínio
├── hooks/          sessão do editor (autosave), atalhos, media queries
├── services/       storage (repositórios Dexie), google (auth, cliente Drive, pasta), sync (motor, fila, agendador, conflitos), pwa (service worker, atualização, instalação)
├── database/       Dexie: schema versionado
├── types/ utils/ lib/ styles/
```

A interface nunca acessa o IndexedDB diretamente: ela passa pelos repositórios em `services/storage`, que gravam a nota e a intenção de sincronização na mesma transação.
