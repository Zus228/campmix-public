# Сторонние компоненты CampMix 3.9.1

Эта копия предназначена для приватной проверки.

| Файлы | Источник | Лицензия |
|---|---|---|
| `ffmpeg` и `ffprobe` в `resources/ffmpeg` | [FFmpeg 6.1.7](https://ffmpeg.org/releases/) | LGPL 2.1 или новее. Включены параметры `--disable-gpl` и `--disable-nonfree`. |
| MP3-энкодер внутри новых `ffmpeg` | [LAME 3.100](https://sourceforge.net/projects/lame/files/lame/3.100/) | GNU Library General Public License, версия 2 или новее по заголовкам исходников. |
| `fluent-ffmpeg` 2.1.3 и `async` 0.2.10 | [fluent-ffmpeg](https://www.npmjs.com/package/fluent-ffmpeg/v/2.1.3), [async](https://www.npmjs.com/package/async/v/0.2.10) | MIT. |
| `which` 1.3.1 и `isexe` 2.0.0 | [which](https://www.npmjs.com/package/which/v/1.3.1), [isexe](https://www.npmjs.com/package/isexe/v/2.0.0) | ISC. |
| `Exo2-600-*.woff2` | [Exo 2](https://github.com/googlefonts/Exo-2.0) | SIL OFL 1.1. |
| `JetBrainsMono-600-latin.woff2` | [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) | SIL OFL 1.1. |
| `RussoOne-400-*.woff2` | [Russo One](https://github.com/google/fonts/tree/main/ofl/russoone) | SIL OFL 1.1. Название Russo зарезервировано. |
| Electron, Chromium и их зависимости | [Electron 33.4.11](https://github.com/electron/electron/releases/tag/v33.4.11) | MIT и сторонние лицензии из `LICENSES.chromium.html` или `LICENSES.chromium` в дистрибутиве Electron. |

Новые FFmpeg и FFprobe запускаются как отдельные программы. Для их сборки прилагаются точные исходные архивы FFmpeg и LAME, контрольные суммы, подпись релиза FFmpeg и сценарий сборки. Все пять WOFF2-файлов без изменений совпадают с файлами CDN Google Fonts. Точные адреса и SHA-256 перечислены в [Fonts.md](Fonts.md).

Логотип CM и оформление CampMix находятся внутри HTML и CSS приложения. Лицензии сторонних библиотек не дают права публиковать эту графику или код CampMix.
