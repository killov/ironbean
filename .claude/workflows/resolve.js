export const meta = {
  name: 'resolve-loop',
  description: 'Engine za /resolve na ironbean monorepu: triáž (u těžkého tasku Zdena-ARCH naplánuje), pak deterministická smyčka DEV → GATE → CR → (až po APPROVE) QA v killov stylu, dokud CR: APPROVE && QA: PASS (max 20 kol)',
  phases: [
    { title: 'Plán', detail: 'deterministická triáž (lehký/těžký režim, nula tokenů) → u těžkého Zdena-ARCH přečte kód a vrátí implementační plán' },
    { title: 'Smyčka', detail: 'Zdena-DEV napíše kód → GATE (git + npm run test:ci + dotčené balíčky / docs) → Zdena-CR review → až po APPROVE Zdena-QA (scénářový spec přes veřejné API)' },
  ],
}

// --- vstup ---------------------------------------------------------------
// args: { task: string, base?: string, provider?: 'claude'|'proxy' }  nebo rovnou string se zadáním.
const TASK = (typeof args === 'string' ? args : args?.task)?.trim()
const BASE = typeof args === 'object' && args ? (args.base || '') : ''
// Patra modelů pro levné fáze. Mapa je PER PROVIDER, protože `resolve.js` jede
// na claude i na proxy session (codex/grok/openrouter) a jejich patra nejsou
// zaměnitelná — `sonnet`/`haiku` se u proxy překládají přes
// ANTHROPIC_DEFAULT_{SONNET,HAIKU}_MODEL na úplně jiné modely.
//
// Na CLAUDE session: hlavní model na DEV/CR/QA/ARCH, GATE na `haiku` — GATE jen
// pouští příkazy a čte ocas výstupu, žádný úsudek.
// Na PROXY session jede ARCH na prostředním patře — čtení repa na hlavním modelu
// tam bylo nejdražší položka běhu a plán nebyl lepší.
//
// `args.provider` dodává `/resolve` (viz .claude/skills/resolve/SKILL.md). Když
// chybí, platí claude mapa.
const PROXY_SESSION = args?.provider === 'proxy'
const MODELS = {
  // undefined = bez pinu, tzn. dědí hlavní model session.
  arch: PROXY_SESSION ? 'sonnet' : undefined,
  gate: 'haiku',
}
log(`patra modelů: ${PROXY_SESSION ? 'proxy' : 'claude'} — ARCH=${MODELS.arch ?? 'hlavní model'}, GATE=${MODELS.gate}`)

const MAX_ROUNDS = 20
// Kolikrát smí QA selhat (FAIL při schváleném CR), než task pošleme k ručnímu
// ověření — místo mlácení do 20 kol na něčem, co se automaticky neověří.
const MAX_QA_FAILS = 3
// FAIL kvůli PROSTŘEDÍ (npm install spadl, chybí Chromium pro karmu, chybí bzip2 pro
// phantomjs) není bug v kódu — točit kvůli němu celé kolo DEV → GATE → CR je plýtvání.
// Místo toho se QA zopakuje rovnou (kód se nezměnil), max tolikrát:
const MAX_QA_ENV_RETRIES = 2
// Od tohoto kola dostane CR pokyn blokovat UŽ JEN skutečné blokery (korektnost,
// zpětná kompatibilita veřejného API, chování napříč TS targety). Stylové věci od té
// chvíle patří do `followUps` — jinak se dlouhé běhy utopí v kosmetice.
const STRICT_CR_FROM_ROUND = 2
// Kolikrát po sobě smí CR ukázat na úplně jinou sadu souborů než minule, než to
// vyhodnotíme jako rozlézání scopu a smyčku zastavíme.
const MAX_CREEP_ROUNDS = 3
// Cesty bez chování, které by šlo ověřit scénářem: dokumentace balíčků (README,
// CHANGELOG), konfigurace agentů, CI workflow, IDE, příklad `examples/app` (mimo build
// i testy) a samotné testy balíčků (ty už zeleně prohnal GATE). Když se kolo dotklo JEN
// jich, QA nemá co ověřovat. Docs web (`docs/`) sem schválně NEPATŘÍ — je to UI a QA
// ho renderuje.
const NO_RUNTIME_SURFACE = [
  /^[^/]+\.md$/i,
  /^packages\/[^/]+\/[^/]+\.md$/i,
  /(^|\/)\.claude\//,
  /^\.github\//,
  /^\.idea\//,
  /^examples\//,
  /^packages\/[^/]+\/test\//,
]
const hasNoRuntimeSurface = (f) => NO_RUNTIME_SURFACE.some((re) => re.test(f))
// Kolik tokenů si necháváme na dojetí, když uživatel zadal rozpočet přes "+Nk".
const BUDGET_RESERVE = 80_000

