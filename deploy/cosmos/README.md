# OpenSEO на seo.warmdevs.com

Використовуй обліковий запис Cloudflare `cosmos`, зону `warmdevs.com` і стек
`open-seo` на етапі `selfhost`. Увімкни R2, піддомен workers.dev і Zero Trust.
Для аудиту й перевірок видимості в ШІ потрібен Workers Paid.

## Доступ

Додай **D1:Edit** до `COSMOS_CLOUDFLARE_API_TOKEN`. Для БД і міграцій
потрібен саме цей дозвіл. Перевір також такі права.

- Обліковий запис — Workers Scripts, Workers KV Storage, Workers R2 Storage,
  Workers Workflows і Access Apps and Policies з правом запису.
- Зона `warmdevs.com` — Zone Read, DNS Edit і Workers Routes Edit.
- Alchemy — читання Secrets Store для доступу до стану. Для створення або
  оновлення сховища потрібне право запису. Перевір наявний
  `alchemy-state-store` перед першим запуском.
- Access Service Tokens Read потрібне для пошуку UUID за Client ID.

## Запуск із кореня репозиторію

Потрібні Node.js 22.6+ і pnpm або Corepack. Перелік змінних для кореня
`cosmos/prod` в Infisical є у `.env.selfhost.cosmos.example`.
`CF_ACCESS_TEAM_DOMAIN` задай без `https://`. Типове значення —
`tao-zero-trust.cloudflareaccess.com`.

```sh
corepack pnpm install --frozen-lockfile
spark run -- deploy/cosmos/deploy.sh --preflight
```

Без аргументів, з `--dry-run` або `--preflight` скрипт перевіряє змінні,
збирає застосунок і перевіряє типи локально. Він не перевіряє права API.
Скрипт видаляє тимчасовий файл з правами `0600` при виході.

Лише після дозволу на зміни виконай `spark run -- deploy/cosmos/deploy.sh --deploy`.
Цей режим запускає Alchemy з `--yes`. Він може створити або оновити спільне
сховище стану, завантажує тестовий Worker для перевірки лімітів, застосовує
міграції D1 та змінює домен і Access. Скрипт ізолює профіль
`cosmos-open-seo` від локальних облікових даних.

## Сервісні токени та MCP

- Для політики Service Auth укажи в `ACCESS_SERVICE_TOKEN_IDS` UUID наявних
  токенів або їхні Client ID із суфіксом `.access` через кому. Політика для
  адрес із `OPTIMUS_DESK_OPERATOR_EMAILS` діє окремо.
- Якщо задано `POLICY_AUD`, Alchemy пропускає налаштування Access. У цьому
  разі вручну захисти обидва домени застосунку, включно з workers.dev.
  Зміна способу керування чинним стеком може видалити його попередні ресурси.
- У `ACCESS_ALLOWED_SERVICE_TOKENS` укажи лише Client ID через кому.
  Порожній список забороняє вхід сервісам. Кожен дозволений сервіс має права
  власника спільного робочого простору. Клієнт передає `CF-Access-Client-Id`
  і `CF-Access-Client-Secret` до Cloudflare. Не додавай Client Secret до Worker.
- У режимі Access MCP просить підтвердження для понад 25 ключових слів,
  50 сторінок аудиту або 10 запитів ШІ. Після схвалення повтори лише цей HTTP-запит
  із заголовком `X-OpenSEO-Confirm-Budget: true`. Обмеження діє на окремий
  виклик і не підсумовує витрати. `OPENSEO_MCP_SOFT_BUDGET_GUARD=off` вимикає
  перевірку, а `true` або `1` вмикає її також в інших режимах.
