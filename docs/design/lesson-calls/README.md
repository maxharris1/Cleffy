# Lesson calls: mockups

Drawn from Max's decisions in cleffy-main on Dec 17, 2026 (calls are one-to-one,
Teacher and Academy plans only, only the score's owner starts a call and picks the
student, no recording, stand mode shrinks the window to a pill).
Canvas: "Cleffy lesson call mockup" in Claude Design. These HTML files are the
same five boards; open them in a browser at the width given.

| File | Width | Board |
|---|---|---|
| `teacher-call-docked.html` | 1440 (fluid) | Teacher's score with the call window docked in the right margin, the call menu and the header button. The static file shows the docked window and the collapsed pill together; in the app only one shows at a time |
| `start-call-pick-student.html` | 520 (sheet) | Start call sheet: `Call which student?` picker, camera preview, level meter, device pickers, headphones question, `Call Ana` |
| `call-settings.html` | 440 (sheet) | Call settings: camera, microphone, speakers, `Music sound`, `I’m wearing headphones`, video quality, mirror |
| `student-phone.html` | 390 (phone) | Student on a phone during a call (`In call · 2`), with the small video window over the score |
| `stand-mode-pill.html` | 1440 (fluid) | Stand mode: the call shrinks to a pill at top centre, clear of the left and right page-turn zones and the bottom controls |

How it works (from the canvas notes):
- Only the score's owner on a Teacher or Academy plan sees `Lesson call`. With one student on the score the picker is skipped.
- A student sees `Join call` only while their teacher's call to them is running. Other students, edit-link guests and view-link visitors never see it.
- The window starts docked in the right margin and never covers the music by default. It can be dragged, resized and collapsed to the pill.
- In stand mode the sound keeps going; a tap on the pill shows the video floating over the page without turning the page, and leaving stand mode puts the window back where it was.

Fidelity rule: keep each board's layout, hierarchy and copy, built from the repo's
existing components and tokens (`src/ui/`), not new primitives. Ana, Leo, Mia, the
teacher's name, times and handwriting are sample data. Sample pieces are public domain.