// Chromium pro karma testy (ironbean-jasmine, ironbean-react, ironbean-react-router).
// Session běží jako root a ChromeHeadless bez --no-sandbox pod rootem nenaběhne —
// wrapper to přidá, repo konfiguraci karmy nemění.
const CHROME_ENV = 'export CHROME_BIN="${CHROME_BIN:-$(git rev-parse --show-toplevel)/.claude/scripts/chromium-no-sandbox.sh}"'

if (!TASK) {
  return { done: false, error: 'Prázdné zadání — Workflow resolve dostal `args.task` prázdné.' }
}

// --- schémata (nahrazují parsování textových markerů) --------------------
const ARCH_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    plan: { type: 'string', description: 'Implementační plán v odrážkách: co se mění, ve kterém balíčku a modulu, co znovupoužít, postup, dopad na veřejné API a verzi, co má QA ověřit, rizika, co je mimo scope.' },
    files: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Cesta k souboru (repo-relativní).' },
          why: { type: 'string', description: 'Krátce co se v něm mění a proč.' },
        },
        required: ['path'],
      },
      description: 'Soubory, kde se pravděpodobně bude měnit — DEV má odkud začít. „Začni tady", NE tvrdý whitelist.',
    },
    openQuestions: { type: 'array', items: { type: 'string' }, description: 'JEN zásadní nejasnosti v ZADÁNÍ, kde bys musel HÁDAT zamýšlené chování a špatný odhad = zahozený cyklus (ne technikálie). Když je pole neprázdné, smyčka se NEspustí a task jde k upřesnění. Jinak prázdné.' },
  },
  required: ['plan'],
}
const DEV_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    summary: { type: 'string', description: 'Krátké česky shrnutí co a proč ses změnil (2–4 věty).' },
    changedFiles: { type: 'array', items: { type: 'string' }, description: 'Cesty souborů, které ses vědomě změnil (orientační — pravdu změří GATE z gitu).' },
    dismissed: { type: 'array', items: { type: 'string' }, description: 'CR/QA body, na které ses vědomě rozhodl nereagovat, s důvodem (jinak prázdné).' },
  },
  required: ['summary', 'changedFiles'],
}
// GATE: samostatný levný agent — jediný zdroj pravdy o změněných souborech a zeleni
// buildu a testů. DEV si to nereportuje sám, tohle to změří z repa.
// `npm run test:ci` (scripts/run-ci-tests.js) je lokální kopie GA matrixu z
// .github/workflows/tests.yml: per balíček `npm install` + `npm run build` (tsc = typecheck)
// + testy (ironbean na 4 TS targetech, ironbean-jasmine, ironbean-jest).
// Balíčky mimo matrix (ironbean-react, ironbean-react-router) a docs web se pouští jen
// když se jich diff dotkl. `ironbean-ts-transformer` v bráně není: CI ho netestuje, nemá
// neinteraktivní test skript a jeho build píše do negitovaného `lib/`.
const GATE_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    changedFiles: { type: 'array', items: { type: 'string' }, description: 'Reálný seznam změněných/přidaných souborů ve working tree (z `git status --porcelain`, včetně untracked).' },
    testCiOk: { type: 'boolean', description: 'Skutečný exit `npm run test:ci` == 0.' },
    packagesOk: { type: 'boolean', description: 'Všechny podmíněné příkazy balíčků mimo matrix (ironbean-react, ironbean-react-router) skončily s exit 0. True, když se žádný nepouštěl.' },
    docsOk: { type: 'boolean', description: 'Podmíněné `npm run lint` a `npm run build` v docs/ skončily s exit 0. True, když se nepouštěly.' },
    ran: { type: 'array', items: { type: 'string' }, description: 'Které příkazy se reálně pustily (cwd + příkaz + exit).' },
    details: { type: 'string', description: 'Když je cokoli červené: výtah z výstupu (ocas s chybami, soubor:řádek). Jinak prázdné.' },
  },
  required: ['changedFiles', 'testCiOk', 'packagesOk', 'docsOk'],
}
const QA_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    failKind: { type: 'string', enum: ['bug', 'env'], description: 'Jen u FAIL: `bug` = scénář proběhl a chování neodpovídá zadání. `env` = k ověření ses nedostal — npm install / build spadl na prostředí, chybí Chromium nebo bzip2, docs build spadl na prostředí. Když scénář proběhl a padlo chování, je to `bug`.' },
    report: { type: 'string', description: 'Jaký scénář jsi reálně prohnal (přes veřejné API balíčku, na kterých TS targetech / v jakém runneru) a jak to dopadlo; u FAIL konkrétně který krok a proč (co jsi čekal vs. co přišlo).' },
    spec: { type: 'string', description: 'Jaký spec jsi přidal/rozšířil (cesta) a s jakým výsledkem (příkaz + passed/failed), nebo proč to nešlo.' },
  },
  required: ['verdict', 'report'],
}
// CR vrací DVA seznamy. `blockers` drží verdikt, `followUps` ne — nález mimo změněné
// řádky je platný, ale patří do samostatného tasku, ne do další iterace.
const CR_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES'] },
    blockers: { type: 'array', items: { type: 'string' }, description: 'JEN nálezy ve změněných řádcích diffu, formát `soubor:řádek — komentář` (killov styl, bez tečky, bez chvály). Drží REQUEST_CHANGES. U APPROVE prázdné.' },
    followUps: { type: 'array', items: { type: 'string' }, description: 'Nálezy MIMO změněné řádky (stejný hřích jinde, starší dluh). Stejný formát. NEBLOKUJÍ verdikt. Klidně vyplň i u APPROVE.' },
  },
  required: ['verdict'],
}

