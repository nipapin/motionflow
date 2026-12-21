# Motion Flow: сборка в GitHub Actions

Push в `main` запускает **Motion Flow build and deploy**. Для ручного обновления:

```bash
gh workflow run release.yml -R nipapin/motionflow --ref main -f deploy=true
```

На компьютере с авторизованным GitHub CLI также можно выполнить `npm run deploy`.
В интерфейсе GitHub: **Actions → Motion Flow build and deploy → Run workflow**,
ветка `main`, параметр `deploy=true`.

Проверить SSH из Actions без выкладки можно командой
`gh workflow run ssh-delivery.yml -R nipapin/motionflow --ref main -f check_both=true`.
Она запускает тесты и выполняет `true` на VPS с двух отдельных раннеров.
Только `release.yml` передаёт идентификатор сборки для установки.

При доставке релиза и отправке итогового уведомления SSH пробует подключиться
дважды. Если соединение с портом 22 не установлено из-за таймаута или отсутствия
маршрута, Actions запускает ещё одну попытку на новом раннере. После подключения
команды и SCP используют одно соединение. Ошибки проверки ключей, передачи архива
и установки завершают задачу без автоматического повтора.

CI на Ubuntu x64 с Node 20.20.2 устанавливает зависимости, собирает Next,
удаляет devDependencies и упаковывает готовый runtime. Сохраняется собственный
`server.mjs` с `/api/cep/ws`; он проверяется запуском упакованного приложения
и настоящим WebSocket handshake. Next standalone не используется, поскольку
он не трассирует пользовательский сервер. Нативные зависимости собираются на Linux.

VPS получает архив с checksum, распаковывает отдельный релиз и пересоздаёт
только PM2-процесс `motionflow`. Проверка `/api/deploy-health` требует именно
новый release ID, MySQL и Redis. При ошибке запуска installer возвращает прежний
релиз, включая первоначальный запуск из старого checkout. Перезапуск в fork-режиме
занимает короткую паузу; WebSocket-клиенты переподключаются.

На VPS не выполняются `git pull`, `npm ci` и `next build`. Production `.env`
остаётся в `/var/www/motionflow_p_usr/data/www/next.motionflow.pro/.env`; каждый
релиз использует ссылку на него. Секреты не попадают в архив или CI. Публичные
`NEXT_PUBLIC_*` из старого `.env` хранятся в GitHub variable `BUILD_PUBLIC_ENV`
в формате JSON; после изменения этих значений требуется новая сборка.
Сборка использует недействующие локальные DB/Redis-настройки и не обращается
к production-сервисам. Миграции автоматически не запускаются — как и прежде.
`.cache/audio-peaks` сохраняется в `/root/motionflow-deploy/shared/cache`.

## Telegram

Существующий PM2-процесс `webhook-receiver` продолжает обслуживать Telegram,
команды `/start`/`stop` и список подписчиков. CI вызывает
`/root/motionflow-ci/notify-server.mjs` по SSH; скрипт читает конфигурацию
и подписчиков самого webhook. Токен бота остаётся на VPS.
На один запуск и попытку отправляется одно сообщение в каждый чат. При начале
выкладки и завершении оно редактируется; ID сообщений хранятся на сервере в
`/root/motionflow-ci/telegram-runs/<run>-<attempt>.json`. `flock` защищает состояние
от параллельных callbacks. Успех, ошибка, отмена и сборка без деплоя меняют то же
сообщение. Завершение сообщает отдельный workflow, поэтому отмена сборки также
обрабатывается. PR не получает SSH-ключ и не рассылает уведомлений.
Ошибки доставки видны в Actions; они не блокируют обновление приложения.

