# Cleffy

Live, shared sheet music for teachers and students. [Try it on Für Elise](https://cleffy.io/try), no account needed.

![Für Elise open in Cleffy, with a passage circled in red and another highlighted](docs/images/score.webp)

Open a score on an iPad or computer, mark it up with an Apple Pencil, mouse or finger, and share a link. Everyone on the
link sees each mark as it is drawn, and any editor can change or erase it. The PDF underneath is never modified, and it
all keeps working offline.

## In development

These are in the code and switched off by default.

![Cleffy Studio playing a score, with a moving playhead and the notes for each hand](docs/images/studio.webp)

- **Studio** reads a PDF into MusicXML and plays it back with a moving playhead. Each hand has its own volume, and you can
  change the tempo, loop a section or add a count-in.
- **Lesson calls** put a one-to-one video call inside the score, with audio tuned for music. The student can follow the
  teacher's page.
- **Fingering** reads a passage with Claude vision, then suggests which finger goes on which key. You review the notes
  before anything lands on the page.
- **Smart import** finds handwriting and annotations already on a scan and turns them into marks you can edit.

## Stack

- **Frontend**: Vite + React 19 + TypeScript (strict), Tailwind CSS 4, PWA (installable, offline-capable)
- **PDF rendering**: pdf.js (`pdfjs-dist`), annotations drawn on overlay canvases (`perfect-freehand`)
- **Backend**: Supabase — Auth, Storage, Postgres, Realtime. No custom server for the app itself.
- **Play-along analysis**: a small self-hosted [Audiveris](https://github.com/Audiveris/audiveris)
  OMR container (`services/omr-service/`) invoked via the `score-analyze` Edge Function; results
  land in the `score_analyses` table as ScoreData (notes by hand + measure geometry)
- **Playback**: hand-rolled Web Audio engine; bundled Salamander Grand piano samples
  (~0.85 MB, lazy-loaded, offline-cached)
- **Offline**: Dexie (IndexedDB) local mirror + op queue; per-stroke last-write-wins sync
- **Export**: `pdf-lib` flattens annotations into a downloadable PDF, client-side

## Running it

```bash
npm install
npm run local:up         # needs Docker
npm run dev:local        # http://localhost:5173
```

The [development guide](docs/development.md) covers test accounts, hosted Supabase, Docker and the music recognition service.

## Credits

Piano samples: [Salamander Grand Piano](https://freepats.zenvoid.org/Piano/acoustic-grand-piano.html)
by Alexander Holm, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) — bundled as a
slimmed 29-anchor set in `public/audio/piano/` (regenerate with `scripts/fetch-piano-samples.mjs`).
