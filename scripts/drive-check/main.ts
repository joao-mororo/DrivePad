import engine from '@/services/sync/syncEngine.ts?raw'
import store from '@/services/sync/syncStore.ts?raw'
import imageEngine from '@/services/assets/assetSyncEngine.ts?raw'
import imageStore from '@/services/assets/assetSyncStore.ts?raw'
import { md5 } from '@/utils/md5'
import { createDriveClient } from '@/services/google/driveClient'
import { createGoogleAuth, getGoogleClientId, type GoogleAuth } from '@/services/google/googleAuth'
import { finishClosedTab, pendingClosedTab, runChecks, startClosedTab, type Result } from './checks'
import { createLab } from './lab'
import { rehearsalFetch } from './rehearsal'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const [login, run, clean, manual, resume] = ['login', 'run', 'clean', 'manual', 'resume'].map((id) => $<HTMLButtonElement>(id))
const sure = $<HTMLInputElement>('sure')
const onlyImages = $<HTMLInputElement>('only-images')
/** Which version of the sync code was tested (notes, and images). */
const code = `${md5(engine + store).slice(0, 8)}/${md5(imageEngine + imageStore).slice(0, 8)}`
/** The manual check 5.9 was started, and the page opened again: only its second step is offered. */
const reopened = pendingClosedTab() !== null
const say = (text: string) => void ($('now').textContent = text)

// `?ensaio`: no Google account and no network, only to see the page working.
const rehearsing = new URLSearchParams(location.search).has('ensaio')
const configured = getGoogleClientId()
let auth: GoogleAuth | null = !rehearsing && configured ? createGoogleAuth(configured) : null
const getAccessToken = async () => (rehearsing ? 'ensaio' : auth!.getAccessToken())
const lab = createLab(getAccessToken, rehearsing ? rehearsalFetch() : (input, init) => fetch(input, init))

function report(result: Result) {
  const item = document.createElement('li')
  item.textContent = `${result.ok === 'inconclusive' ? 'INCONCLUSIVO' : result.ok === null ? 'MEDIÇÃO' : result.ok ? 'PASSOU' : 'FALHOU'}: ${result.name}`
  const details = document.createElement('pre')
  details.textContent = JSON.stringify(result.data)
  item.append(details)
  $('results').append(item)
  void fetch('/result', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), rehearsing, code, ua: navigator.userAgent, ...result }) })
}

if (reopened) {
  $('reopened').hidden = false
  say('O teste 5.9 está pela metade: entre com a mesma conta de teste, marque a caixa e use o botão 5.')
}
if (rehearsing) {
  login.disabled = true
  run.disabled = false
  manual.title = 'Só com o Drive real: o ensaio não sobrevive à aba fechada.'
  say('Ensaio: nada é enviado ao Google.')
} else if (!auth) {
  login.disabled = true
  $('ask').hidden = false
  const client = $<HTMLInputElement>('client')
  client.oninput = () => {
    const id = client.value.trim()
    auth = /^[\w-]+\.apps\.googleusercontent\.com$/.test(id) ? createGoogleAuth(id) : null
    login.disabled = !auth
    void auth?.preload()
  }
} else void auth.preload()

login.onclick = async () => {
  try {
    await auth!.authorize({ selectAccount: true })
    // Shown here only: the account is never sent to the results.
    $('account').textContent = (await createDriveClient({ getAccessToken }).getUser()).emailAddress
    sure.disabled = false
    sure.checked = false
    run.disabled = manual.disabled = resume.disabled = true
  } catch (error) {
    say(`Não foi possível entrar: ${error instanceof Error ? error.message : error}`)
  }
}
sure.onchange = () => {
  run.disabled = manual.disabled = !sure.checked || reopened
  resume.disabled = !sure.checked || !reopened
}
const busy = () => void (run.disabled = login.disabled = sure.disabled = manual.disabled = resume.disabled = true)
run.onclick = async () => {
  busy()
  say('Rodando… deixe a aba visível.')
  try {
    await runChecks(lab, report, onlyImages.checked ? /^5\./ : /./)
    say('Terminou. Os resultados foram gravados. Agora use o botão 3.')
  } catch (error) {
    say(`Parou: ${error instanceof Error ? error.message : error}`)
  }
  clean.disabled = false
}
manual.onclick = async () => {
  busy()
  try {
    await startClosedTab(lab, say, report)
    say('O envio terminou antes de a aba ser fechada: o 5.9 ficou INCONCLUSIVO. Use o botão 3 e, se quiser, comece de novo.')
  } catch (error) {
    say(`Parou: ${error instanceof Error ? error.message : error}`)
  }
  clean.disabled = false
}
resume.onclick = async () => {
  busy()
  say('Continuando o 5.9 com o que a aba fechada deixou…')
  await finishClosedTab(lab, report)
  say('Terminou. O resultado foi gravado. Agora use o botão 3.')
  clean.disabled = false
}
clean.onclick = async () => {
  clean.disabled = true
  const answer = await lab.cleanUp()
  say(answer?.status === 200 ? 'A pasta de teste está na lixeira do Drive. Pode fechar a página.' : `A pasta não foi para a lixeira (${answer?.status}). Faça isso pelo Drive.`)
}