// --- triáž: potřebuje tenhle task vůbec architekta? ----------------------
// Deterministická, žádný agent. `light` = krátké zadání s konkrétní kotvou (1–3 soubory)
// mimo sdílené seamy. V pochybnostech `heavy` — falešné `light` stojí zahozené kolo,
// falešné `heavy` jen jeden ARCH pass.
// Seamy ironbeanu, kde „malá" změna tiše rozbije invariant: kontejner a jeho storage
// (singleton base context, child/testing kontexty), scopy, životní cyklus komponent,
// emit dekorátorů a class fields (`useDefineForClassFields`, `Object.defineProperty`
// patch, reflect-metadata), pluginy, veřejné API v `index.ts`, testing kontext a verze
// balíčků (závislé balíčky drží `ironbean` přes `~` rozsah).
const SEAM_RE = /(container\.ts|containerStorage|componentContext|componentContainer|baseTesting|internals|index\.ts|scope|provideScope|plugin|autowired|inject|decorators|lazy|dependencyStorage|dependencyToken|reflect-metadata|emitDecoratorMetadata|useDefineForClassFields|defineProperty|es2022|emitMode|TestingContext|testing kontext|createConfig|package\.json|package-lock|release|verz[ei]|semver|peer)/i
const TASK_FILE_RE = /[\w./-]+\.(?:ts|tsx|mjs|cjs|js|jsx|css|md|json|ya?ml)(?::\d+)?/g
const taskAnchorFiles = new Set((TASK.match(TASK_FILE_RE) || []).map((a) => a.split(':')[0]))
const lightMode = TASK.length < 2000 && taskAnchorFiles.size >= 1 && taskAnchorFiles.size <= 3 && !SEAM_RE.test(TASK)
log(lightMode
  ? `triáž (deterministická): lehký režim, ARCH se přeskakuje — krátké zadání s kotvou (${[...taskAnchorFiles].join(', ')}), mimo seamy`
  : `triáž (deterministická): těžký režim, jede ARCH — ${TASK.length >= 2000 ? 'dlouhé zadání' : SEAM_RE.test(TASK) ? 'sahá na sdílený seam' : taskAnchorFiles.size > 3 ? `${taskAnchorFiles.size} souborů v zadání` : 'žádná konkrétní kotva v zadání'}`)

