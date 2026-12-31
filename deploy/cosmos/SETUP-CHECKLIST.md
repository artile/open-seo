# OpenSEO: права і деплой `seo.warmdevs.com`

Виконуй кроки по черзі. Крок 5 змінює Cloudflare: роби його лише після дозволу Tao.

Каталоги:

- `OS` = `/root/TAO/Tools/open-seo`, гілка `feat/cosmos-selfhost`
- `CM` = checkout `tao-io/cosmos`, гілка `feat/open-seo-rollout` (крок 6)

## Крок 1. Права

### 1a. Cloudflare API token

Токен `COSMOS_CLOUDFLARE_API_TOKEN`, обліковий запис `cosmos`
(`1494c6f692bcb718f1c942d6801e83fe`).

Dashboard → `cosmos` → Manage Account → Account API Tokens → токен → **Edit**.
Зміна прав не змінює значення токена.

Стан на 2026-12-31. `читання ✓` означає, що GET пройшов. Право **Edit** GET не
доводить: звір його в Dashboard.

| Область             | Дозвіл                                 | Стан               | Дія                                                                       |
| ------------------- | -------------------------------------- | ------------------ | ------------------------------------------------------------------------- |
| Account             | **D1:Edit**                            | ✗ немає (HTTP 401) | **Додай**                                                                 |
| Account             | Workers Scripts:Edit (також Workflows) | читання ✓          | Звір Edit                                                                 |
| Account             | Workers KV Storage:Edit                | читання ✓          | Звір Edit                                                                 |
| Account             | Workers R2 Storage:Edit                | читання ✓          | Звір Edit                                                                 |
| Account             | Secrets Store:Edit (стан Alchemy)      | читання ✓          | Звір Edit                                                                 |
| Account             | Access: Apps and Policies:Edit         | читання ✓          | Звір Edit                                                                 |
| Account             | Access: Service Tokens:Edit            | читання ✓          | Деплою досить Read. Edit потрібен, лише якщо токени створює цей API token |
| Zone `warmdevs.com` | Zone:Read                              | ✓                  | —                                                                         |
| Zone `warmdevs.com` | DNS:Edit                               | читання ✓          | Звір Edit                                                                 |
| Zone `warmdevs.com` | Workers Routes:Edit                    | читання ✓          | Звір Edit                                                                 |

Потрібен також план Workers Paid. Скрипт його не перевіряє.

### 1b. treg: денний ліміт витрат

Зараз ліміт `$0/day`. Баланс `$1.00`, але кожен платний виклик DataForSEO дає
`429 member_spend_cap_reached`. Працюють лише `:free`.

