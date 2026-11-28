# Kineflex Web & Android Bridge — Change Log & Architecture Guide
**Date:** November 27, 2026  
**Workspace:** `/home/batz/Desktop/working web/json/json/files`

---

## 📌 Executive Summary of Today's Changes

Today's updates focused on three primary areas:
1. **Hero Carousel Overhaul:** Responsive aspect ratios, art direction image swapping (`<picture>`), and dynamic scale factor (`--k`) for typography, buttons, and logos.
2. **Kineflex Android Bridge Integration:** Wiring `window.Android` into `apple-tv-home.html` so every Play button routes to the correct native resolver (`playid`, `hdid`, `stid`, or `tmdbid`) without changing the visual UI.
3. **Multi-Case Resolver JSON Setup:** Configuring and validating HubCloud (`hdid` - Case 3) and StreamTape (`stid` - Case 4) directly inside `apple_tv_home_fake_data.json`.

---

## 1. 🎬 Hero Carousel Overhaul (`apple-tv-home.html`)

### Dynamic Aspect Ratios
* **Previous State:** Rigid `aspect-ratio: 450/790;` which cropped landscape images heavily and broke on wide viewports.
* **New State:** Added responsive `--hero-ar` custom property:
  * **Portrait (Mobile):** `450/720` (or `450/660` on compact mobile displays).
  * **Landscape (Tablet / TV / Desktop):** `16/9` with `max-height: 82vh`.
  * Updated `.sk.h` loading skeleton to match `--hero-ar` to prevent layout shifts.

### Art Direction Image Swapping (`<picture>`)
* Replaced plain `<img>` with a responsive `<picture class="h-pic">` element:
  * When in landscape (`min-aspect-ratio: 1/1`): automatically loads the 16:9 **backdrop** (`s.bimg`).
  * When in portrait (`max-aspect-ratio: 1/1`): automatically loads the 2:3 **poster** (`s.pimg`).
* Added `object-position: center 25%` to keep actors' faces visible.
* Added Ken Burns zoom animation (`scale(1.06)` to `scale(1)`) on active slides.

### Dynamic Scale Factor (`--k`)
* Typography fluidly scales with `var(--k)`:
  * Title text (`.ht`): `font: 400 calc(clamp(38px, 12vw, 64px) * var(--k)) / 0.96 Anton...`
  * Awards & Subtitle (`.aw small`, `.aw b`): Scaled with `--k`.
  * Meta row (`.hm`, rating tags, TV badge): Scaled with `--k`.
  * CTA Play button (`.cta`) and Add button (`.add`): Dimensions and padding scale with `--k`.
  * Progress dots (`.dots`, `.dots button`, `.dots button.on`) and sound button (`.snd`): Scaled with `--k`.
  * Logo wrap (`.hl-wrap`, `.hl`): Max dimensions bound to `--k` to prevent logo clipping.

---

## 2. 📱 Android Bridge Integration (`window.Android`)

The HTML client now directly interfaces with the Kineflex Android Kotlin resolver without modifying any visual layout, CSS classes, or markup.

### Data Flow & Normalization
* **`norm()` updated:** Passes through `playid`, `hdid`, `stid`, and numeric `tm` into memory (`MAP`).
* **`adaptItem()` updated:** Passes through `playid`, `hdid`, and `stid` from server API rows.

### `resolveStream(m, season, episode)` Engine
Added immediately before `openSheet()` to implement the 4-case resolver priority:

| Priority | Identifier Checked | Native Android Method | Resolver Engine |
| :---: | :--- | :--- | :--- |
| **1st** | `m.playid` (e.g. `tt...`) | `window.Android.resolvePlayId(id + suffix)` | **Case 1: MyWeb** (`__PA_PLAY__`) |
| **2nd** | `m.hdid` | `window.Android.resolveHd(id + suffix)` | **Case 3: HubCloud** |
| **3rd** | `m.stid` | `window.Android.resolveSt(id + suffix)` | **Case 4: StreamTape** |
| **Fallback** | Numeric TMDB ID (`m.tm` or `m.id`) | `window.Android.resolveTmdb(id + suffix)` | **Case 2: CineTV TMDB** |

* **TV Suffix Handling:** Automatically formats as `/${season}/${episode}` for TV Shows (defaults to `/1/1` if played from main card).
* **Browser Dev Fallback:** If `window.Android` is undefined (testing on desktop browser), displays `toast('[DEV] <id><suffix>')` for live verification.

### Wired Play Handlers
* **Bottom Sheet "Play" (`sheet.onclick`):** Calls `resolveStream(m)`.
* **Episode Card Tap (`sheet.onclick`):** Calls `resolveStream(m, E.sn, +a.dataset.n)`.
* **Hero CTA Play (`hc.onclick`):** Calls `resolveStream(s)`.
* **Search Results Play (`[data-play]`):** Calls `resolveStream(MAP.get(id))`.

---

## 3. 📄 Data Source & JSON Configuration (`apple_tv_home_fake_data.json`)

* **Hero Source:** Maintained strictly from JSON (`/home.json` / `apple_tv_home_fake_data.json`), completely decoupled from `/api/` endpoints.
* **Server Verification:** `server.js` serves static `/home.json` by filtering out API row sections and leaving `heroes` intact from disk.

### How to Configure Cards for Cases 3 & 4

To route a title through HubCloud or StreamTape, set the respective key in `apple_tv_home_fake_data.json`:

#### Case 3: HubCloud (`hdid`)
```json
{
  "id": 969681,
  "title": "Spider-Man: Brand New Day",
  "contentType": "Movie",
  "hdid": "78kg1vnvmm1eqxg",
  "image": "https://image.tmdb.org/t/p/w1280/r08LxMJCbf1SiJIWeyH9aJmdqwC.jpg"
}
```

#### Case 4: StreamTape (`stid`)
```json
{
  "id": 239523,
  "title": "Hunter x Hunter: The Last Mission",
  "contentType": "Movie",
  "stid": "4zwbvrrbpVsK6Rr",
  "image": "https://image.tmdb.org/t/p/w1280/2zFHwJ4sLEW4EHdwRaeaBzMQ3oX.jpg"
}
```

*(Note: For Case 3 or 4, keep `playid` empty or omitted, as `playid` holds 1st priority).*

---

## 4. 🗂️ Modified File Inventory

| File | Status | Description of Changes |
| :--- | :---: | :--- |
| `apple-tv-home.html` | **Modified** | Added responsive `--hero-ar`, `<picture>` art direction, `--k` scaling, `resolveStream()` bridge, and updated card normalizers. |
| `server.js` | **Verified** | Verified clean Node.js static & scraper routing; `/home.json` serves unaltered heroes directly from JSON. |
| `apple_tv_home_fake_data.json` | **Updated** | Tested with active `hdid` and `stid` entries in `india-top-10`. |
| `README.md` | **Created** | Comprehensive documentation of all changes, resolver priority, and integration steps. |