// --- plánování (jednou) --------------------------------------------------
// Zadání často UŽ nese hotovou analýzu (root cause, `soubor:řádek` kotvy, směr fixu).
// Pak ARCH jede ověřovací režim na nízký effort.
const FILE_LINE_ANCHOR_RE = /[\w./-]+\.(?:ts|tsx|mjs|cjs|js|jsx|css|md|json|ya?ml):\d+/g
const ANALYSIS_HEADING_RE = /^#{1,4} +(příčina|proč|návrh|kde hledat|řešení|symptom|root cause|implementace|plán|postup|co udělat|jak na to|api|navazuje|už existuje|analýza|zjištění|repro)/im
const lineAnchorCount = (TASK.match(FILE_LINE_ANCHOR_RE) || []).length
const taskHasAnalysis = TASK.length > 1200 && lineAnchorCount >= 1 && (ANALYSIS_HEADING_RE.test(TASK) || lineAnchorCount >= 3)
if (taskHasAnalysis && !lightMode) log('zadání nese vlastní analýzu (kotvy soubor:řádek + rozbor) — ARCH jede ověřovací režim na low effort')

const arch = lightMode ? null : await agent(
  taskHasAnalysis
    ? [
        `Zadání:\n${TASK}`,
        `Tohle zadání UŽ obsahuje rozbor včetně konkrétních \`soubor:řádek\` kotev. NEDERIVUJ ho znovu od nuly.`,
        `Tvoje práce je OVĚŘIT a DOPLNIT: (1) zkontroluj vzorkem, že citované kotvy v kódu reálně sedí, (2) doplň, co rozbor nezmiňuje — kterým seamem to teče, co znovupoužít, dopad na veřejné API / verzi / závislé balíčky, co má QA ověřit, co je mimo scope, (3) když analýza NESEDÍ s kódem, řekni to natvrdo a naplánuj to správně.`,
        `Nekóduj.`,
      ].join('\n\n')
    : `Zadání:\n${TASK}\n\nPřečti relevantní kód repa a naplánuj, jak se to udělá (nekóduj). Aktivně hledej existující helpery/patterny/seamy k znovupoužití.`,
  {
    agentType: 'Zdena-ARCH', phase: 'Plán', schema: ARCH_SCHEMA, label: 'ARCH: plán',
    ...(MODELS.arch ? { model: MODELS.arch } : {}),
    ...(taskHasAnalysis ? { effort: 'low' } : {}),
  },
)
const plan = arch?.plan || (lightMode
  ? '(lehký režim — triáž vyhodnotila task jako ohraničený, samostatný plán se nedělal; naplánuj si to sám při psaní a drž konvence okolního kódu)'
  : '(architekt nevrátil plán — DEV se řídí přímo zadáním a konvencemi okolního kódu)')
const filesHint = arch?.files?.length
  ? arch.files.map((f) => `- ${f.path}${f.why ? ` — ${f.why}` : ''}`).join('\n')
  : (lightMode ? '(lehký režim — dotčená místa si najdi sám podle zadání)' : '(ARCH nevytipoval soubory — najdi si dotčená místa sám)')
if (arch?.files?.length) log(`ARCH vytipoval ${arch.files.length} souborů`)

// Zásadní nejasnost v zadání → nehádej, zeptej se. Smyčku VŮBEC nepouštíme.
if (arch?.openQuestions?.length) {
  log(`ARCH: blokující nejasnosti (${arch.openQuestions.length}) — smyčka se nepouští, task potřebuje upřesnění`)
  return {
    done: false,
    needsClarification: true,
    questions: arch.openQuestions,
    plan,
    rounds: 0,
  }
}

// --- smyčka (kolo = 1 .. MAX_ROUNDS) -------------------------------------
// Sekvenční z principu: kolo N závisí na feedbacku z N-1.
// Pořadí bran uvnitř kola je levné → drahé: GATE (git + build + testy) → CR (čte diff) →
// až po CR:APPROVE QA (scénář přes veřejné API). Jen jedna brána selhává najednou.
phase('Smyčka')
let feedback = ''
let dev = null, gate = null, qa = null, cr = null
let changedFiles = []
let done = false
let round = 0
let deadDevRounds = 0
let qaFails = 0
let needsManualQa = false
let qaSkipped = false
let budgetStopped = false
let scopeCreep = false
let creepRounds = 0
let prevBlockerFiles = new Set()
// Blockery z minulého CR kola — ověřovací CR kolo je dostane do promptu, aby necouralo
// celý diff od nuly. Přežívá GATE-červená kola, nuluje se na APPROVE.
let prevCrBlockers = []
const followUps = []
let qaEnvUp = false

