# UknowApp

[![SolidJS release watch](https://github.com/r00t0verl0rd/UknowApp/actions/workflows/solid-release-watch.yml/badge.svg)](https://github.com/r00t0verl0rd/UknowApp/actions/workflows/solid-release-watch.yml) · [Задачи по обновлению SolidJS](https://github.com/r00t0verl0rd/UknowApp/issues?q=is%3Aissue+is%3Aopen+SolidJS)

Открытая задача SolidJS означает, что новый релиз требует анализа применимости к нашему коду. Проверка выполняется ежечасно; patch-обновления проходят тесты перед отправкой в `test`.

Приложение онлайн-школы: веб-кабинет, чаты, файлы и уведомления. Telegram и MAX подключаются отдельными контейнерами. Веб-кабинет работает и без ботов.

## Новая установка

На сервере Debian установите Docker и Git, затем выполните:

```bash
git clone --branch main https://github.com/r00t0verl0rd/UknowApp.git
cd UknowApp
cp .env.example .env
chmod 600 .env
nano .env
```

Задайте `ADMIN_PASSWORD` (не менее 16 символов) и `DOMAIN` (домен без `https://`). Для веб-кабинета без ботов оставьте настройки ботов пустыми.

Запустите веб-кабинет:

```bash
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

## Подключение ботов

Инструкции по Telegram, MAX и секретам — в [руководстве по ботам](docs/bots-gateway.md). Оба бота запускаются на том же сервере, что Core.

Для тестового VPS задайте в рабочем `.env` также `CADDY_SITE_ADDRESS=test.uknowschool.ru` и соответствующий `DOMAIN`. Не редактируйте отслеживаемый Caddyfile на сервере.

## Обновление

Из папки проекта:

```bash
git pull --ff-only origin main
docker compose up -d --build
```

Дополнительные Compose-конфигурации размещены в [`deploy/compose/`](deploy/compose/README.md). Основной `docker-compose.yml` остаётся в корне; команды стандартного запуска не меняются.

Для Telegram и MAX сохраните в рабочем `.env` `COMPOSE_PROFILES=gateway,bots,max`. После этого обновление всегда состоит из этих двух команд. `git pull` не заменяет рабочий `.env`. Не копируйте шаблон поверх настроек сервера.

## Резервная копия

В админ-панели откройте «Дополнительно» и создайте полную резервную копию. Храните `.env` отдельно и защищённо. Не удаляйте Docker-тома при обновлении.

## Документация

- [Настройки `.env`](.env.example)
- [Запуск и обслуживание ботов](docs/bots-gateway.md)
- [Режимы Telegram API](docs/telegram-service-architecture.md)
- [База данных и миграции](docs/database-migrations.md)
- [Архитектура](docs/architecture.md)
- [Тестирование](docs/ci-testing.md)
- [Дополнительные конфигурации Compose](deploy/compose/README.md)
