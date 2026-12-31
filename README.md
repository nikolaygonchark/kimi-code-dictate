# Kimi Dictate

[![License: GPL v3 or later](https://img.shields.io/badge/License-GPLv3%2B-blue.svg)](LICENSE)

**Неофициальный плагин локальной диктовки (75+ языков) для Kimi Code Desktop.**
Кнопка микрофона, выбор языка с поиском и живой эквалайзер — **прямо внутри стандартного композера** Kimi Code. Текст появляется в композере потоком, а отправляешь его ты сам обычной кнопкой Send / `Enter`, когда захочешь.

Движок распознавания — [**tinyasr**](https://github.com/dkaraush/tinyasr). Русско-английская модель `en-ru-uk` (режим `Авто RU+EN`) **вшита прямо в плагин** и работает сразу без сети и скачиваний; остальные языки из официального TinyASR докачиваются одним кликом по мере надобности. Распознавание всегда идёт на ПК — аудио никуда в облако не уходит.

---

## Что внутри и как устроено

- **Распознавание полностью на ПК**: базовый пакет `en-ru-uk` вшит в `bin/tinyasr-dictate-engine.exe` (`include_bytes!`) вместе с LID и Silero VAD — режим `Авто RU+EN` работает офлайн с первой секунды. Другие пакеты загружаются с диска (`GzDecoder` → `Models::load`) и подгружаются в тот же процесс движка без перезапуска Kimi.
- **Живой эквалайзер**: 12 полос от реального спектра микрофона (Goertzel по 20 полосам в Rust + сглаживание на `requestAnimationFrame` в UI).
- **Дроп-даун языков в стиле Kimi**: чип с шевроном в композере открывает всплывающий список на родных CSS-переменных темы Kimi (поиск, «Мои языки», кнопка `+` для каталога всех языков TinyASR и автоскачивание моделей с прогрессом).
- **Потоковый ввод в композер**: диктовка пишет в активный открытый чат, не нажимает Send и не переключает тебя со страницы. Команда `/dictate` в композере тоже переключает запись.
- **Официальный жизненный цикл плагина**: пакет ставится штатным установщиком Kimi Code в `~/.kimi-code/plugins/managed/kimi-code-dictate/`, живёт как обычное расширение с `local-process` бэкендом и **переживает обновления Kimi Code**. Файлы самого Kimi (`app.asar`, `.exe`) не изменяются ни на байт.

### Архитектура и честные компромиссы

1. **Официальная часть плагина**: манифест `kimi.plugin.json` (`apiVersion: 1`), точка входа `dist/index.js` в песочнице плагина, Node.js бэкенд `backend/index.mjs` (запускается штатным раннером Kimi Code), Rust-бинарь движка в `bin/`. Бэкенд общается с движком по `stdin`/`stdout` (NDJSON). При выгрузке или перезагрузке плагина бэкенд останавливается, а движок сам завершается по закрытию `stdin` — микрофон не остаётся открытым.
2. **Почему нужен отладочный порт**: экспериментальный плагинный API Kimi (`ui_plugins`) пока не предоставляет слота для кнопки внутри тулбара композера (только `pages`, `panels`, `sessionCards` и др.). Поэтому визуальная часть кнопки/языка/эквалайзера (`backend/widget.js`) встраивается в DOM композера через **Chrome DevTools Protocol (CDP)** самого Electron-процесса Kimi на локальном порту `127.0.0.1:9333`. Плагин не поднимает никаких своих сетевых серверов — он лишь подключается к уже открытому порту Kimi.
3. **Фолбэк без CDP**: если Kimi запущен без `--remote-debugging-port`, кнопка в композере не рисуется, но **официальный плагинный путь продолжает работать**: команда `/dictate` запускает и останавливает запись, а текст вставляется в композер через штатный `ctx.session.fillDraft` плагинного SDK.

---

## Установка (готовый пакет из Releases)

Понадобится только Windows 10/11 x64 и Kimi Code Desktop (проверено на Kimi Code `1.9.0` / сервер `2.12.0` с флагом `ui_plugins`).

### 1. Установить сам плагин

В Kimi Code открой **Settings → Plugins → Install custom plugin** и вставь ссылку на релизный zip последнего релиза:

```text
https://github.com/nikolaygonchark/kimi-code-dictate/releases/latest/download/kimi-code-dictate.zip
```

Либо выполни слэш-команду в композере:

```text
/plugins install https://github.com/nikolaygonchark/kimi-code-dictate/releases/latest/download/kimi-code-dictate.zip
```

При запросе разрешений подтверди:
- доступ плагина к записи/чтению сессии и слэш-командам (`session:write`, `session:read`, `commands:register`);
- запуск локального процесса (`local-process`) — это и есть наш Rust-движок распознавания.

### 2. Один раз выполнить скрипт настройки

Скрипт включает экспериментальный флаг UI-плагинов для текущего пользователя Windows и добавляет параметр отладочного порта в ярлыки Kimi Code. Администратор не нужен (переменные пользователя `HKCU` и пользовательские ярлыки).

Скачай [`scripts/setup.ps1`](scripts/setup.ps1) из этого репозитория (кнопка Download raw file), просмотри его в блокноте и запусти в PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

Или прямо из клонированного репозитория:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
```

Опционально другой порт (если `9333` чем-то занят):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -Port 9333
```

Скрипт также кладётся внутрь релизного zip (`scripts/setup.ps1`), поэтому после установки плагина лежит и в папке установленного плагина: `%USERPROFILE%\.kimi-code\plugins\managed\kimi-code-dictate\scripts\setup.ps1`.

### 3. Перезапустить Kimi Code

Полностью закрой Kimi Code и открой его снова **обычным значком с рабочего стола или из меню «Пуск»** (ярлыки уже обновлены скриптом).

После открытия слева внизу композера, сразу после кнопки `+`, появятся точки эквалайзера, чип языка и синий кружок с микрофоном. Первый запуск распознавания может занять пару секунд на загрузку моделей в память — дальше запись стартует мгновенно.

---

## Использование

| Элемент / команда | Действие |
| --- | --- |
| **Кнопка микрофона** | Начать запись. Во время записи превращается в мягкий красный кружок со стоп-квадратом — повторный клик завершает запись и дописывает финальные слова. |
| **Повторная диктовка** | Когда останавливаешь и снова включаешь запись, уже написанный в композере текст **не затирается**: новая речь дописывается в хвост после существующего текста (как ручной ввод), причём сами DOM-узлы старого текста не перезаписываются. Работает и после ручных правок текста в композере. |
| **Чип языка (например `RU+EN`, `DE`, `FR` `▾`)** | Открывает/закрывает стилизованный под Kimi дроп-даун выбора языка прямо над композером (см. раздел ниже). Повторный клик по чипу, клик вне меню или `Esc` закрывают его. |
| **Эквалайзер** | Точки показывают реальный уровень звука с микрофона — видно, слышит ли движок речь. |
| **`/dictate`** | Слэш-команда в композере: старт/стоп диктовки без мыши. |
| **Отправка сообщения** | Только ты: обычная кнопка `Send` или `Enter` в композере. Если в этот момент шла запись — она автоматически останавливается, поле остаётся пустым и надиктованный текст **не воскресает** (локальный стоп-гард в DOM + обработка события `turn.start` плагина). |

### Выбор языка и автоскачивание моделей

- **Слой меню не растягивает композер**: дроп-даун рендерится фиксированным слоем в `document.body` (`position: fixed`) над чипом, а не внутри плашки композера — высота и ширина композера не меняются на ни одного пикселя (проверяется в тестах: `cardHeightDelta: 0`).
- **Поле поиска**: фильтрует языки мгновенно — по русскому названию (`немецкий`), английскому (`German`), коду (`de`) или короткому ярлыку. Работают `↑` / `↓` и `Enter` для выбора с клавиатуры.
- **Кнопка `+` справа от поля поиска**: переключает список между **«Мои языки»** (быстрый список: `Авто: русский + английский`, `Русский`, `Английский` + все когда-либо выбранные тобой языки) и **«Каталог TinyASR»** (все ~95 языковых вариантов из 37 официальных пакетов: скрипты письменности, диалекты арабского, курдского, узбекского, варианты китайского и японского и т.д.). Повторный клик по `+` возвращает к «Моим языкам».
- **Автоскачивание с официального источника**: у ещё не скачанных языков справа виден значок скачивания и размер (~30–38 МБ). По клику бэкенд плагина скачивает соответствующий пакет `.tzf.gz` напрямую из официального репозитория моделей [**TelegramMessenger/TinyASR** на HuggingFace](https://huggingface.co/TelegramMessenger/TinyASR/tree/main/models):
  - в строке языка отображается живой прогресс в процентах и полоса загрузки;
  - скачивание идёт во временный `.part` файл, проверяется gzip-сигнатура и только потом атомарно переименовывается в папку данных плагина `~/.kimi-code/plugin-data/kimi-code-dictate/models/` (папка данных не затирается обновлениями пакета плагина);
  - после скачивания язык **сам выбирается**, модель подгружается в движок, меню закрывается, а язык запоминается в «Моих языках» (сохраняется в `lang.json` между перезапусками);
  - **один пакет обслуживает несколько языков**: скачав `fr-de` один раз, ты бесплатно получаешь сразу и французский, и немецкий — повторно скачивать его при смене между `FR` и `DE` не нужно.
- Если выбрать язык с не скачанным пакетом прямо во время записи, текущая сессия чисто завершается и движок переключает пакет (запись при смене языка не включается автоматически — просто нажми микрофон ещё раз).

Порт отладки можно поменять и позже в **Settings → Plugins → Kimi Dictate → CDP Port** (значение должно совпадать с `--remote-debugging-port` в параметрах запуска Kimi).

---

## Сборка из исходников

Требования для сборки (для обычных пользователей готовый zip из Releases, ничего собирать не надо):
- Windows 10/11 x64;
- Rust (через `rustup`, toolchain stable с MSVC);
- Visual Studio Build Tools / Community (MSVC C++ linker `link.exe`).

Исходники библиотеки `tinyasr` уже лежат в `engine/vendor/tinyasr/` (768 КБ чистого Rust), а нужные модели — в `engine/models/`. Поэтому сборка идёт **полностью офлайн** и воспроизводимо, без скачивания 2 ГБ git-истории или моделей с HuggingFace.

```powershell
# Собрать движок и упаковать готовый релизный zip в out/kimi-code-dictate.zip
powershell -ExecutionPolicy Bypass -File .\scripts\build-release.ps1
```

Скрипт:
1. вызывает `cargo build --release` в `engine/` (сам находит `link.exe` MSVC, если нужно);
2. кладёт готовый `tinyasr-dictate-engine.exe` в `bin/` репозитория (удобно для локальной установки из папки);
3. собирает плоский zip с `kimi.plugin.json` в корне: `out/kimi-code-dictate.zip`, и считает его SHA-256.

Локальная установка из своей папки без zip: собери как выше, затем **Settings → Plugins → Install custom plugin** → укажи путь к корневой папке репозитория. Подтверди разрешения и выполни `scripts\setup.ps1`.

Обновление после правок кода: пересобери и перезапиши zip с увеличенным `"version"` в `kimi.plugin.json` (при переустановке по новому файлу Kimi обновляет пакет; у локальной папки можно включить `overwrite` через установку поверх или кнопку обновления).

---

## Как убрать изменения в системе

Скрипт обратим одной командой:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -Remove
```

Он уберёт пользовательские переменные окружения `KIMI_CODE_EXPERIMENTAL_UI_PLUGINS` и `KD_CDP_PORT` и удалит `--remote-debugging-port=...` из ярлыков Kimi Code. После этого перезапусти Kimi Code. Сам плагин удаляется штатно через **Settings → Plugins → Remove**. Если плагин выгрузить, встроенная кнопка сама исчезнет из композера примерно через 12 секунд (встроенный watchdog).

---

## Приватность

- Распознавание речи идёт целиком в локальном Rust-процессе `tinyasr-dictate-engine.exe` — записанное аудио никуда не отправляется.
- Единственные скачивания по HTTPS — только когда ты сам выбираешь новый язык в каталоге: бэкенд скачивает пакет модели `.tzf.gz` с официального репозитория `huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/`. Встроенный режим `Авто RU+EN` вообще не обращается в сеть.
- Плагин не открывает никаких сетевых серверов и не делает исходящих сетевых запросов, кроме подключения к локальному отладочному порту Kimi (`127.0.0.1`). Внимание: открытый `--remote-debugging-port` позволяет процессам этого же пользователя на ПК инспектировать окно Kimi Code — это стандартное свойство отладочного порта Chromium, не выносите его на сетевой интерфейс (по умолчанию он слушает только loopback).
- В чат и на сервер модели текст попадает только в момент обычной отправки сообщения, которую нажимаешь ты сам.

---

## Лицензия и атрибуция

Проект распространяется под лицензией **[GNU GPL v3.0 or later](LICENSE)** (текст лицензии в корне репозитория).

- Библиотека **tinyasr** (Rust `src/`, вендорится в `engine/vendor/tinyasr/`) и **модели** (`models/` в её дереве → `engine/models/`) распространяются автором под **GPL-3.0-or-later**, а не Apache/MIT — см. `Cargo.toml` и `README.md` upstream: [github.com/dkaraush/tinyasr](https://github.com/dkaraush/tinyasr). Веса моделей также опубликованы на [huggingface.co/TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR).
- Согласно README upstream, модели обучались в основном на датасете [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) (**CC BY 3.0** — с указанием источника) и используют **Silero VAD** (**MIT**, [github.com/snakers4/silero-vad](https://github.com/snakers4/silero-vad)).
- Rust-зависимости: `cpal` (MIT/Apache-2.0), `flate2` (MIT/Apache-2.0), `serde_json` (MIT/Apache-2.0).
- Это **неофициальный** плагин сообщества. Не связан с Moonshot AI / Kimi и не одобрен ими. Название Kimi используется исключительно для указания совместимости.

---

## English summary

Unofficial, 100% local speech-to-text plugin (**75+ languages**) for **Kimi Code Desktop** (Windows x64). Adds a microphone toggle button, a Kimi-styled language dropdown with search and on-demand model downloads, and a live FFT equalizer **directly inside the native composer** of Kimi Code, streaming partial/final text into the composer without auto-sending. Also provides the `/dictate` slash command.

- **Recognition engine**: [tinyasr](https://github.com/dkaraush/tinyasr). The `en-ru-uk` pack (with `Auto RU+EN` language-ID mode, VAD and LID) is embedded inside the self-contained Rust binary for instant offline start; other official language packs are downloaded on demand from the official HuggingFace repo (`TelegramMessenger/TinyASR`) into Kimi's plugin data directory, cached and hot-swapped in the running engine without restarting Kimi. Audio never leaves the machine.
- **Packaging**: official Kimi Code UI plugin manifest (`apiVersion: 1`) with a local Node.js backend (`local-process` trust) spawning the bundled engine over stdio. Installed via Kimi's plugin manager into `~/.kimi-code/plugins/managed/` and survives Kimi app updates. Kimi binaries (`app.asar`, `.exe`) are never modified.
- **Composer button placement**: the current experimental plugin API exposes no toolbar slot inside the native composer, so the small widget is mounted into composer DOM over Kimi's local Chrome DevTools Protocol port (`--remote-debugging-port=9333`, loopback only). Without that flag, dictation still works via `/dictate` and official `ctx.session.fillDraft`.

**Install (prebuilt zip)**: in **Settings → Plugins → Install custom plugin**, paste
`https://github.com/nikolaygonchark/kimi-code-dictate/releases/latest/download/kimi-code-dictate.zip`,
approve plugin permissions and local process execution, then run `scripts/setup.ps1` from this repo once and restart Kimi Code from an updated shortcut.

**Build from source (offline)**: install Rust MSVC + Visual Studio C++ build tools, then run `powershell -ExecutionPolicy Bypass -File .\scripts\build-release.ps1`. Output: `out/kimi-code-dictate.zip`.

**License**: **GPL-3.0-or-later** for both code and models, inherited from [tinyasr](https://github.com/dkaraush/tinyasr). Model training corpus attribution: YODAS v3 (CC BY 3.0); Silero VAD (MIT). Not affiliated with Moonshot AI.
