---
name: resolve-watchdog
description: Watchdog nad orchestrací /resolve na ironbean monorepu — ze souborů zjistí, jestli běh Workflow žije, umřel bez verdiktu, nebo doběhl a jen se k tobě nedostal výsledek, a podle toho ho dojede, restartuje, nebo mlčí. Spouští ho budík (CronCreate) založený z /resolve.
---

## Tvůj úkol

Jsi **budík** nad rozdělaným během `/resolve`. **Nehádej z pocitu, jestli se běh hýbe** —
rozhodnutí přečti ze souborů, tedy nejdřív Bashem:

```bash
node .claude/scripts/resolve-watchdog.cjs
```

Skript vypíše jednu větu a JSON s verdiktem (`verdict`, `action`, `runId`, `taskId`,
`scope`, `restarts`, `result`, `lastAgent`, `limit`). **Řiď se jím**; vlastní úsudek
o tom, jestli běh žije, si nech — `wf_*.json` vzniká až v terminálním stavu a živost
se měří z mtime v `subagents/workflows/<runId>/`, což z konverzace nepoznáš.

## Co udělat podle `verdict`

- **`IDLE`** / **`FOREIGN`** / **`RUNNING`** → **NIC**. Odpověz jednou větou (`message`
  ze skriptu) a pokračuj v tom, co jsi dělal. U `RUNNING` nezakládej druhý Workflow —
  živý běh umí mlčet i 30 min (dlouhý `npm run test:ci`, dlouhý Bash tool call).
- **`LIMIT`** → řekni, že session narazila na 5h limit (i `limit.resets`), jinak jako
  `IDLE`/`RUNNING`. Další okno **nepredikuj** — příští fírnutí přijde za ~15 min samo.
- **`VERDICT_READY`** → běh doběhl, jen se ti výsledek nedostal do tahu. Vezmi `result`
  z JSONu a **dojeď ho** podle „Výstup uživateli" v `.claude/skills/resolve/SKILL.md`.
  Pak stav smaž: `rm -f .claude/state/resolve-run.json`.
- **`action: "resume"`** (`TERMINAL_NO_VERDICT` / `DEAD_RESUME`) → **dotoč běh, nezačínej
  od nuly** (dokončení agenti se berou z cache):

  ```
  Workflow({ scriptPath: ".claude/workflows/resolve.js", resumeFromRunId: "<runId z JSONu>" })
  ```

  Hned po launchi **přepiš stav** novým `runId` a zvýšeným `restarts` (viz níž).
- **`action: "cleanup"`** (restarty vyčerpané) → `rm -f .claude/state/resolve-run.json`,
  zruš budík (`CronDelete`) a nahlas uživateli, že běh `<runId>` skončil `<runStatus>`
  (`<runError>`, naposled `<lastAgent.label>`) a rozdělaná práce je ve working tree.
  Ve worker session s WorkMux taskem to zapiš i do tasku (`comment_task`).

## Stavový soubor

`.claude/state/resolve-run.json` (v `.gitignore`, jeden na repo) je jediné strojově čitelné
vlastnictví běhu. Zapisuje ho orchestrátor **hned po launchi Workflow** — `runId` je
v synchronní odpovědi toolu, čekat na výsledek netřeba:

```bash
mkdir -p .claude/state && cat > .claude/state/resolve-run.json <<EOF
{"status":"active","runId":"<runId z odpovědi Workflow>","sessionId":"$CLAUDE_CODE_SESSION_ID",
 "taskId":"<id WorkMux tasku, když běh patří tasku, jinak vynech>","scope":"<rozsah běhu doslova>",
 "startedAt":$(date +%s)000,"restarts":0}
EOF
```

- Po **každém** přechodu stavu soubor aktualizuj: resume → nové `runId` + `restarts+1`;
  hotovo/úklid → `rm -f`; uživatel řekne „zastav" → `status: "stopped"` (v tomtéž tahu,
  kterým na stop odpovídáš) **a `CronDelete`**. Zabitý běh, který zabil člověk, se
  automaticky rozjet NESMÍ.
- `restarts` má strop 2 na `runId` (`MAX_RESTARTS` ve skriptu) — pak se místo resume uklízí.
- Po restartu Claude Code budík (`CronCreate` je session-only) zmizí; nedokončený běh
  ohlásí SessionStart hook `.claude/hooks/resolve-run-resume.mjs` (registrace v
  `.claude/settings.json`).
