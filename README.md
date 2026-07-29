# yt-bot

Внутренняя система контент-производства для YouTube-канала **ВСЕ НА ФУТБОЛ** (`@vnfutbol`).

Собирает новости → дедуплицирует → оценивает потенциал → пишет сценарии и SEO-пакеты → тянет метрики → предлагает правки channel-bible.  
Монтаж и публикация — вручную (CapCut + подтверждение в Telegram). Автопубликации нет.

## Стек

- Node.js **24** LTS, TypeScript
- SQLite (`better-sqlite3`)
- **OpenClaw Gateway** (loopback `:18789`) + Telegram (UI / approvals, этап 3)
- **LLM: ChatGPT** через OpenClaw OAuth (не Claude) + egress-прокси xray `:10809`
- systemd / cron

## Быстрый старт

```bash
cd /var/yt-bot
nvm use          # читает .nvmrc → Node 24
npm install
cp .env.example .env && chmod 600 .env
# OPENCLAW_API_KEY = содержимое /root/.openclaw/gateway.token

npx tsx src/cli.ts init
npx tsx src/cli.ts status
npx tsx src/cli.ts llm-ping   # OpenClaw → ChatGPT
npm test
```

## OpenClaw + ChatGPT

На этом VPS Gateway **уже установлен** (общий с max-repost). Второй инстанс не поднимаем.

| Компонент | Адрес |
|-----------|--------|
| Gateway | `http://127.0.0.1:18789/v1` |
| Прокси egress | `http://127.0.0.1:10809` (xray) |
| Auth | ChatGPT OAuth (`openclaw models auth`) |
| API model | только `openclaw` / `openclaw/default` (бэкенд GPT — в `~/.openclaw`) |

### Статус и логин

```bash
bash /var/yt-bot/deploy/openclaw-status.sh

# Re-login (нужен SSH с TTY — device code в браузере):
ssh -t root@HOST 'bash /var/yt-bot/deploy/openclaw-login-chatgpt.sh'
```

### Проверка из yt-bot

```bash
npx tsx src/cli.ts llm-ping
npx tsx src/cli.ts status   # has_openclaw: true, llm_usage > 0
```

## CLI

| Команда | Назначение |
|---------|------------|
| `init` | каталоги + `.env` + миграции |
| `migrate` | применить миграции |
| `status` | БД, счётчики, последние job_runs |
| `llm-ping` | smoke OpenClaw → ChatGPT |
| `news` | football-news (этап 2) |
| `score` | topic-scoring (этап 3) |
| `script -t <id>` | script-writer + seo-pack (этап 4) |
| `analytics` | сбор метрик (этап 5) |
| `insights` | еженедельные выводы (этап 6, ≥30 роликов) |

## Структура

```
config/default.yaml     # источники, веса, cron, LLM
channel-bible/          # тон канала (в git)
migrations/             # SQL-схема
src/cli.ts              # точка входа
src/llm/                # клиент OpenClaw chat completions
src/db/                 # SQLite + миграции
src/modules/            # модули (по этапам ТЗ)
deploy/                 # crontab, openclaw login/status
secrets/                # OAuth и пр. (не в git, chmod 600)
data/                   # yt-bot.db
logs/                   # pino
```

## Порядок работ (ТЗ)

1. ✅ Каркас: TS, конфиг, SQLite, логи, CLI  
2. ✅ football-news: RSS MVP + дедуп  
2b. ✅ OpenClaw + ChatGPT LLM-клиент (`llm-ping`)  
2c. ✅ Telegram bot + `tg-listen` (кнопки)  
3. ✅ topic-scoring: фильтр → оценка → карточки TG  
4. ✅ script-writer + seo-pack (по «Взять» / `script -t`)  
5. ✅ yt-analytics: OAuth + снимки метрик (нужны GOOGLE_CLIENT_*)  
6. Еженедельные insights + diff channel-bible (≥30 роликов)  
7. (опц.) веб-дашборд  

### yt-analytics (этап 5)

1. Google Cloud: включи **YouTube Analytics API** + **YouTube Data API v3**, создай OAuth Client (Desktop или Web, redirect `http://127.0.0.1:8765/oauth2callback`).
2. В `.env`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (`chmod 600`).
3. Авторизация (один раз, с машины где откроешь браузер):

```bash
npx tsx src/cli.ts youtube-auth-url
# открой URL → разреши → скопируй ?code=... из адресной строки
npx tsx src/cli.ts youtube-auth-code 'CODE'
```

Токены → `secrets/youtube-oauth.json` (не в git).

4. После публикации Shorts:

```bash
npx tsx src/cli.ts video-add --youtube-id VIDEO_ID --title "Заголовок" --topic 18 --pack 1
npx tsx src/cli.ts analytics   # снимки 24h/48h/7d когда возраст позволит
```

Ключевая метрика: **удержание на ~3 сек** (`retention_3s`).

### topic-scoring (этап 3)

```bash
npx tsx src/cli.ts score --limit 20
systemctl --user status yt-bot-tg-listen   # кнопки взять/отклонить
```

- Ступень 1: LLM-фильтр (не футбол / реклама / >48ч / не по bible)  
- Ступень 2: баллы hook/freshness/reach/controversy/footage/saturation  
- Топ-N карточек в Telegram с кнопками  
- OpenClaw TG polling **выключен** (бот принадлежит yt-bot)

### football-news (этап 2)

```bash
npx tsx src/cli.ts news --dry-run
npx tsx src/cli.ts news
npx tsx src/cli.ts status
```

Cron: см. `deploy/crontab.example` (Node 24 в PATH обязателен).

## Безопасность

- Секреты только в `.env` / `secrets/` (права 600), не в git и не в логах  
- Текст из фидов санитизируется и оборачивается в `EXTERNAL_DATA` перед LLM  
- Gateway только loopback; наружу — через OpenClaw approvals / подтверждение человека  

## Отклонения от стека ТЗ

| ТЗ | Факт | Почему |
|----|------|--------|
| Claude Haiku/Sonnet | **ChatGPT** via OpenClaw OAuth | решение владельца; российский VPS + xray |
| Telethon (Python) | планируется **gramjs** | единый Node-рантайм |
| sqlite-vec | cosine + BLOB | проще старт |
| X/Twitter | выключен | платный API |
| Эмбеддинги | локальный hashing 256-d | этап 2 без ключей |
| RSS URL | Sports.ru `rubric.xml?s=208`, Матч ТВ `news/rss` | старые URL → 404 |
| Отдельный OpenClaw | общий Gateway на VPS | уже был для max-repost |
