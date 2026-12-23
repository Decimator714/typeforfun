# Type for Fun browser port: working notes

Goal: run the user's own unmodified `TFF32.EXE` in a browser with no CPU emulator, by translating its
machine code to JavaScript ahead of time and replacing the Windows functions it calls. Private use only;
generated code in `build/` is derived from the game and must not be published.

## Layout
- `tools/translate.py` + `tools/preamble.js`: x86 -> JS translator. Uses MSVC `dumpbin /disasm` as decoder.
  `python -I tools/translate.py ../native/tff/TFF32.EXE build/tff32.code.js`
  `TFF_TRACE=1 ... build/tff32.trace.js` adds function-entry trace + return-address shadow-stack checks.
- `rt/core.js`: guest memory (256 MB), PE loader, heap, API thunks (`rt.registerApis({DLL:{Name:[nargs,fn]}})`).
- `rt/kernel32.js`: files (in-memory VFS), heap, strings, INI profiles, modules, resources.
- `rt/nargs.js`: stdcall argument counts for all 392 imports (survey mode).
- `run-node.js`: Node harness. Flags: `--stub` (auto-stub unimplemented APIs), `--trace` (API log),
  `--ftrace` (use trace build, writes `build/ftrace.txt`).

## Facts about the game
- TFF32.EXE: MSVC 1998, MFC statically linked, single thread, image base 0x400000, entry 0x47DA70,
  .text 0x401000..0x49BB2F (~301k reachable instructions, 8150 function roots).
- Imports 392 functions; only WING32.dll is missing on Windows 11 (see `native/shim`).
- Resource DLLs in RES\DLL32 and RES\FDLL32 are data only (identical stub code); mapped as images, never executed.
- Install check: INI `[SUNPATHS]` in `C:\WINDOWS\TFF.INI`/`TFF32.INI`; also checks `<sysdir>\wing32.dll` exists.
- Wants a 256-colour display; reports NT 4.0 (GetVersion 0x05650004) to avoid the version warning.
- AfxWinMain = 0x49381F, app object ctor 0x4596D6 (object at 0x4B8768), CWinApp ctor 0x49A064.

## Translator design decisions
- One JS function per x86 function root (call targets + every relocated pointer into .text).
  Body = `for(;;) switch(pc)` with a case per jump target; registers in `R` (Int32Array) with 8/16-bit views.
- `ret` normally just returns from the JS function. Exception found: MSVC `__finally` blocks do
  `push <addr>; ... ret` as a jump. Functions containing a push of a nearby code address capture the real
  return address at entry (`RA`) and treat a `ret` popping anything else as a jump.
- Flags are computed eagerly but only where a liveness pass says they are read.
- Jumps to another called function are tail calls; unknown indirect targets go through `CALLP` (Map lookup).
- NOT handled yet: SEH/C++ exception unwinding (RaiseException/RtlUnwind), which needs non-local jumps.

## Status
- Runs C runtime start-up, all static initialisers and MFC init up to the first CreateWindowExA.
- Next: USER32 (window classes, CBT hook for MFC, messages, timers, menus, dialogs, EDIT control),
  GDI32 on an emulated 8-bit palettised screen, WinG, waveOut audio, then the browser shell
  (worker + SharedArrayBuffer so GetMessage can block; serve.py already sends COOP/COEP headers).

## Status 2026-12-20: plays in the browser

- `rt/gdi32.js`, `rt/user32.js`, `rt/misc.js` written; `web/` (index.html, main.js, worker.js) + `serve.py` (port 8766, local only unless `--lan`) are the browser shell. Launcher: `..\play-browser.bat`.
- Verified in Chrome: System Check dialog -> Sunburst intro -> title -> log-in (name entry) -> HomeBase menu -> SpaceRocks, typing a prompted word is accepted. Game menu bar (File/Options/Games) is rendered as HTML.
- Node harness: `node run-node.js --key=13@2500 --ms=45000 --png=out.png` (virtual clock, scripted `--key=VK@ms`, `--click=x,y@ms`, screen dumped as PNG).
- Files the game writes go to IndexedDB `tff-files` and are restored on load (seen: `C:\WINDOWS\TFF32.INI`). Score/player files not yet confirmed to round-trip.

Not done / known gaps:
- Sound: WINMM waveOut/mmio and MSACM32 are stubs (game shows its "would run better with a sound card" notice). Needs waveOut -> Web Audio and the ACM decode path.
- `RABD____.TTF` / `RALT____.TTF` (RadiantEFText Bold/Light) are rejected by Chrome's font loader, so that text uses a fallback face. SunAppA, Sunburst411, SunAppH load.
- Untested: Galaxy Taxi, Zworg Explore, Power Up!, Top 10, Help, menu commands, printing (stubbed), common dialogs (stubbed).
- RaiseException / RtlUnwind throw (no SEH unwinding); not hit so far.
- Canvas scales by whole numbers only; no fullscreen toggle.

