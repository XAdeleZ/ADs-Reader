<p align="center"><img src="icons/icon-rounded.png" width="96" height="96" alt=""></p>

<h1 align="center">AD's Reader</h1>

<p align="center">A read-along e-book player for iPad, powered by your own Azure Speech key.</p>

AD's Reader reads your EPUB and TXT books aloud with Azure's neural voices and
highlights each sentence as it is spoken. It runs entirely in the browser:
no server, no account, nothing to install. Open the page, or add it to the
Home Screen to use it like an app.

<p align="center"><b><a href="https://xadelez.github.io/ADs-Reader/">Open AD's Reader →</a></b></p>

> This is my personal build, used every day and provided as is: it may change at
> any time. For a version that only changes when you want it to, host your own
> copy (see below).

## Features

**Reading**
- EPUB and TXT, in any language Azure can speak. The book's language is detected
  automatically and can be changed per book. (Right-to-left scripts such as Arabic
  and Hebrew are read aloud, but the page is still laid out left to right.)
- The sentence being read is highlighted, and the page follows it.
- Tap any sentence to start reading from there.
- Adjustable text size, light / dark / automatic theme, table of contents.
- Reading position is saved automatically for every book.

**Listening**
- All Azure neural voices, including multilingual and HD voices. List the languages
  you read and pick a voice for each; preview voices before using them, and star favorites.
- Adjustable speaking rate and pitch.
- Keeps playing in the background and with the screen locked. The lock screen and
  Control Center show the book cover and the chapter, with play / pause,
  previous / next chapter, and back / forward one sentence.
- Synthesized audio is cached on the device, so listening again costs nothing
  (the cache size is adjustable).

**Your data**
- Books, progress and settings stay on the device (IndexedDB / localStorage).
- Optional sync of reading progress and settings to a private GitHub gist, so
  nothing is lost if the browser clears its data.
- Manual backup export and import.
- Works in narrow Split View windows (down to 320px wide).

## Requirements

- An Azure Speech resource (key and region). See Microsoft's
  [Speech service documentation](https://learn.microsoft.com/azure/ai-services/speech-service/).
- Safari or Chrome on iPad. Desktop browsers work too.

## Getting started

1. Open the page and tap **Settings**. Enter your Azure key and region, then tap
   **Save & load voices**.
2. Check the languages you read and pick a voice for each.
3. Tap **Import** and choose an EPUB or TXT file. The book opens; tap ▶ to listen.
4. Optional: in Safari, Share → **Add to Home Screen** to use it like an app.

## Host your own copy

The app is a set of static files, so any static host works. With GitHub Pages:
fork this repository, then in the fork go to Settings → Pages and deploy from the
`main` branch, folder `/ (root)`. Each copy keeps its own data. Reading progress
and settings can be carried over with a backup or the gist sync; books need to be
imported again.

## Privacy

- Your Azure key is stored only in this browser and is sent only to Azure.
  It is never part of backups or the synced gist.
- Book text goes only to Azure, sentence by sentence, to be synthesized.
  The books themselves are never uploaded anywhere.
- Sync is off by default. When it is on, it uses a GitHub token you provide and
  stores reading progress and settings in a private gist in your own account.

## How it works

- No build step: plain ES modules and CSS, with vendored libraries in `vendor/`.
- Each chapter is cut into segments of about 1–3 minutes of speech. One segment is
  one Azure request and one MP3. A bookmark before every sentence gives each
  sentence's start time, so highlighting follows the audio clock.
- A single `<audio>` element plays everything. While one segment plays, the next is
  synthesized and cached, so moving on needs no network. If it is not ready yet,
  a short silent clip loops to keep iOS's audio session alive.
- Pausing switches to that silent loop for up to 20 minutes instead of stopping
  ("soft pause"). iOS Home Screen apps cannot restart audio from the background,
  so this is what lets the lock screen resume playback.

| File | Role |
| --- | --- |
| `js/main.js` | App wiring: library, reader, settings, voice picker, backup |
| `js/player.js` | Segmenting, synthesis, prefetching, playback, media controls |
| `js/azure.js` | Azure Speech: voice list, SSML, synthesis with bookmarks |
| `js/parsers.js` | EPUB / TXT parsing into chapters and sentences |
| `js/text.js` | Sentence splitting and language detection |
| `js/reader.js` | Rendering the text and highlighting |
| `js/db.js` | IndexedDB storage |
| `js/covers.js` | Cover thumbnails and media artwork |
| `js/sync.js` | GitHub gist sync |
| `js/settings.js` | Settings in localStorage |

To run it locally, serve the folder with any static server
(e.g. `python3 -m http.server`). After changing CSS or JS, run
`tools/bump-version.sh` so browsers load the new files.

## Third-party libraries

- [JSZip](https://github.com/Stuk/jszip) 3.10.2, MIT (`vendor/jszip.LICENSE.md`)
- [Microsoft Cognitive Services Speech SDK](https://github.com/microsoft/cognitive-services-speech-sdk-js) 1.53.0, MIT (`vendor/speech-sdk.LICENSE.txt`)

## License

[MIT](LICENSE) © 2026 Adele Zhu
