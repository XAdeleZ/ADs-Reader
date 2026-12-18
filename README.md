# AD's Reader

A browser-only EPUB/TXT read-along app that uses **your own Azure Speech key**.
Made for iPad (Chrome/Safari, WebKit), including Split View and background playback.

- No build step: plain ES modules. Vendored libraries live in `vendor/`
  (JSZip 3.10.2, Microsoft Cognitive Services Speech SDK 1.53.0, both MIT).
- Your Azure key is stored only in the browser's localStorage. It is never in this repository.

## How playback works

- Each chapter is cut into segments of about 1–3 minutes of speech. One segment is one
  Azure request and one MP3. A `<bookmark>` before every sentence gives the sentence
  start times, so highlighting follows `audio.currentTime`.
- One `<audio>` element plays everything (no Web Audio). While a segment plays, the
  next one is synthesized and cached in IndexedDB, so the switch at the end needs no network.
- If the next segment is not ready yet, a silent clip loops on the same element so iOS
  keeps the audio session alive until the real audio arrives.
- Pausing switches to that silent loop for up to 20 minutes instead of stopping the
  element ("soft pause"): iOS home-screen apps cannot start audio again from the
  background, so this is what lets the lock screen / Control Center resume playback.
- Audio is cached in IndexedDB (size cap in Settings), so re-listening costs nothing.
- MediaSession: play/pause, previous/next chapter, back/forward one sentence, book cover as artwork.
- Optional sync: reading progress and settings are saved automatically to a private GitHub gist
  (fine-grained token with "Gists: Read and write"). The Azure key and the books are never uploaded.

## Deploy (GitHub Pages)

1. Push this folder to a public GitHub repository.
2. Repository → Settings → Pages → Source: "Deploy from a branch", Branch: `main`, folder `/ (root)`.
3. Open `https://<user>.github.io/<repo>/`.

## Local test

```
python3 -m http.server 8000
```
then open http://localhost:8000.
