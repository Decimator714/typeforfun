# Type for Fun! in the browser

**Play it here: https://typeforfun.website-factory.net**

*Type for Fun!* is a 1990s typing game for Windows by Sunburst, with four games: Power Up!, Zworg Explore,
SpaceRocks and Galaxy Taxi. It no longer runs on a modern PC without workarounds. This project makes the
original game playable in any modern browser, on a computer or a phone, with shared high scores.

Nothing to install. Pick a name and a password on the game's own log-in screen and start typing.

## What you get

- The original game, not a remake: the same program, pictures, sounds and lessons.
- Accounts made on the spot. Type a new name and a password and the account is created; type them again
  later, on any device, to get your scores back.
- A shared Top Ten for each game, with checks that reject impossible scores.
- Works on phones, using the on-screen keyboard.
- A volume slider and mute button (speaker, top right).
- Optional picture smoothing for sharp modern screens (sparkle button, top right). Off by default.

## How it works

There is no emulator. The game's Windows program is translated once, ahead of time, into JavaScript, and a
small JavaScript layer stands in for the parts of Windows the game uses.

| Part | Where | What it does |
|---|---|---|
| Translator | `port/tools` | Reads `TFF32.EXE` and writes one JavaScript function per original function. |
| Windows stand-in | `port/rt` | Answers the game's calls to Windows: drawing and fonts (`gdi32`), windows, keyboard and mouse (`user32`), sound (`winmm`), files and memory (`kernel32`). |
| Page | `port/web` | Runs the game in a background worker, shows its picture on a canvas, plays its sound, and handles log-in, volume and scaling. |
| Score server | `port/serve.py`, `port/accounts.py`, `port/scores.py` | Local server: accounts, sessions and the Top Ten. |
| Cloud version | `port/deploy` | The same server as an AWS Lambda function with DynamoDB, behind CloudFront, set up with Terraform. |

The game runs entirely in the player's browser. The server only stores accounts and scores.

`port/NOTES.md` is the working log: what was built, in what order, and why.

## The game itself is not in this repository

This repository holds the code that makes the game run. The game's own files (`TFF32.EXE`, pictures,
sounds, lessons) and the program translated from them are not included. To build or run it yourself you
need your own copy of the game.

## Running it locally

You need Python 3.11 or newer, Node.js, and Microsoft's `dumpbin` (part of the Visual Studio C++ build
tools), which the translator uses to read the program.

1. Copy your installed game folder to `native/tff`.
2. Set the `DUMPBIN` path at the top of `port/tools/translate.py` to where `dumpbin.exe` is on your PC.
3. Translate the program:

   ```
   cd port
   python -I tools/translate.py ../native/tff/TFF32.EXE build/tff32.code.js
   ```

4. Start the server and open http://localhost:8766/

   ```
   python serve.py
   ```

`python serve.py --lan` also serves your home network over HTTPS (port 8767) with a self-signed
certificate, for trying it on a phone. Expect one certificate warning.

Add `?mute=1` to the address to start with the sound off.

## Putting it on AWS

`port/deploy` creates everything with Terraform: a private S3 bucket for the files, CloudFront in front, a
Lambda function for accounts and scores, a DynamoDB table and a certificate. It is sized to stay within
the AWS free tier for a small audience.

```
cd port/deploy
terraform init
terraform apply -var domain=your.domain.example
```

Add the DNS records Terraform prints, wait for the certificate, then:

```
terraform apply -var domain=your.domain.example -var custom_domain_ready=true
python upload.py
```

Keep `-var custom_domain_ready=true` on every later `terraform apply`, or the domain is detached.
`upload.py --dry` lists what would be uploaded without sending anything.

## Privacy

- Passwords are stored only as salted scrypt hashes. The log-in cookie is HttpOnly, Secure and SameSite.
- The public site records anonymous visitor statistics and session replays with PostHog. Typed text and
  player names are not sent.

## Credits

*Type for Fun!* was made by Sunburst. The picture smoothing uses the xBR algorithm by Hyllian (MIT licence).
