# Дополнительные конфигурации Docker Compose

Основная установка запускается из корня репозитория через `docker compose up -d --build` и `docker-compose.yml`.

| Файл | Назначение |
| --- | --- |
| `telegram.yml` | Локальный Telegram Bot API, подключённый через `extends` в основном Compose (профиль `telegram`). |
| `connector-remote.yml` | Telegram-коннектор на другом VPS, использующий приватные адреса Core и NATS. |
| `gateway-remote.yml` | Override для привязки портов Core и NATS к приватному WireGuard IP. |

### Удалённый Gateway

Проверка из корня проекта после настройки `BOTS_GATEWAY_BIND_IP`:

```bash
docker compose -f docker-compose.yml -f deploy/compose/gateway-remote.yml config --quiet
```

Используйте оба файла и при запуске. Не публикуйте порты Core и NATS в общий интернет.

### Удалённый Telegram-коннектор

Запускайте на сервере коннектора, из корня клонированного репозитория, отдельно от основного Compose:

```bash
docker compose --project-directory . -f deploy/compose/connector-remote.yml config --quiet
```

Настройте `TELEGRAM_BOT_TOKEN`, `BOTS_NATS_URL`, `BOTS_NATS_TELEGRAM_PASSWORD`, `BOTS_MEDIA_URL`, `BOTS_MEDIA_SECRET_TELEGRAM` и параметры Telegram API. `build.context: .` относится к указанному project directory. Убедитесь, что приватные адреса доступны и второй polling-процесс с тем же токеном не работает.

Перемещение файлов не меняет Docker-тома. Пустой совместимый `compose.connectors.yml` удалён: NATS уже определён в основном файле.

[Настройка ботов](../../docs/bots-gateway.md) · [Telegram API](../../docs/telegram-service-architecture.md)
