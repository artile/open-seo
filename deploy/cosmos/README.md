# OpenSEO на seo.warmdevs.com

Використовуй обліковий запис Cloudflare `cosmos`, зону `warmdevs.com` і стек
`open-seo` на етапі `selfhost`. Увімкни R2, піддомен workers.dev і Zero Trust.
Для аудиту й перевірок видимості в ШІ потрібен Workers Paid.

**Оператор:** покрокові права, секрети й деплой —
[`SETUP-CHECKLIST.md`](./SETUP-CHECKLIST.md). Готовність перевіряє
`spark run -- deploy/cosmos/check-permissions.sh` (тільки читання).

## Межі першого етапу

**Тільки для внутрішніх задач** — `root`, `coop MR`, `coop SALES`, `citata.ai`.
У режимі `AUTH_MODE=cloudflare_access` усі користувачі й сервіси мають роль
`owner` в одному `shared-workspace`. До впровадження ізоляції за організаціями
не видавай токени клієнтським кооператорам `VHR`, `FP`, `INT`, `MAL` і не
завантажуй сюди дані клієнтів.

`TREG_API_KEY` потрапляє в Worker як `TREG_API_TOKEN` і дає доступ лише до
API DataForSEO. Пошук у вебі через Context потребує `CONTEXT_API_KEY`,
генерація запитів через OpenRouter — `OPENROUTER_API_KEY`. Скрипт не передає
ці два ключі. Обидві функції залишаються вимкненими.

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
Скрипт створює тимчасовий каталог з правами `0700` і файл з правами `0600`.
Alchemy працює в цьому каталозі, журнал `.alchemy/log/out` іде в `/dev/null`.
Скрипт видаляє каталог при виході.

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
  разі вручну захисти `seo.warmdevs.com` і задай політики для адрес і сервісів.
  Зміна способу керування чинним стеком може видалити його попередні ресурси.
- У `ACCESS_ALLOWED_SERVICE_TOKENS` укажи лише Client ID через кому.
  Порожній список забороняє вхід сервісам. Кожен дозволений сервіс має права
  власника спільного робочого простору. Клієнт передає `CF-Access-Client-Id`
  і `CF-Access-Client-Secret` до Cloudflare. Не додавай Client Secret до Worker.

## Підпис витрат MCP

У режимі Access перевірка діє типово. `OPENSEO_MCP_SOFT_BUDGET_GUARD=true`
або `1` вмикає її також в інших режимах. `off` вимикає перевірку для тестів.
Підпис потрібен для понад 25 ключових слів, 50 сторінок аудиту, 10 запитів
ШІ або ліміту понад 500 кредитів ($0.50). Дослідження без ліміту, перевірка
всього трекера, додавання ключових слів з оновленням метрик, зміни трекера
ШІ й платні розклади теж потребують підпису. Сукупні витрати на DataForSEO
обмежує передплачений баланс команди `treg`. Перевір залишок і вимкни
автоматичне поповнення перед запуском.

Задай однаковий `OPENSEO_BUDGET_APPROVAL_SECRET` у Worker застосунку та
довіреному підписувачі Executor. Не передавай секрет клієнтам MCP. Без нього
сервер відхиляє виклики, що потребують підпису.

- Заголовок `X-OpenSEO-Budget-Approval` має формат `v1.<expUnixSec>.<nonceHex>.<sigHex>`.
- Вибери новий випадковий `nonceHex` із 16–64 малих шістнадцяткових символів.
  Час у секундах Unix має відповідати `now < expUnixSec <= now + 300`.
- Підпиши HMAC-SHA256 рядок UTF-8
  `v1|userId|toolName|argsSha256Hex|expUnixSec|nonceHex`. Для сервісу
  `userId` дорівнює `cf-service-token:<Client ID>`. Записуй обидва хеші
  малими шістнадцятковими символами.
- `argsSha256Hex` — SHA-256 від UTF-8 `canonicalJson(params.arguments ?? {})`
  до обробки схемою MCP. Сортуй ключі кожного об'єкта лексикографічно,
  пропускай поля зі значенням `undefined`, зберігай порядок масивів.
- Кожен ізолят Worker зберігає до 4096 чинних nonce. Повтор в іншому
  ізоляті чи після перезапуску можливий. Для глобальної одноразовості
  потрібне спільне сховище.

## Перевірка після кожного розгортання

1. Перевір у Workers & Pages, що для `open-seo-selfhost` вимкнено
   `workers.dev` і Preview URLs. Перевір також старий URL версії.
   Єдиний публічний домен застосунку — `seo.warmdevs.com`.
2. У Zero Trust → Access → Applications відкрий застосунок для цього домену.
   В Advanced settings увімкни **401 Response for Service Auth policies** і збережи.
   Перевір через API Access, що `service_auth_401_redirect` має значення `true`.
   Distilled 0.28.2 називає поле `serviceAuth_401Redirect`. Alchemy
   2.0.0-beta.61 не передає його через `ApplicationProps`.
3. Виконай запит без токена й без переходу за перенаправленням.
   Очікуй `401`. Якщо отримав `302`, перевір Service Auth і параметр вище
   перед підключенням MCP. Запит не запускає платний інструмент.

```sh
curl -sS -o /dev/null -w '%{http_code}\n' https://seo.warmdevs.com/mcp
```
