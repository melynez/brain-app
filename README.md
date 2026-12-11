# Second Brain on iPhone (free, no Obsidian Sync)

A small app you add to your iPhone's Home Screen from Safari. It keeps a copy of your whole vault on the phone, works offline, and syncs through the same **private GitHub repo** that Obsidian's Git plugin already uses on your computer.

```
Obsidian on your PC ──(Git plugin, every 10 min)──▶ private GitHub repo ◀──(this app)── iPhone
```

## What it does

- **Read everything**: every section and page, with your emoji icons, `[[wikilinks]]`, `![[images]]`, 🤖 AI boxes (folded), tags, ➕ dates, backlinks ("Linked from") and search.
- **Edit and write**: edit any page, make new pages in any section (typing `[[` suggests page names), tick checkboxes, delete pages. Page properties are kept as they are.
- **Tags**: type `@` in the capture box or a page to pick from every tag in your vault (most used first) or create a new one; it's saved as `#tag`. Tags show as chips under each page title; tap one to see all its notes, or use **＋ tag** to add one to the page's properties. Same rules as Second Brain Helper on desktop.
- **Capture to TBR**: the box on Home adds a line to `Phone inbox.md` (next to your `TBR` page). Second Brain Helper on your computer moves those lines into your TBR Inbox, with the date, when Obsidian opens.
- **Offline**: notes live on the phone. Edits made offline are sent the next time you're online.
- **Sync**: on open, every 3 minutes while open, and a few seconds after you edit. All your phone edits go up as one commit called `iPhone: …`.
- **Never loses an edit**: if the same page changed on the computer and the phone, the computer keeps the original name and your phone version is saved next to it as `Page (iPhone conflict 2026-12-10 2220).md`.

Limits: iPhone doesn't let web apps run while closed, so it syncs when you open it. Excalidraw drawings and `.canvas` boards show a note to open them on the computer. You can't rename pages from the phone.

## Setup (about 15 minutes, once)

### 1. Your vault on GitHub
Your vault needs to be in a **private** GitHub repo (for example `second-brain`) that Obsidian's Git plugin pushes to. Only you and your phone's token can read it.

### 2. Put the app online (free, GitHub Pages)
The app's code has no notes and no token in it, so it can live in a separate **public** repo. (Pages on a private repo needs a paid GitHub plan.)
1. On github.com: **New repository** → name it `brain-app` → **Public** → Create.
2. Click **uploading an existing file**, drag in everything from inside the `phone-app` folder (including the `icons` and `vendor` folders), then **Commit changes**.
3. Go to **Settings → Pages**. Under *Branch* choose `main` and `/ (root)`, then **Save**. After a minute your app is at `https://YOUR-USERNAME.github.io/brain-app/`.

### 3. Make a token for the phone
github.com → your photo → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
- *Repository access*: **Only select repositories** → `second-brain`
- *Permissions*: **Contents → Read and write**
- *Expiration*: up to a year; set a calendar reminder to make a new one.
Copy the token (it starts with `github_pat_`).

### 4. Install on your iPhone
1. Open `https://YOUR-USERNAME.github.io/brain-app/` in **Safari**.
2. Tap **Share** → **Add to Home Screen** → **Add**.
3. Open **Second Brain** from the Home Screen icon (not Safari: the installed app has its own storage).
4. Tap **Connect GitHub**, enter `YOUR-USERNAME/second-brain` and paste the token, then **Save & sync**. The first download takes about a minute.

The token is stored only on your phone and only sent to `api.github.com`. It can touch only your `second-brain` repo.

## Updating the app later
Upload the new files to `brain-app` again. The phone picks them up the next time it opens the app online.
