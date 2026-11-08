# Motion, haptics and performance in the iOS app

What we built and why, in one place. The rules themselves live in `design/MOTION.md` and `design/DESIGN-RULES.md`; this page is the story of how they ended up in the app, what changed along the way, and how to check it still holds.

## 1. Motion

### The idea

One thing moves per intent. Motion is continuous and interruptible (springs, not fixed tweens, for anything the user can interrupt). Delight is spent on small rewarding moments (a check-off, a rolling total) and never on navigation chrome. Tokens (spring 0.42 s / damping 0.78, ease 240 ms, press scale 0.97, sheet curve 450 ms in and 350 ms out, list stagger 24 ms) are in `Design/Motion.swift`.

### Trays move as one surface

The first trays animated their parts separately and drifted: the background, the content and the keyboard each had their own entrance. Two passes fixed it.

- **Pass 1 (design):** a tray is one surface with one transform on one curve (the iOS sheet curve, no overshoot, no opacity, no scale). Nothing inside has its own entrance. Tray to tray overlays old and new content, animates the height on the same curve and crossfades the content. Dragging updates only the transform; release closes on velocity above 400 pt/s or a quarter of the height.
- **Pass 2 (app):** the tray height change is animated, the ProMotion key is set so 120 Hz devices actually get 120 Hz, and list changes that follow a tray (an item added, a receipt deleted) are made after the tray has closed. Changing a list in the same turn as the dismiss made the slide stutter, so `ConfirmTray` has an `afterDismiss` hook that runs about 0.35 s after the tray closed. Text fields in a tray wait for the enter animation before taking focus, so the keyboard never moves a tray that is still sliding.

### Lists

- The 8 px / 24 ms stagger plays only on first paint, for the first second. Rows built while scrolling appear at once; returning to a screen or filtering never re-staggers.
- A receipt screen opened from Home already has the summary Home holds, so the first frame has real content; lines fill in place, with no cross-fade, when they arrive.
- Check-off is a 200 ms spring on the circle, the strike after 160 ms and a 240 ms collapse. A swipe is its own confirmation, so it skips the tick animation.
- Tabs slide 12 pt toward the tapped tab in 200 ms; the icon pops in 120 ms.

### Swipe rows

Pull-to-act: one action per side, a colour panel that grows with the finger, armed at 28 % of the width (at least 96 pt) or a 650 pt/s flick, and released while armed commits. Nothing stays open. A swipe that removes data always has an Undo toast or a confirmation tray.

### What never animates

Scrolling content, typing, background data refreshes, sort order after first paint, badges updating in the background, and destructive confirmations (no bounce, no celebration).

### Reduce Motion

Displacement goes (scale, slide, springs, stagger, shake); 120 ms fades stay; feedback is never removed. The wrong-password shake becomes a red tint plus the error haptic.

## 2. Haptics

### Taxonomy

`HapticEvent` in `Design/Haptics.swift`: `selection`, `light`, `medium`, `soft`, `success`, `warning`, `error`, plus named events for the app's moments (`trayOpen`, `trayDismiss`, `scanKnown`, `scanNew`, `uploadQueued`, `uploadFailed`). Weight follows consequence: selection for choosing, light for opening, medium for commits, soft for check-offs and undo, notifications only for outcomes.

### Rules we enforce in code, not just in the doc

- **At most one haptic per action.** `Haptics.play` drops an impact or selection that lands within 90 ms of the previous one, notifications always win, and a notification suppresses the next 250 ms. This is what stops a press-style touch-down and a code path from both firing for one tap (the Add button plays `selection` on purpose; the tray it opens plays `trayOpen`).
- **Never on scroll or passive animation.** The exception is the outcome of something the user started (a receipt finishing its read plays success, warning or error).
- **Every pressable gives a tick.** The root view applies a default press style with a selection haptic, so any plain `Button` gets the press feel and a tick without opting in. Rows, toggles, menu items, toast taps and every press style in `Design/` follow the same rule.
- **User-chosen deletes play `warning`, not `error`.** Error is for failures.
- **Generators are prepared** when the app becomes active and on screen appear, which cuts latency. A Settings toggle turns haptics off.

### Swipe actions have two moments

*Armed* (the drag crosses the commit line) plays `selection`, once per direction change. *Committed* plays the action's own haptic, exactly what the button would: Confirm `medium`, Add to list `light`, Check off `soft`. An action that opens a tray plays nothing itself, the tray plays `trayOpen`. This went through several iterations (tick when the actions open, tick as each comes into view, once when all are showing) before settling on armed plus committed on every list.

### Forms and scanning

Barcode lookups outside the scanner: data filled from Open Food Facts plays `scanNew`; nothing found or the service unreachable plays `selection` with an inline caption; a barcode that belongs to another product plays `warning`. Teaching a word plays `success` on save and `error` if it fails.

## 3. Performance

Goal: the app feels instant with a large library. We measured with `-mock -mock-large` (1,500 products, 400 receipts) and a `-bench` mode that logs how long the hot paths take (`App/Bench.swift`).

### Launch

- Tabs are built the first time they are opened and then kept (state and scroll survive). Building all four at launch made every launch pay for screens nobody opened.
- The product cache is the biggest file; it is read off the main thread after the first frame, and a network sync that finished first wins.
- The first network round waits about 350 ms so the first frames are not competing with it.
- A launch timeline (`LaunchTrace`) and `-bench` show where the time goes.

### Scrolling and lists

- Fast RFC 3339 date parsing (the API is full of timestamps); results are cached, as are text layout, sort order, search haystacks and day groups. These caches are derived once per data change instead of once per screen refresh, and are invalidated when a product is added, edited or removed (the bench checks this).
- Large JSON is decoded off the main thread, and cache files are written in the background.
- Images decode off the main thread at the size the row needs (thumbnails), through one `ImageCache`.
- Digits use tabular type everywhere via a shared `TypeStyle.text` that caches what it builds, so amounts do not jitter and layout is cheap.

### Server

An index on `receipt_lines.parent_line_id` took the product list from minutes to about 20 ms on a big library. Summaries are computed only for the products listed, shop-suggestion headers are stored, SQLite cache pragmas are tuned, and the auto-products plan runs outside the write lock. Opt-in performance tests guard it.

### Offline-first

The shopping list keeps an operation queue with temporary ids, so check-off and add feel instant and sync later. "Keep both" on a possible duplicate is applied at once and sent when online. Cached copies show immediately with a "stale" banner instead of a spinner.

## 4. How to check it

| What | How |
|---|---|
| Hot paths | Launch with `-mock -mock-large -bench`, read the `BENCH` lines in the console |
| Launch timeline | Debug console `LaunchTrace` marks |
| Behaviour regressions | `xcodebuild test` (55 unit tests, 22 UI tests on the mock server), see `docs/IOS-SETUP.md` section 5 |
| Haptics | Only on a real device; the simulator plays none. Walk the list in `design/MOTION.md` |
| Motion | `design/motion.html` has live demos of every token; compare with the app side by side |

## 5. Known gaps

- Haptics and 120 Hz smoothness can only be judged on a device; the automated tests do not cover them.
- Dynamic Type at the accessibility sizes was fixed in the design components but not re-profiled.
- Receipt lines still lack a "Needs English" badge slot, and a long receipt with many lines has not been profiled separately from `-mock-large`.
