# Configurar o Google Drive

O DrivePad funciona sem esta configuração (somente local). Para conectar contas Google:

1. **Projeto:** no [Google Cloud Console](https://console.cloud.google.com/), crie um projeto (ou use um existente).
2. **API:** em *APIs e serviços → Biblioteca*, ative a **Google Drive API**.
3. **Tela de consentimento OAuth** (*Google Auth Platform*):
   - Tipo de usuário: **Externo**.
   - Escopo: `https://www.googleapis.com/auth/drive.file`. É um escopo não sensível, então não exige verificação do Google.
   - Enquanto o app estiver em modo de teste, adicione as contas que vão usá-lo em *Usuários de teste*.
4. **Credenciais:** *Criar credenciais → ID do cliente OAuth*, tipo **Aplicativo da Web**.
   - *Origens JavaScript autorizadas*: `http://localhost:5173`, `http://localhost:4173` (build de produção com o PWA) e o domínio de produção (por exemplo, `https://drivepad.exemplo.com`).
   - *URIs de redirecionamento*: deixe vazio. O modelo de token do Google Identity Services usa popup.
   - **Não** crie nem use *client secret*: o app roda inteiro no navegador.
5. Copie `.env.example` para `.env.local` e preencha:
   ```
   VITE_GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
   ```
   O `.env.local` é ignorado pelo git. O Client ID não é segredo (ele aparece no código entregue ao navegador), mas fica fora do repositório para que cada ambiente use o seu.
6. Reinicie o `npm run dev`. Abra *Configurações → Google Drive → Conectar*.

## O que acontece ao conectar

1. O Google pede autorização somente para `drive.file`. Com esse escopo, o app enxerga apenas os arquivos que ele mesmo criou.
2. O app identifica a conta (`about.user.permissionId`) e garante a pasta **DrivePad** (ver [ARCHITECTURE.md §7](ARCHITECTURE.md#7-pasta-do-drivepad-no-google-drive)).
3. O ID da pasta é salvo localmente e associado àquela conta.

4. Se já existem anotações neste dispositivo, um diálogo pergunta quais delas devem ir para a conta. Nenhuma vem marcada. As anotações criadas depois disso, com a conta conectada, são sincronizadas com ela.

**Importante:** todos os dispositivos precisam usar o **mesmo Client ID** (mesmo projeto do Google Cloud). Com `drive.file`, uma pasta criada por um Client ID é invisível para outro, e isso geraria uma segunda pasta DrivePad.

## Roteiro de teste com contas reais

Pré-requisitos:
- o Client ID configurado acima;
- duas contas Google de teste (A e B), cadastradas em *Usuários de teste*;
- dois "dispositivos": por exemplo, dois perfis diferentes do navegador, ou uma janela normal e outra anônima. Cada perfil tem o seu IndexedDB.

Para rodar em outros aparelhos da rede, use `npm run dev -- --host` e cadastre essa origem também. Fora de `localhost`, o Google exige HTTPS.

1. **Primeira sincronização.** No perfil 1, crie duas notas sem conta. Conecte a conta A, marque só uma e confirme. No Drive de A, a pasta **DrivePad** deve ter um único `.md`. A outra nota mostra o ícone "só neste dispositivo" e pode ser vinculada depois pelo menu da nota.
2. **Dois dispositivos.** No perfil 2, conecte a conta A. A nota aparece sozinha. Edite-a no perfil 2 e, em até ~1 minuto (ou com *Arquivo → Sincronizar agora*), o perfil 1 mostra o texto novo.
3. **Conflito.** Desligue a rede do perfil 2 (DevTools → *Network → Offline*) e edite a mesma nota nos dois perfis. Religue a rede. O segundo a sincronizar mostra **Conflito detectado**. Teste "Manter as duas", "Combinar…" etc., e confira em *Arquivo → Versões guardadas…* que a versão descartada continua lá.
4. **Exclusão offline.** Com o perfil 1 offline, exclua uma nota e religue a rede. O arquivo vai para a lixeira do Drive e a nota some do perfil 2 sem voltar.
5. **Alterações feitas no Drive.** Pelo site do Drive, mande um arquivo para a lixeira ou edite-o (por exemplo, abrindo com um editor de texto). O app aplica a mudança ou, se houver edição local, abre um conflito. Teste também mover ou renomear a pasta DrivePad (nada muda) e mandá-la para a lixeira: as notas são reenviadas para uma pasta nova.
6. **Autorização.** Recarregue a página: o indicador mostra **Reautorização necessária**, sem popup. Escreva algo e só então reautorize: o envio acontece. Para simular um token revogado, remova o acesso do app em <https://myaccount.google.com/permissions> e sincronize.
7. **Troca de conta e isolamento.** No perfil 1, desconecte A e conecte B. As notas de A continuam no perfil, com o ícone "vinculada a outra conta", e **não** aparecem no Drive de B. Notas novas vão para B. Reconecte A: a mesma pasta é reutilizada e as pendências de A são enviadas.
8. **Desconexão.** Ao desconectar, nada é apagado do Drive nem do dispositivo.
9. **Pastas no Drive.** Com a conta conectada, crie "Estudos", dentro dela "Bíblia", e mova uma nota para cada uma. No site do Drive, as pastas aparecem dentro de **DrivePad** e os arquivos são os mesmos (mesmo link de antes). O perfil 2 mostra a mesma árvore.
10. **Pastas offline.** Com o perfil 1 offline, crie, renomeie e mova pastas e notas. Religue a rede e confira o Drive e o perfil 2.
11. **Exclusão de pasta.** Exclua uma pasta com notas e subpastas. No Drive, as notas passam para **DrivePad** e as pastas continuam lá, vazias de notas, sem aparecer mais no app em nenhum dispositivo. Antes de excluir, coloque nelas, pelo site, um arquivo que não seja do DrivePad: ele deve continuar intacto.
12. **Pastas mexidas no Drive.** Pelo site, mova uma nota entre pastas, renomeie uma pasta e mande outra, com notas, para a lixeira. No app, as notas dessa última vão para a raiz. A busca do Drive pode demorar alguns minutos para refletir a mudança.
13. **Mesma pasta em dois lugares.** Com os dois perfis offline, mova a mesma pasta para lugares diferentes. Religue os dois e sincronize algumas vezes: os dois devem terminar iguais.
