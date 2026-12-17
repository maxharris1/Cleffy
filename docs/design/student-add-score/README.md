# Student adds a score: approved mockups

Approved by Max in cleffy-main on Dec 17, 2026 at 3:04 PM ET ("File ticket").
Canvas: "Cleffy student adds a score" in Claude Design. These HTML files are the
same four boards; open them in a browser at the width given.

| File | Width | Board |
|---|---|---|
| `your-pieces.html` | 390 (phone) | Student's Your pieces with **Add a score**; a score the student added shows `You added` |
| `add-score-sheet.html` | 390 (phone) | The sheet for picking a PDF or photo and a title |
| `export-with-marks.html` | 390 (phone) | Existing Export menu on a student-added score (already built; QA only) |
| `teacher-student-page.html` | 1280 (fluid) | Teacher's student page with `Added by Ana · today`, and the clean original in the library with `From Ana` |

How it works (from the canvas notes):
- A student adds a PDF or a photo from Your pieces, the same files a teacher can upload (a photo becomes a one-page PDF).
- It goes into their teacher's studio, not a library of their own. The teacher gets a clean original marked From Ana, and the student gets their own copy with Can edit, the same as an assigned score.
- Both mark the student's copy live, as today. The teacher can assign the original to other students.
- It counts against the teacher's plan; the student license stays free. A student can add up to 20 scores; the teacher can remove any of them.

Fidelity rule: keep each board's layout, hierarchy and copy, built from the repo's
existing components and tokens (`src/ui/`), not new primitives. Ana, dates, titles,
counts and handwriting are sample data. Sample pieces are public domain.