## Sound (2026-12-20)
- `rt/winmm.js`: waveOut (timed against rt.ticks, WOM_DONE via window message or function callback, polled from the message pump through `rt.pollAudio`), read-only mmio on the VFS, MSACM32 PCM->PCM only. Replaces the stubs that were in misc.js. `waveOutGetNumDevs` = 1, so the "System Check" sound-card dialog no longer appears.
- Game facts: all RES\XWV files are RIFF WAVE PCM 22050 Hz mono 8-bit; the game opens waveOut with CALLBACK_WINDOW (hidden `CSoundCtrlWnd`) and streams 8192-byte buffers. ACM was not called in the runs so far.
- Browser: worker posts `{type:'audio', op: open|write|reset|pause|resume|volume|close}`; `web/main.js` plays through Web Audio. Page shows "Click to start" first (browsers block sound before a click).
- Harness: `--audio` traces sound calls; the virtual clock now creeps on every tick read (the game busy-waits on GetTickCount).
- Verified: AudioContext running, buffers scheduled, non-zero signal measured with an AnalyserNode on the log-in screen. Not verified by ear.

## Fonts (2026-12-20) — supersedes the "Radiant fonts rejected" gap above
- Chrome rejected RABD____/RALT____.TTF for two defects each: cmap format-4 end segment mapping U+FFFF to glyph 65535, and 4 `post` v2 name indexes of 0xFFFF. `ttfRepair` in web/worker.js patches an in-memory copy at load (originals untouched).
- The game asks by full name (name id 4: RadiantEFText-Bold / -Light); `gameFont()` matches full name or family. `metrics(font)` follows GDI: negative height = em, positive = winAscent+winDescent cell, whole-pixel advances from hmtx/hdmx, simulated bold +1px.
- Verified in Chrome: both load; Galaxy Taxi prompts fit. Not compared against the native game pixel for pixel.

## Mouse pointer (2026-12-20)
- Cause: `SScreen` has no class cursor; the game answers WM_SETCURSOR with SetCursor(IDC_ARROW) then falls to DefWindowProc, and our defProc set the NULL class cursor (pointer hidden). Windows leaves the cursor alone when the class cursor is NULL; defProc now does the same (parent first, class cursor of the window under the pointer).
- The game only uses IDC_ARROW and IDC_WAIT; never hides the pointer, never loads a custom cursor. ShowCursor keeps a real display count. `cursorImage()` decodes cursor resources (unused by the game so far).
- Verified in Chrome (log-in, HomeBase, SpaceRocks) and in the Node harness (all four games): cursor only ever `default` or `wait`.