/** Soubory, na které CR ukázal — `soubor:řádek — komentář` → `soubor`. */
const filesOf = (comments) =>
  new Set(
    (comments || [])
      .map((c) => String(c).trim().replace(/^[-*•]\s*/, '').replace(/^`/, '').split(/[:\s]/)[0])
      .filter((f) => f && /[./]/.test(f)),
  )

for (round = 1; round <= MAX_ROUNDS; round++) {
  // Rozpočtová brzda: když uživatel zadal token target, ať smyčka umře řízeně.
  if (round > 1 && budget.total && budget.remaining() < BUDGET_RESERVE) {
    log(`rozpočet došel (zbývá ~${Math.round(budget.remaining() / 1000)}k) — končím po ${round - 1} kolech`)
    budgetStopped = true
    break
  }
  dev = await agent(
    [
      `Zadání:\n${TASK}`,
      `PLÁN OD ARCH:\n${plan}`,
      `SOUBORY DLE ARCH (začni tady — NE tvrdý whitelist):\n${filesHint}`,
      `FEEDBACK Z MINULÉHO KOLA:\n${feedback || '(první kolo — žádný feedback)'}`,
      // Každé kolo je nový DEV s prázdnou hlavou — `git diff` je komprimovaná paměť té práce.
      round > 1
        ? [
            `TVOJE PRÁCE Z MINULÝCH KOL UŽ JE VE WORKING TREE — ale ty jsi nový kontext a nic si z ní nepamatuješ.`,
            `Začni \`git diff${BASE ? ` ${BASE}` : ''}\` (+ \`git status --porcelain\` na nové soubory). Dotčené soubory NEČTI celé znovu od nuly — dočítej jen to, co diff sám nevysvětlí.`,
            dev?.summary ? `Cos o minulém kole napsal(a): ${dev.summary}` : null,
          ].filter(Boolean).join(' ')
        : null,
      `Naimplementuj / oprav kód podle plánu a feedbacku. Feedback od CR a QA je závazný — projdi ho bod po bodu. Working tree je společný deliverable, needituj mimo scope.`,
      `LEVNÁ BRÁNA JDE PO TOBĚ: gate agent hned po tobě spustí \`npm run test:ci\` (install + build + celá testovací matice) a podle diffu i build/testy ostatních balíčků a docs. Celou matici NEPOUŠTĚJ. Před vrácením výsledku v DOTČENÉM balíčku spusť \`npm run build\` (tsc = typecheck) a cíleně testy, kterých ses dotkl (u \`packages/ironbean\` \`npm run test:es5 -- <vzor>\` a \`npm run test:es2022-define -- <vzor>\` — class-field emit je nejčastější past; u \`ironbean-jest\` \`npm run test:no-watch -- <vzor>\`; karma balíčky \`npm run test:no-watch\` s \`${CHROME_ENV}\`).`,
    ].filter(Boolean).join('\n\n'),
    { agentType: 'Zdena-DEV', phase: 'Smyčka', schema: DEV_SCHEMA, label: `kolo ${round}: DEV` },
  )

  if (!dev) {
    deadDevRounds++
    log(`kolo ${round}: DEV nevrátil výsledek (${deadDevRounds}×)`)
    if (deadDevRounds >= 2) { log('DEV opakovaně selhal — přerušuji smyčku.'); break }
    continue
  }
  deadDevRounds = 0
  if (dev.dismissed?.length) log(`kolo ${round}: DEV nereagoval na: ${dev.dismissed.join(' | ')}`)

  // BRÁNA 1 — GATE agent: pravda o změněných souborech + zeleni buildu a testů z repa.
  gate = await agent(
    [
      `Nejsi vývojář — kód NEEDITUJ. Jsi měřicí brána. Pracuješ z rootu repa. Spusť přesně tyhle příkazy a vrať PRAVDIVÝ výsledek:`,
      `0) \`${CHROME_ENV}\` — ve stejném Bash volání jako každý příkaz s testy (karma potřebuje Chromium).`,
      `1) \`git status --porcelain\` → do \`changedFiles\` dej všechny změněné/přidané/untracked cesty.`,
      `2) \`npm run test:ci 2>&1 | tail -60; echo "CI_EXIT=\${PIPESTATUS[0]}"\` → \`testCiOk\` = (CI_EXIT == 0). Pokrývá ironbean (build + test:es5/es6/es2022/es2022-define), ironbean-jasmine a ironbean-jest.`,
      `3) Podle \`changedFiles\` (jinak nic z tohohle bodu nepouštěj):`,
      `   - něco v \`packages/ironbean-react/\` → v tom adresáři \`npm ci\`, \`npm run build\`, \`npm run test:no-watch\`,`,
      `   - něco v \`packages/ironbean-react-router/\` → v tom adresáři \`npm ci\`, \`npm run build\`, \`npm run test:no-watch\`,`,
      `   Každý příkaz s \`2>&1 | tail -40; echo "EXIT=\${PIPESTATUS[0]}"\`. \`packagesOk\` = všechny EXIT == 0 (true, když se nic nepouštělo).`,
      `4) Něco v \`docs/\` → v \`docs/\` \`npm ci\`, \`npm run lint\`, \`npm run build\` (stejně s tail + EXIT). \`docsOk\` = všechny EXIT == 0 (true, když se nepouštělo).`,
      `Do \`ran\` zapiš, co se reálně pustilo a s jakým exitem. Když je cokoli červené, do \`details\` dej useknutý ocas s konkrétními chybami (soubor:řádek). Nic nefixuj, nic dalšího nečti, jen změř a nahlas.`,
    ].join('\n'),
    { agentType: 'general-purpose', phase: 'Smyčka', schema: GATE_SCHEMA, label: `kolo ${round}: GATE`, model: MODELS.gate, effort: 'low' },
  )
  changedFiles = gate?.changedFiles?.length ? gate.changedFiles : (dev.changedFiles ?? [])
  const changedList = changedFiles.length ? changedFiles.map((f) => `- ${f}`).join('\n') : '(GATE ani DEV neuvedl změněné soubory)'

  if (!gate || !gate.testCiOk || !gate.packagesOk || !gate.docsOk) {
    log(`kolo ${round}: GATE červená (test:ci=${gate?.testCiOk ?? 'ERR'}, balíčky=${gate?.packagesOk ?? 'ERR'}, docs=${gate?.docsOk ?? 'ERR'}) — CR/QA se nepouští`)
    feedback = `LEVNÁ BRÁNA ČERVENÁ (oprav, než půjde dál — CR ani QA se kvůli tomu nespustilo):\n${gate?.details || '(něco je červené; GATE neuvedl detail — spusť `npm run test:ci` a build/testy dotčeného balíčku a oprav)'}`
    continue
  }

  // BRÁNA 2 — CR (levnější než QA, má přednost).
  cr = await agent(
    [
      `Zadání, které diff plní (nálezy měř vůči němu — co zadání výslovně chce, není blocker):\n${TASK}`,
      `Zreviewuj JEN diff aktuálního working tree${BASE ? ` (git diff ${BASE})` : ' (git diff)'}, ne celý repo.`,
      `Změněné soubory (z gitu):\n${changedList}`,
      `BRÁNA UŽ PROBĚHLA — ${(gate.ran?.length ? gate.ran : ['npm run test:ci']).join(', ')} je ZELENÉ (změřil gate agent těsně před tebou). NESPOUŠTĚJ to znovu. Tvoje přidaná hodnota je to, co build nechytí — zpětná kompatibilita veřejného API, chování napříč TS targety a class-field emitem, životní cyklus a scopy kontejneru, izolace testing kontextu, verze a CHANGELOG, závislé balíčky, znovupoužití, dead code.`,
      `ROZSAH VERDIKTU: \`blockers\` = jen nálezy ve ZMĚNĚNÝCH řádcích diffu. Cokoli mimo diff patří do \`followUps\`. Nenuť DEVa rozšiřovat diff.`,
      prevCrBlockers.length
        ? [
            `OVĚŘOVACÍ KOLO — minulé CR kolo vrátilo tyhle blockery:\n${prevCrBlockers.map((b) => `- ${b}`).join('\n')}`,
            `DEV k opravě píše: ${dev.summary}`,
            `Primárně ověř, že KAŽDÝ z nich je vyřešený, a projdi řádky, které se od minula změnily. Neotvírej nová témata na řádcích, cos minule nechal projít; nový blocker jen za skutečný problém, který oprava zanesla.`,
          ].join('\n\n')
        : null,
      round >= STRICT_CR_FROM_ROUND
        ? `KOLO ${round} — už jen SKUTEČNÉ blokery: korektnost, rozbité veřejné API / zpětná kompatibilita, chování lišící se mezi TS targety, únik stavu mezi kontexty, chybějící test kritické logiky. Pojmenování a styl teď patří do \`followUps\`.`
        : null,
      `Když v diffu blocker není, APPROVE (i kdyby \`followUps\` bylo plné).`,
    ].filter(Boolean).join('\n\n'),
    { agentType: 'Zdena-CR', phase: 'Smyčka', schema: CR_SCHEMA, label: `kolo ${round}: CR` },
  )
  if (cr?.followUps?.length) {
    followUps.push(...cr.followUps.filter((f) => !followUps.includes(f)))
    log(`kolo ${round}: CR odložil ${cr.followUps.length} nálezů mimo diff do follow-ups`)
  }
  const crApprove = cr?.verdict === 'APPROVE'
  if (!crApprove) {
    const blockers = cr?.blockers?.length ? cr.blockers : []
    log(`kolo ${round}: CR=${cr?.verdict ?? 'ERR'} (${blockers.length} blockerů) — QA se nepouští`)

    // Whack-a-mole detektor: CR kolo co kolo ukazuje na jinou sadu souborů → rozlézání scopu.
    const nowFiles = filesOf(blockers)
    if (nowFiles.size && prevBlockerFiles.size && ![...nowFiles].some((f) => prevBlockerFiles.has(f))) {
      creepRounds++
      log(`kolo ${round}: CR míří na jinou sadu souborů než minule (${creepRounds}/${MAX_CREEP_ROUNDS})`)
    } else {
      creepRounds = 0
    }
    prevBlockerFiles = nowFiles
    if (creepRounds >= MAX_CREEP_ROUNDS) {
      log('CR se stěhuje po repu místo konvergence — zastavuji, task potřebuje uzavřenou definici hotového')
      scopeCreep = true
      break
    }

    const crBody = blockers.length ? blockers.join('\n') : (cr ? '(CR nevrátil komentáře)' : '(CR agent selhal)')
    if (blockers.length) prevCrBlockers = blockers
    feedback = `CR: REQUEST_CHANGES\n${crBody}`
    continue
  }
  prevBlockerFiles = new Set()
  prevCrBlockers = []
  creepRounds = 0

  // Kolo se dotklo JEN věcí bez chování (README/CHANGELOG, konfigurace, CI, examples,
  // testy — ty už GATE prohnal). Verdikt NEHLÁSÍME jako PASS: je to SKIPPED s důvodem.
  if (changedFiles.length && changedFiles.every(hasNoRuntimeSurface)) {
    log(`kolo ${round}: CR=APPROVE, QA se nepouští — nic ze změn nemá chování k ověření (${changedFiles.join(', ')})`)
    qa = {
      verdict: 'SKIPPED',
      report: `QA se záměrně nepouštěla: všech ${changedFiles.length} změněných souborů je mimo kód balíčků a docs web (dokumentace / konfigurace / CI / examples / testy zelené z GATE).`,
    }
    qaSkipped = true
    done = true
    break
  }

  // BRÁNA 3 — QA (nejdražší): až když CR schválil. Vnitřní retry na `failKind: 'env'`.
  for (let qaTry = 0; ; qaTry++) {
    qa = await agent(
      [
        `Zadání:\n${TASK}`,
        `V tomto kole se změnilo (z gitu):\n${changedList}`,
        `Ověř požadované chování REÁLNĚ, černou skříňkou ze zadání (ne z implementace): napiš scénářový spec přes VEŘEJNÉ API dotčeného balíčku (importy z \`../src\` stejně jako okolní testy v \`packages/<balíček>/test/\`), tak jak by ho použil konzument knihovny, a spusť ho. U \`packages/ironbean\` na VŠECH čtyřech targetech (\`npm run test:es5\`, \`test:es6\`, \`test:es2022\`, \`test:es2022-define\` v \`packages/ironbean\`, cíleně \`-- <vzor>\`). U karma balíčků \`npm run test:no-watch\` s \`${CHROME_ENV}\`. U změny \`docs/\` \`npm run build\` v \`docs/\` (statický export, \`next start\` s \`output: export\` nejde) a ověř obsah dotčené stránky ve vygenerovaném \`docs/out/packages/<balíček>.html\` (grep na nadpisy / text / ukázky kódu ze zadání). Bez reálně proběhlého scénáře je verdikt FAIL, ne "přeskočeno".`,
        `EKONOMIE (neoslabuj tím věrnost — fake PASS neexistuje): \`node_modules\` a \`dist\` z GATE už v balíčcích jsou, \`npm install\` znovu jen když chybí. Pouštěj cíleně dotčený spec, celou matici (\`npm run test:ci\`) už prohnal GATE. Testuj ÚMĚRNĚ změně.`,
        qaEnvUp && qa?.spec
          ? `TOHLE UŽ NENÍ PRVNÍ QA KOLO. Z minulého kola existuje spec: ${qa.spec}\nPOSTUP: (1) pusť ho — pokrývá přesně to, co minule padlo, (2) doplň UŽ JEN to, co nepokrývá nebo co se od minula změnilo. Zelený spec je plnohodnotné ověření.`
          : null,
        qaTry > 0
          ? `MINULÝ POKUS PADL NA PROSTŘEDÍ, ne na chování — kód se od té doby NEZMĚNIL:\n${qa?.report || '(bez reportu)'}\nTvoje práce v tomhle pokusu je prostředí dorazit a scénář reálně ověřit. Když to nejde ani teď, vrať zase FAIL s failKind=env a konkrétním důvodem.`
          : null,
      ].filter(Boolean).join('\n\n'),
      { agentType: 'Zdena-QA', phase: 'Smyčka', schema: QA_SCHEMA, label: qaTry > 0 ? `kolo ${round}: QA (env retry ${qaTry})` : `kolo ${round}: QA` },
    )
    if (qa) qaEnvUp = !(qa.verdict === 'FAIL' && qa.failKind === 'env')
    const envFail = qa?.verdict === 'FAIL' && qa?.failKind === 'env'
    if (!envFail || qaTry >= MAX_QA_ENV_RETRIES) break
    log(`kolo ${round}: QA=FAIL kvůli prostředí — opakuju jen QA, bez nového DEV kola (retry ${qaTry + 1}/${MAX_QA_ENV_RETRIES})`)
  }
  const qaPass = qa?.verdict === 'PASS'
  log(`kolo ${round}: CR=APPROVE, QA=${qa?.verdict ?? 'ERR'}${qa?.verdict === 'FAIL' && qa?.failKind ? ` (${qa.failKind})` : ''}`)

  if (qaPass) { done = true; break }
  if (qa?.failKind === 'env') {
    log(`prostředí se nepodařilo rozjet ani na ${MAX_QA_ENV_RETRIES} env retry — task jde k ručnímu ověření`)
    needsManualQa = true
    break
  }
  qaFails++
  if (qaFails >= MAX_QA_FAILS) {
    log(`QA selhala ${qaFails}× — task jde k ručnímu ověření (automaticky se dál nezkouší)`)
    needsManualQa = true
    break
  }
  feedback = `QA: FAIL (pokus ${qaFails}/${MAX_QA_FAILS})\n${qa?.report || '(QA nevrátila report — prostředí/agent selhal)'}`
}

// --- výsledek ------------------------------------------------------------
const roundsUsed = Math.min(budgetStopped ? round - 1 : round, MAX_ROUNDS)
return {
  done,
  converged: done,
  rounds: roundsUsed,
  exhausted: !done && !needsManualQa && !budgetStopped && !scopeCreep && round > MAX_ROUNDS,
  needsManualQa,
  qaSkipped,
  budgetStopped,
  scopeCreep,
  qa: qa?.verdict ?? null,
  cr: cr?.verdict ?? null,
  changedFiles,
  plan,
  lastQaReport: qa?.report ?? null,
  lastQaSpec: qa?.spec ?? null,
  lastCrComments: cr?.blockers ?? [],
  // Platné nálezy MIMO diff — orchestrátor je nabídne jako nové tasky ve WorkMuxu.
  followUps,
}