Общий обработчик также обслуживает Laravel и Odin Pro. Переданный заголовок
и описание коммита пересказываются по правилам
`deploy/commit-translator/rewrite.mjs`: до трёх основных изменений, конкретная
функция или раздел и результат для пользователя, максимум 500 символов.
Для разнообразия передаются восемь последних уникальных описаний целиком
(до 600 символов каждое), общих для всех проектов. Правило запрещает повторять
матерные основы из самого свежего описания и требует менять шутки, образы
и построение фраз; однокоренные ругательства считаются одной семьёй.
Пересказ сохраняется на одну попытку запуска и используется при смене статуса;
если обработка недоступна, показывается исходный текст. Подробности для отчёта
нужно указывать в сообщении коммита — обработчик не додумывает их по коду.
Изменение правил в репозитории требует обновления
`/root/motionflow-ci/commit-translator/rewrite.mjs` на VPS, а изменение объёма
истории — также `lib/telegram-run.mjs` и `lib/commit-translation.mjs` в
`/root/motionflow-ci/`: сборка приложения сама не устанавливает общий
обработчик уведомлений. Новый пересказ применяется к новым попыткам запуска;
ранее сохранённые описания не переписываются.

GitHub push-hook `https://webhook.motionflow.pro/webhook` для репозитория
`nipapin/motionflow` выключен через `active=false`, чтобы не запускать
параллельную сборку на VPS. Telegram webhook остаётся действующим.

## Настройки и проверка

GitHub repository secrets: `DEPLOY_HOST`, `DEPLOY_SSH_KEY`,
`DEPLOY_KNOWN_HOSTS`. Используется отдельный SSH-ключ с запретом forwarding
и PTY. GitHub variables: `BUILD_PUBLIC_ENV`, `DEPLOY_ENABLED=true`.
Environment: `production`. `DEPLOY_ENABLED=false` отключает только выкладку.
PR и ручной запуск с `deploy=false` сохраняют готовый архив в Actions.

```bash
ssh motionflow 'curl --fail http://127.0.0.1:3000/api/deploy-health'
ssh motionflow 'pm2 describe motionflow'
```

Каталоги `/root/motionflow-deploy/releases/<sha>-<run>-<attempt>` и
`incoming/<sha>-<run>-<attempt>` содержат распакованные релизы и архивы.
`current` указывает на рабочий релиз, `previous` — на предыдущий успешный.
Оставляются три свежих релиза плюс цели `current`/`previous`. Старый checkout
не удаляется. Повторный запуск выполняйте через **Re-run all jobs**, чтобы
получить новый ID попытки. `flock` предотвращает параллельную установку.

Ручной откат к предыдущему CI-релизу:

```bash
ssh motionflow 'flock -n /root/motionflow-deploy/deploy.lock bash -c '\''
set -e
root=/root/motionflow-deploy
previous=$(readlink -f "$root/previous")
test -f "$previous/ecosystem.release.config.cjs"
ln -s "$previous" "$root/.manual-rollback"
mv -Tf "$root/.manual-rollback" "$root/current"
pm2 delete motionflow
pm2 start "$previous/ecosystem.release.config.cjs" --only motionflow
pm2 save
'\'''
```

## Выход из других сеансов при смене пароля

Эта возможность требует изменений в обоих репозиториях. Сначала обновите
Laravel с `VerifyWebSessionVersion` и обработчиком события `Login`, затем Next.js
с галочкой в профиле. Обе части используют таблицу `user_web_session_versions`:
её создаёт миграция Laravel; Next.js также создаёт её при первом обращении,
если таблицы ещё нет. Изменения не затрагивают токены устройств CEP/Spunkram.

До первого отзыва старые сеансы без номера версии продолжают работать.
При включённой галочке пароль, номер версии и сброс `remember_token` меняются
одной транзакцией; текущему браузеру выдаются новые JWT и Laravel cookie.
Если новый сеанс Redis создать не удалось, пароль и отзыв откатываются.
Таблицу версий нельзя очищать при откате: это оживит старые сеансы без версии.

Проверки: `node --test scripts/test-web-sessions.mjs` в Next.js и
`php scripts/test-web-sessions.php` в Laravel. Обе команды включены в сборку.
После обновления проверьте два браузера: с галочкой второй теряет доступ
при следующем запросе; без галочки остаётся в аккаунте. Первый остаётся в
аккаунте в обоих случаях, в том числе на страницах Laravel.

Источники: [Next custom server](https://nextjs.org/docs/app/guides/custom-server),
[GitHub workflow artifacts](https://docs.github.com/en/actions/tutorials/store-and-share-data).