[treg.to](https://treg.to) → команда `myremotely` → Members →
`agent-myremotely-research@agents.treg.local` → daily spend limit →
`$2` (або `$5`). Це може зробити owner або admin команди. Auto top-up залиш
вимкненим.

**Увага.** Той самий `TREG_API_KEY` використовує Executor app `research`
(`freeSearch`). Він викликає лише `:free`, але ліміт `$0` був його другим
захистом. Після зміни кожен агент із `spark run` може витратити гроші до ліміту.
Skill `deep-research` також пише про ліміт `$0`: онови цей рядок.

Щоб залишити `research` з `$0`, потрібен окремий treg agent для OpenSEO і зміна
`deploy.sh`, щоб він читав інший секрет. Цієї зміни ще немає.

## Крок 2. Cloudflare Access Service Tokens

Wave 1 тільки для внутрішніх задач. **Не створюй токени для `VHR`, `FP`, `INT`,
`MAL`.** Кожен токен дає права `owner` на один спільний workspace.

Zero Trust → Access controls → Service credentials → Service Tokens →
**Create Service Token**. Створи чотири. Client Secret видно один раз: одразу
внеси його в Infisical (крок 3).

| Споживач     | Назва токена          | `<SLUG>` | Executor member | MCP connection       |
| ------------ | --------------------- | -------- | --------------- | -------------------- |
| `root`       | `open-seo-root`       | `ROOT`   | `tao-agents`    | `root-openseo`       |
| `coop MR`    | `open-seo-coop-mr`    | `MR`     | `coop-mr`       | `coop-mr-openseo`    |
| `coop SALES` | `open-seo-coop-sales` | `SALES`  | `coop-sales`    | `coop-sales-openseo` |
| `citata.ai`  | `open-seo-citata`     | `CITATA` | `coop-citata`   | `citata-openseo`     |

Запиши для кожного **Client ID** (`<id>.access`) і **UUID**. UUID і Client ID
(секретів тут немає):

```sh
spark run -- bash -c 'printf "header = \"Authorization: Bearer %s\"\n" "$COSMOS_CLOUDFLARE_API_TOKEN" |
  curl -q -sS -K - "https://api.cloudflare.com/client/v4/accounts/1494c6f692bcb718f1c942d6801e83fe/access/service_tokens?per_page=100"' |
  node -e 'for (const t of JSON.parse(require("fs").readFileSync(0)).result) console.log(t.name, t.id, t.client_id)'
```

## Крок 3. Секрети Infisical (`cosmos` / `prod` / `/`)

Вноси значення в Infisical Dashboard. Не вставляй їх у чат.

| Секрет                                   | Значення                                | Коли потрібен   |
| ---------------------------------------- | --------------------------------------- | --------------- |
| `OPENSEO_BUDGET_APPROVAL_SECRET`         | `openssl rand -hex 32`                  | деплой          |
| `ACCESS_SERVICE_TOKEN_IDS`               | 4 UUID (або Client ID) через кому       | деплой          |
| `ACCESS_ALLOWED_SERVICE_TOKENS`          | 4 Client ID через кому                  | деплой          |
| `OPENSEO_CF_ACCESS_CLIENT_ID_<SLUG>`     | Client ID, `ROOT` `MR` `SALES` `CITATA` | smoke, Executor |
| `OPENSEO_CF_ACCESS_CLIENT_SECRET_<SLUG>` | Client Secret, ті самі 4                | smoke, Executor |

Уже є: `COSMOS_CLOUDFLARE_ACCOUNT_ID`, `COSMOS_CLOUDFLARE_API_TOKEN`,
`TREG_API_KEY`, `OPTIMUS_DESK_OPERATOR_EMAILS`.

## Крок 4. Перевір готовність

```sh
cd /root/TAO/Tools/open-seo
spark run -- deploy/cosmos/check-permissions.sh
```

Скрипт тільки читає і не витрачає кредити. Чекай `READY` і код `0`.

## Крок 5. Деплой

```sh
corepack pnpm install --frozen-lockfile
spark run -- deploy/cosmos/deploy.sh --preflight
spark run -- deploy/cosmos/deploy.sh --deploy
```

`--deploy` створює D1, 2 KV, R2, 2 Workers і Cloudflare Access. Далі вимикає
`workers.dev` і `previews_enabled` на обох Workers, вмикає і перевіряє
`service_auth_401_redirect=true`.

Без токена чекай `401`:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' https://seo.warmdevs.com/mcp
```

З токеном чекай `200` на `tools/list`:

```sh
spark run -- bash -c 'printf "CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n" "$OPENSEO_CF_ACCESS_CLIENT_ID_ROOT" "$OPENSEO_CF_ACCESS_CLIENT_SECRET_ROOT" |
  curl -q -sS -o /dev/null -w "%{http_code}\n" -H @- \
  -H "content-type: application/json" -H "accept: application/json, text/event-stream" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{}}" \
  https://seo.warmdevs.com/mcp'
```

Підпис витрат, повтор і прострочений підпис (безкоштовно, 3 рядки `PASS`):

```sh
spark run -- node deploy/cosmos/smoke-approval.mjs
```

## Крок 6. Executor `open-seo`, режим `browser`

Усі команди з `CM`, на `cosmobox` від root. **Не чіпай наявну `model`-mode
connection `coop-sales`** і не давай ці connections клієнтським coop.

### 6a. Нові Executor users

`coop-sales` і `tao-agents` уже є.

```sh
spark run -- sh -c '. ~/.infisical/myremotely-web-app.env; for m in coop-mr coop-citata; do
  infisical run --projectId "$INFISICAL_PROJECT_ID" --env prod --path /accounts --domain "$INFISICAL_API_URL" -- \
  bun tooling/executor-apps/pwd/setup/executor-user.ts ensure "$m"; done'
