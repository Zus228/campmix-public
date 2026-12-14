# CampMix для macOS и Windows

Сводите треки, настраивайте эквалайзер и переходы, прослушивайте результат и сохраняйте микс в WAV, FLAC, MP3 или M4A.

## [Скачать для Mac](https://github.com/Zus228/campmix-public/releases/download/campmix-macos-3.9.1-preview.1/CampMix-macOS-3.9.1.dmg) · [Скачать для Windows](https://github.com/Zus228/campmix-public/releases/download/campmix-windows-3.9.1-preview.1/CampMix-3.9.1-Windows.zip)

**CampMix 3.9.1 · предварительный выпуск**

- **Mac · DMG, 195 МБ.** Для Apple Silicon и Intel. Откройте образ и перенесите CampMix в «Программы».
- **Windows 10 и 11 · x64 · ZIP, 86 МБ.** Распакуйте архив и запустите `CampMix-3.9.1-Windows-Setup.exe`.

При проверке Gatekeeper заблокировал сборку для Mac без подписи Developer ID и нотариального заверения Apple. Версию для Windows проверяли только в Wine. При экспорте в MP3 и M4A звук может немного отличаться от прежней сборки.

[Исходный код и сборка](desktop/) · [Выпуск для Mac](https://github.com/Zus228/campmix-public/releases/tag/campmix-macos-3.9.1-preview.1) · [Выпуск для Windows](https://github.com/Zus228/campmix-public/releases/tag/campmix-windows-3.9.1-preview.1)

На страницах выпусков есть контрольные суммы SHA‑256, исходники FFmpeg и лицензии.

## CampMix Mini для браузера

[Скачать CampMix Mini](https://github.com/Zus228/campmix-public/releases/download/campmix-mini-web-30m/CampMix-Mini-web-30m.zip) · [Исходный код](web/)

Распакуйте ZIP и откройте `index.html` в браузере. Обработка идёт на вашем устройстве. Можно обрезать две дорожки, прослушать каждую отдельно, выбрать линейный переход или переход равной мощности и сохранить готовый микс.

- До 30 минут на дорожку и на готовый микс, до 340 МиБ на входной файл.
- Экспорт в WAV PCM 16 бит, стерео, 44,1 кГц.

Для запуска через локальный HTTP-сервер выполните в корне репозитория `python3 -m http.server 8000 --directory web` и откройте `http://localhost:8000`.
