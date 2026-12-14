# CampMix 3.9.1

Снимок исходников настольного CampMix. Для сборки используется Electron 33.4.11 и Electron Builder 25.1.8, зафиксированные в `package-lock.json`. 

1. Разверните `CampMix-FFmpeg-corresponding-source.zip` отдельно. Архив содержит исходники и сценарий для FFmpeg и FFprobe. Запустите `build-ffmpeg.sh mac-arm64` и `build-ffmpeg.sh mac-x86_64` для macOS, либо `build-ffmpeg.sh win-x64` для Windows. Для Windows укажите путь к LLVM-MinGW в `CAMPMIX_LLVM_MINGW`.
2. Соберите для macOS из обоих бинарников универсальные `ffmpeg` и `ffprobe` с помощью `lipo -create`. Поместите их в `CampMix/vendor/ffmpeg/mac/`. Для Windows скопируйте `ffmpeg.exe` и `ffprobe.exe` из каталога сборки `win-x64/ffmpeg/bin` в `CampMix/vendor/ffmpeg/win/`.
3. Выполните `npm ci` из каталога `CampMix`. Для запуска из кода используйте `npm start`. Инсталляторы собираются командами `npm run dist` и `npm run dist:win`.

Лицензии сторонних библиотек и ресурсов находятся в `CampMix/notices`. Собранные образцы использовали Electron той же версии из файлов оригинальной программы. Публичная сборка и подписание требуют отдельной верификации.
