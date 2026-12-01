---
name: resolve
description: Vyřeší jedno zadání/task na ironbean monorepu (DI knihovna pro TypeScript/JavaScript + adaptéry ironbean-react, ironbean-react-router, ironbean-jasmine, ironbean-jest, docs web) deterministickou smyčkou přes Workflow engine — triáž (u těžkého tasku Zdena-ARCH naplánuje) → Zdena-DEV napíše kód → GATE (git + npm run test:ci + build/testy dotčených balíčků a docs) → Zdena-CR review → až po APPROVE Zdena-QA (scénářový spec přes veřejné API), dokud CR i QA nejsou spokojení (max 20 kol). Použij, když chceš vyřešit konkrétní úkol/bug Zdenovým stylem s nekompromisní bránou.
argument-hint: <popis úkolu / odkaz na task>
---

## Tvůj úkol

Vyřeš zadání spuštěním **Workflow** `resolve` (`.claude/workflows/resolve.js`).
Ten deterministicky odjede orchestraci: levná **triáž** (potřebuje to architekta?) →
u těžkého tasku **Zdena-ARCH** naplánuje → smyčka
**Zdena-DEV** (napíše/opraví kód) → **GATE** (git diff + `npm run test:ci` + podle diffu
build/testy `ironbean-react`, `ironbean-react-router` a `lint` + `build` v `docs/`) → **Zdena-CR** (nekompromisní review) → až po **CR: APPROVE**
se pustí **Zdena-QA** (scénář konzumenta přes veřejné API dotčeného balíčku, u jádra na
všech čtyřech TS emit variantách, u docs build a obsah vygenerované stránky), dokud není
**CR: APPROVE i QA: PASS** (max 20 kol).
Brány jedou levné → drahé sekvenčně: na červeném GATE se CR/QA nepustí, na
REQUEST_CHANGES se QA nepustí. Rozhodování o markerech, feedback loop i pořadí bran
řeší skript — ty ho jen spustíš se správným zadáním a nakonec česky shrneš výsledek.

Sám kód **needituješ, netestuješ ani nereviewuješ** — to dělají agenti uvnitř
workflow. S uživatelem mluv česky, stručně.

Zadání: $ARGUMENTS

### Setup

1. Když je `$ARGUMENTS` prázdné a z konverzace není jasné, co se má vyřešit — zeptej se.
   Když zadání odkazuje na WorkMux task, vezmi jeho popis, akceptační kritéria a komentáře
   (`get_task`, `list_task_comments`) jako kompletní zadání.
2. Zjisti výchozí stav pro pozdější diff (a jako `base` pro CR ve workflow):
   - Branch: !`git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "no-git"`
   - Stav: !`git status --short 2>/dev/null`
   - Provider: !`case "${ANTHROPIC_BASE_URL:-}" in *workmux-*-proxy*) echo proxy;; *) echo claude;; esac`
   - Prostředí: !`for b in node npm bzip2 chromium; do command -v $b >/dev/null 2>&1 && echo "$b ok" || echo "$b CHYBÍ"; done`
3. `/resolve` jen připraví rozpracovaný working tree — **commit necháváš na uživateli**
   (nekomituj bez dotazu), pokud zadání (např. WorkMux task s pokynem ke commitu a push
   na větev session) neříká jinak.
4. Brána potřebuje prostředí: karma testy (`ironbean-jasmine`, `ironbean-react`,
   `ironbean-react-router`) běží v ChromeHeadless a `npm install` v nich stahuje phantomjs,
   který potřebuje `bzip2`. Když řádek „Prostředí" hlásí, že `bzip2` nebo `chromium` chybí,
   doinstaluj je **před** spuštěním (`apt-get update && apt-get install -y bzip2 chromium`) —
   jinak GATE zůstane červená kvůli prostředí a smyčka zbytečně spálí tokeny. `CHROME_BIN`
   si workflow nastaví samo na `.claude/scripts/chromium-no-sandbox.sh` (session běží jako
   root, ChromeHeadless pod rootem bez `--no-sandbox` nenaběhne).

### Spuštění workflow

Zavolej **Workflow** tool:

```
Workflow({
  scriptPath: ".claude/workflows/resolve.js",
  args: { task: "<celé zadání jako text>", base: "<volitelně diff base, např. HEAD nebo origin/master>", provider: "<proxy|claude ze Setupu>" }
})
```

- `args.task` = kompletní zadání (popis + relevantní kontext z konverzace).
- `args.base` je volitelný; nech prázdné, když CR má reviewovat `git diff` proti aktuálnímu indexu.
- `args.provider` = hodnota řádku „Provider" ze Setupu. Vybírá patro modelu pro ARCH:
  `claude` = ARCH na hlavním modelu, `proxy` = ARCH na prostředním patře. GATE jede vždy
  na nejlevnějším patře (`haiku`) a triáž je deterministická (žádný agent). Když provider
  nepředáš, platí `claude`.
- Workflow běží na pozadí; až doběhne, dostaneš jeho návratový objekt jako výsledek tasku.

### Watchdog

Běh umí skončit v terminálním stavu bez verdiktu (`killed`, `result: null`) a
notifikace o dokončení se k tobě nemusí dostat — pak bys jen stál. Proto **hned po
launchi**:

1. zapiš stav do `.claude/state/resolve-run.json` (`runId` je v synchronní odpovědi
   `Workflow`; tvar má `/resolve-watchdog`, sekce „Stavový soubor"),
2. založ budík `CronCreate({ cron: "8,23,38,53 * * * *", recurring: true, prompt: "/resolve-watchdog" })`
   a ID jobu si pamatuj,
3. po výsledku (nebo na „zastav") stav smaž (`rm -f .claude/state/resolve-run.json`)
   a budík zruš (`CronDelete`).

### Návratový objekt workflow

```
{ done, converged, rounds, exhausted, needsClarification, questions, needsManualQa,
  qaSkipped, budgetStopped, scopeCreep, qa, cr, changedFiles, plan, lastQaReport,
  lastQaSpec, lastCrComments, followUps }
```

- `done: true` → smyčka zkonvergovala (`qa: "PASS"`, `cr: "APPROVE"`).
- **`qaSkipped: true`** (chodí spolu s `done: true` a `qa: "SKIPPED"`) → CR dal APPROVE
  a QA se **vědomě nepouštěla**, protože se kolo dotklo jen souborů bez chování k ověření
  (README/CHANGELOG, `.claude/`, `.github/`, `.idea/`, `examples/`, testy balíčků — ty už
  zeleně prohnal GATE). Rozhoduje o tom skript podle cest, ne úsudek agenta; `docs/` mezi
  ně **nepatří**. V shrnutí to zmiň jednou větou.
- **`needsManualQa: true`** → QA to nezvládla ověřit (kód prošel **CR: APPROVE**, jen se
  scénářem nepotvrdil — nerozjeté prostředí, změna jádra, kterou adaptér uvidí až po
  releasu). **NENÍ to fail ani úspěch** — potřebuje ruční ověření. Přilož `lastQaReport`
  a `changedFiles`.
- **`needsClarification: true`** → Zdena-ARCH narazil na zásadní nejasnost v zadání a
  smyčka se **záměrně nespustila**. Polož uživateli otázky z `questions` (přes
  **AskUserQuestion**), a jakmile odpoví, **spusť Workflow znovu** s doplněným zadáním.
  Ve worker session bez uživatele je polož přes `needs_attention`.
- `exhausted: true` → vyčerpáno 20 kol bez konvergence → vypiš zbývající blokery
  (`lastQaReport` + `lastCrComments`) k ručnímu rozhodnutí.
- **`scopeCreep: true`** → CR třikrát po sobě ukázal na úplně jinou sadu souborů. Task
  potřebuje ohraničit („hotovo = kdy?"), přilož `lastCrComments`.
- **`budgetStopped: true`** → došel token rozpočet zadaný uživatelem („+500k"),
  rozdělaná práce je ve stromu; napiš, kde to stojí (`cr` / `qa` / `lastCrComments`).
- `done: false` bez ostatních příznaků → smyčka se přerušila (DEV opakovaně selhal /
  prázdné zadání `error`) → řekni proč a co dál.
- **`followUps`** → platné nálezy CR **mimo** změněné řádky. Verdikt neblokovaly. Když je
  pole neprázdné, nabídni uživateli, že je založíš jako nové tasky ve WorkMuxu
  (`create_task`, board podle `list_task_boards`) — nezahazuj je a neřeš je v tomhle běhu.

### Pravidla (garantuje je workflow, nepřekresluj je)

- **Triáž na začátku je deterministická** (heuristika ve skriptu, žádný agent). `light` =
  krátké zadání s konkrétní kotvou (1–3 soubory) mimo sdílené seamy (kontejner a storage,
  scopy, pluginy, `inject`/`@autowired`, emit dekorátorů a class fields, reflect-metadata,
  testing kontext, veřejné API `index.ts`, verze a release) → ARCH se přeskočí. V
  pochybnostech jede `heavy`.
- **`QA: PASS` bez reálně proběhlého scénáře neexistuje.** Nerozjeté prostředí = legitimní
  `QA: FAIL`. FAIL čistě kvůli prostředí (`failKind: env`) neroztáčí nové kolo — skript
  zopakuje jen QA (max 2 env retry), pak `needsManualQa`.
- Brány jsou sekvenční: **GATE** → **CR** → **QA**. CR má přednost před QA. Konvergence =
  **CR: APPROVE i QA: PASS** ve stejném kole.
- Změněné soubory i zeleň buildu a testů měří samostatný **GATE** agent z gitu, ne DEVův
  self-report. GATE je jediný, kdo pouští celou matici (`npm run test:ci`); DEV si dá
  `npm run build` a cílené testy v dotčeném balíčku, CR dostane výsledek brány v promptu.
- **CR blokuje jen nálezy ve změněných řádcích** (`blockers`). Co najde mimo diff, jde do
  `followUps`.
- Workflow **nepouští** matici React verzí z `.github/workflows/tests-react.yml`
  (`npm i react@<verze>` by přepsal `package.json` a lock) — ta běží jen v CI. U změny
  `ironbean-react` to uživateli připomeň.

### Výstup uživateli (po skončení)

Česky, stručně: počet kol (`rounds`), finální verdikty (`qa` / `cr`), seznam změněných
souborů (`changedFiles`). Při `exhausted` přidej zbývající blokery, při neprázdných
`followUps` nabídni založení tasků. Žádné marketing fráze, žádné emoji.

## Související

- `/resolve-watchdog` — budík nad rozdělaným během (dotočí / uklidí).