## Scoreboard and score server (2026-12-20)
- Game facts (agent investigation, format confirmed by byte-exact round trip of the 1998 file): all four Top Ten lists are in one file `TTLopeni.lst` in `[SUNPATHS] TOP10PATH` (default INSTPATH). No networking code; schools shared it via a network folder, guarded by an exclusive open of `TTLopeni.lok`. Save = write `TempData.lst`, delete `.lst`, rename. Names are free text (max 15), never matched or merged; no per-player progress in INDEP=1 mode. Order: lists 0 Power Up!, 1 Zworg Explore, 2 SpaceRocks, 3 Galaxy Taxi; format documented in `scores.py`.
- `scores.py` + `serve.py`: `GET /scores/TTLopeni.lst[?name=]` returns a rebuilt file (global top ten; with a name, that player's best 3 per game are guaranteed a row); `POST /scores` takes the game's freshly written file, adds unseen records (multiset merge, so concurrent saves cannot lose results) and returns the merged file. All results are kept in `port/scores/scores.json` (seeded once from the game folder's TTLOPENI.LST).
- `web/worker.js`: pulls the file at boot (server wins over IndexedDB), pushes on every write of `C:\TFF\TTLopeni.lst`, re-pulls at most every 15 s from `host.wait`, learns the player name from the "Current Astronaut: <name>" draw on HomeBase. Lock/scratch files are no longer persisted.
- Verified in Chrome: Top Ten screen renders with text; a record POSTed from outside appeared on the board; finishing SpaceRocks stored the result on the server. The `?name=` guarantee is unit-level only (not exercised with >10 better scores in the browser).
- `run-scores.js` is the investigation agent's logging copy of the harness.

## Accounts, HTTPS and phones (2026-12-20)
- `accounts.py`: login creates the account if the name is free; known name + other password -> "taken". scrypt (N=2^15) salted hashes in `scores/accounts.json`; sessions are random tokens in an HttpOnly SameSite=Strict cookie (Secure on TLS), stored hashed in `scores/sessions.json`, 90 days; 8 failed tries per 5 min per address+name. Names: 1-15 chars, letters/digits/space . _ -, unique ignoring case.
- `serve.py`: `http://localhost:8766/` (always) and with `--lan` also `https://<lan ip>:8767/` using a self-signed cert in `certs/` (made with openssl on first run, remade if the address changes). HTTPS is required off-localhost anyway: SharedArrayBuffer needs a secure context. `POST /scores` needs a session and stores new records under the account name; `GET /scores/TTLopeni.lst` personalises by session. Origin check on POSTs.
- `web/main.js`: login form replaces "Click to start". When the game's title becomes "... - Log in" the page clicks the name box, types the account name, Enter, clicks Ready for Liftoff (coordinates 168,187 and 510,395). The game's "Next User" (title returns to Log in) logs out and shows the form again; ring event 6 makes the worker re-pull scores.
- Phones: canvas shrinks to fit; an invisible input (`#keys`) raises the on-screen keyboard and forwards text by diffing its value (copes with predictive keyboards). NOT tested on a real phone.
- Verified in Chrome on localhost: new account, auto name entry, wrong password on taken name, Next User -> second account. Verified with curl: TLS listener answers, Secure cookie set, cross-origin POST refused, score POST without login 401.

## In-game login and mute (2026-12-20) — supersedes the separate login form above
- Login is on the game's own "Enter your name." screen: `#login` overlay inside `#stage`, in game pixels and scaled with the canvas. `#user` sits exactly over the game's name box (104,176 130x24); `#plate` under it (orange/cyan like the panel) holds `#pass` and error text. Fonts: the worker posts each repaired game font to the page (`type:'font'`, registered as `tff-<full name>`).
- Flow: title "... - Log in" -> no session: boxes shown, canvas keys blocked; Enter in name moves to password, Enter there logs in (creates the account if new). On success the page types the name into the game's box + Enter; the player clicks Ready for Liftoff as in the original. With a session: name typed automatically and only a "Not you? Switch player" link shows. "Next User" logs out and shows the boxes.
- Mute button `#mute` top right (master GainNode, remembered in localStorage `tff-muted`). `?mute=1` starts muted without changing the saved choice: USE THIS URL FOR AUTOMATED BROWSER TESTS (user request).
- The Chrome extension detaches (screenshots/JS fail) while a password field is focused; blur it first.
- Verified in Chrome: boxes render in place with the game font; known-session state; mute. A full login through the in-game boxes was not run (the user's own account was logged in in that browser).

## Login fixes (2026-12-20, later)
- `gameKeys` flag in web/main.js: keyboard events reach the game only when logged in AND past the log-in screen; the page's own injected name typing bypasses it. Boxes appear as soon as the title becomes "... - Log in" (no delay).
- Feedback: "Checking with the server" + spinner (min 400 ms), then "Account created. Welcome, X!" / "Welcome back, X!" + "Click Ready for Liftoff."; visible `#go` Log in button under the password box.
- serve.py TLS listener: plain HTTP on port 8767 now gets a 301 to https:// (phones typing the address without https got ERR_CONNECTION_CLOSED). TLS wrap moved into the handler's setup().
- Verified: synthetic key spam during intro/log-in never reached the game; keys enabled on HomeBase; redirect via curl. Still not run by me: creating an account through the in-game boxes (user's own session was in that browser).

## AWS deployment (2026-12-20) — written, NOT applied yet
- User states they have an agreement with Sunburst to publish (unverified by me); public deploy proceeds on that basis. Fonts and existing scores are kept (user decision). No "published with permission" line (user decision).
- `deploy/main.tf`: private S3 bucket + CloudFront (COOP/COEP headers, OAC), Lambda `typeforfun-api` (python3.12, `deploy/lambda/handler.py` + `scores.py`) behind a Function URL guarded by a secret header, DynamoDB table `typeforfun` (single table, TTL, GSI `player`), ACM cert for typeforfun.website-factory.net, optional $1 budget (`alert_email`). us-east-1. State is local in deploy/.
- Two stages: `terraform apply` (works at the cloudfront.net address, cert requested) -> add the two CNAMEs at Cloudflare (DNS only) -> `terraform apply -var custom_domain_ready=true`.
- `deploy/upload.py` stages and uploads only what the port loads (skips installer/Microsoft DLLs, local INIs, local score file), pre-gzips js/html (the 12 MB program exceeds CloudFront's own 10 MB compression limit), then invalidates. `deploy/seed.py` copies scores/scores.json into the table.
- Cloud score rule differs from local: only rows under the logged-in name are considered, de-duplicated by a DEDUP item; dates checked in UTC +/- 1 day.
- Account facts: AWS account opened 2024-09 (12-month trial tier over; always-free Lambda/DynamoDB/CloudFront apply; S3 costs cents). Lambda concurrency limit is 10 account-wide, so no reserved concurrency. DNS for website-factory.net is at Cloudflare; no API token on this PC.

## AWS deployment applied (2026-12-20)
- Stage 1 live: https://d7ni12n0gd6wt.cloudfront.net/ (distribution E192JMS7WRZVRY, bucket typeforfun-site-<account>, Lambda typeforfun-api, table typeforfun). 17 resources. Files uploaded (162, 56 MB; program gzips to ~1 MB) and 19 local scores seeded.
- Needed fix: function URL with auth NONE requires both lambda:InvokeFunctionUrl and lambda:InvokeFunction grants (added `aws_lambda_permission.url*`).
- Verified by curl against CloudFront: COOP/COEP headers, board file, account create (0.8 s), session, wrong password 401, foreign Origin 403, score upload needs login, plausible score stored, impossible score 422, logout; bucket and function URL refuse direct access. Verified in Chrome: page isolated, game reaches log-in with boxes, fonts and audio running. NOT done in the browser there: a login or a full game (no passwords typed into the live site by me).
- Test account/score/limit counters removed from the table afterwards.
- Stage 2 pending: user adds two CNAMEs at Cloudflare (DNS only), then `terraform apply -var custom_domain_ready=true` in deploy/. Budget alarm still off (no alert_email given).
- Redeploy after code changes: `python deploy/upload.py` (site) / `terraform apply` (Lambda code).

## Custom domain and icons (2026-12-20)
- Stage 2 applied: https://typeforfun.website-factory.net/ attached (always pass `-var custom_domain_ready=true` to terraform from now on, or the domain is detached). Both CNAMEs created at Cloudflare through its MCP connector (DNS only).
- Icons: `deploy/icons.py` reads the 32x32/16x16 16-colour icon from TFF32.EXE and writes favicon.ico, icon-48/96/192/512.png, apple-touch-icon.png, icon-maskable-512.png, webmanifest.json into web/. index.html has icon, description, canonical, Open Graph and Twitter tags; web/robots.txt allows crawling.

## Page tweaks and PostHog (2026-12-20)
- Tab title fixed at "Type for Fun!"; picture scales to the largest 4:3 size that fits; game's menu bar hidden (`#menubar { display: none }`); no "Click to start": game starts on load, sound joins at the first click/key (writes are skipped while the AudioContext is suspended). Also fixed: `d.items.push(item)` had ended up inside a comment; finished buffers are now pruned.
- PostHog (same project as the user's other sites, US cloud): loaded only on typeforfun.website-factory.net, through CloudFront at `/t/*` (-> us.i.posthog.com) and `/t/static/*` (-> us-assets), prefix stripped by CloudFront function `typeforfun-strip-t`. Inputs masked, login form `ph-no-capture`, events `account_created` / `logged_in` carry no name. Verified live: script, config, events and recording requests all 200.

## Smooth picture toggle (2026-12-21)
- `web/hd.js`: xBR level-2 scaler (Hyllian, MIT) as one WebGL 1 pass on an overlay canvas `#hd` laid over the game canvas (pointer-events none, sized at device pixels, capped at 3x DPR). Button `#hd-btn` (sparkle) left of mute, off by default, stored in localStorage `tff-hd`; hidden when WebGL is unavailable. Verified on the log-in screen in Chrome at DPR 2.19.
- 2026-12-21: user disliked full xBR. Button now steps Off -> Soft (sharp bicubic, anti-ringing) -> Edges (xBR 45-degree only) -> Edges+ (full xBR); `tff-hd` stores the mode name. Awaiting the user's pick; then reduce to one. Replays: PostHog canvas capture on (4 fps, quality 0.4); `#hd` canvas is `ph-no-capture`.

## iPhone sound and volume slider (2026-12-22)
- iPhone (Chrome/Safari) had no sound. `main.js`: `navigator.audioSession.type = 'playback'` so the ring/silent switch does not mute Web Audio; unlock on `click` as well and for any non-running state (covers "interrupted"), with a one-sample silent buffer; `webkitAudioContext` fallback; sample rates the browser refuses are doubled or quadrupled by repeating samples. Not tested on an iPhone here.
- Volume: the speaker button opens a slider (`#vol-pop`); clicking the speaker again while it is open mutes/unmutes; 0 = muted; stored in localStorage `tff-vol` (1..100), gain = (vol/100)^2. Checked in Chrome on the local copy (logic and look, muted).
- Removed the Boxedwine leftovers (`site`, `vendor`, `desktop`, `userdata`, old `build.py`/`play.bat`/`serve.py`); repository created. Game files (`native/tff`), the translated program (`port/build`) and all secrets are ignored.