```

### 6b. Деплой app

```sh
spark run -- bun tooling/executor-apps/deploy-app.ts deploy open-seo --name OpenSEO
```

### 6c. Доступ до app

У Executor Dashboard поділись app `OpenSEO` з новою групою `OpenSEO internal`:
`tao-agents`, `coop-mr`, `coop-sales`, `coop-citata` і оператор. **Не** вибирай
групу `Cooperators`: там є клієнтські coop.

### 6d. Чотири accounts

```sh
for pair in tao-agents:ROOT coop-mr:MR coop-sales:SALES coop-citata:CITATA; do
  m=${pair%:*} s=${pair#*:}
  EXECUTOR_AS=$m spark run -- bun tooling/executor-apps/deploy-app.ts connect open-seo user service serviceToken "$m" \
    "cfAccessClientId=OPENSEO_CF_ACCESS_CLIENT_ID_$s" \
    "cfAccessClientSecret=OPENSEO_CF_ACCESS_CLIENT_SECRET_$s" \
    budgetApprovalSecret=OPENSEO_BUDGET_APPROVAL_SECRET
done
```

Кожен виклик друкує `acc_…`. Запиши їх.

### 6e. Чотири MCP connections

Готової CLI для цього немає. Визнач функцію в bash:

```bash
open_seo_connection() { # <member> <connection> <acc_id>
  M="$1" C="$2" A="$3" bun -e '
    const { BASE, ORG, signInMember } = await import(`${process.cwd()}/tooling/executor-apps/pwd/setup/executor-user.ts`)
    const cookie = await signInMember(process.env.M)
    const api = async (path, body) => {
      const r = await fetch(`${BASE}/api/organizations/${ORG}${path}`, {
        method: body ? "POST" : "GET",
        headers: { cookie, origin: BASE, accept: "application/json", "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      })
      if (!r.ok) throw new Error(`${path} -> ${r.status}`)
      return r.json()
    }
    const list = await api("/apps")
    const app = (Array.isArray(list) ? list : (list.apps ?? list.items)).find((a) => a.slug === "open-seo")
    const made = await api("/mcp-connections", {
      id: process.env.C,
      name: process.env.C,
      apps: [{ app: app.id, runsAs: [{ kind: "account", id: process.env.A }], tools: { kind: "all" } }],
    })
    console.log(made.id)
  '
}
open_seo_connection tao-agents  root-openseo       acc_…
open_seo_connection coop-mr     coop-mr-openseo    acc_…
open_seo_connection coop-sales  coop-sales-openseo acc_…
open_seo_connection coop-citata citata-openseo     acc_…
```

`tools: all` безпечний лише в режимі `browser`: app зупиняє дорогі й руйнівні
виклики до відповіді оператора.

### 6f. Режим `browser`

Режим задає URL і grant, а не connection:

```
https://executor.warmdevs.com/mcp?connection=<connection>&elicitation_mode=browser
```

Grant у файл `0600`:

```sh
EXECUTOR_AS=<member> bun tooling/executor-apps/pwd/setup/executor.ts grant <connection> <out-file> --mode browser
```

Ніколи не видавай grant у режимі `model`. Потім запиши app і connections у
`org/registry/executor.toml` і catalog одним комітом:
[`tooling/executor-apps/open-seo/README.md`](https://github.com/tao-io/cosmos/blob/feat/open-seo-rollout/tooling/executor-apps/open-seo/README.md) §2–3.

### 6g. Smoke test (кожна connection)

1. `list_projects` проходить без підтвердження.
2. `run_site_audit` з `maxPages: 51` чекає на сторінці Executor. Натисни Reject:
   виклик не виконується.
3. Повтори виклик і натисни Approve: він виконується один раз. Аудит може
   витратити кредити.
4. Повтор і прострочений підпис уже перевірив `smoke-approval.mjs` (крок 5).

Переконайся, що сторінку підтвердження відкриває **оператор**, а не агент.

## Крок 7. Merge гілок

| Репозиторій            | Гілка                   | Умова                                             |
| ---------------------- | ----------------------- | ------------------------------------------------- |
| `artile/open-seo`      | `feat/cosmos-selfhost`  | PR у `artile/open-seo`, не в `every-app/open-seo` |
| `tao-io/cosmos`        | `feat/open-seo-rollout` | —                                                 |
| `tao-io/claude-skills` | `feat/open-seo-skill`   | у diff тільки `skills/open-seo/`                  |
