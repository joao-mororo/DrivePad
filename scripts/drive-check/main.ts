import engine from '@/services/sync/syncEngine.ts?raw'
import store from '@/services/sync/syncStore.ts?raw'
import { md5 } from '@/utils/md5'
import { createDriveClient } from '@/services/google/driveClient'
import { createGoogleAuth, getGoogleClientId, type GoogleAuth } from '@/services/google/googleAuth'
import { runChecks, type Result } from './checks'
import { createLab } from './lab'
import { rehearsalFetch } from './rehearsal'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const [login, run, clean] = ['login', 'run', 'clean'].map((id) => $<HTMLButtonElement>(id))
const sure = $<HTMLInputElement>('sure')
/** Which version of the sync code was tested. */
const code = md5(engine + store).slice(0, 8)
const say = (text: string) => void ($('now').textContent = text)

// `?ensaio`: no Google account and no network, only to see the page working.
const rehearsing = new URLSearchParams(location.search).has('ensaio')
const configured = getGoogleClientId()
let auth: GoogleAuth | null = !rehearsing && configured ? createGoogleAuth(configured) : null
const getAccessToken = async () => (rehearsing ? 'ensaio' : auth!.getAccessToken())
const lab = createLab(getAccessToken, rehearsing ? rehearsalFetch() : (input, init) => fetch(input, init))

function report(result: Result) {
  const item = document.createElement('li')
  item.textContent = `${result.ok === null ? 'MEDIÇÃO' : result.ok ? 'PASSOU' : 'FALHOU'}: ${result.name}`
  const details = document.createElement('pre')
  details.textContent = JSON.stringify(result.data)
  item.append(details)
  $('results').append(item)
  void fetch('/result', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), rehearsing, code, ua: navigator.userAgent, ...result }) })
}

if (rehearsing) {
  login.disabled = true
  run.disabled = false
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
    run.disabled = true
  } catch (error) {
    say(`Não foi possível entrar: ${error instanceof Error ? error.message : error}`)
  }
}
sure.onchange = () => void (run.disabled = !sure.checked)
run.onclick = async () => {
  run.disabled = login.disabled = sure.disabled = true
  say('Rodando… deixe a aba visível.')
  try {
    await runChecks(lab, report)
    say('Terminou. Os resultados foram gravados. Agora use o botão 3.')
  } catch (error) {
    say(`Parou: ${error instanceof Error ? error.message : error}`)
  }
  clean.disabled = false
}
clean.onclick = async () => {
  clean.disabled = true
  const answer = await lab.cleanUp()
  say(answer?.status === 200 ? 'A pasta de teste está na lixeira do Drive. Pode fechar a página.' : `A pasta não foi para a lixeira (${answer?.status}). Faça isso pelo Drive.`)
}
