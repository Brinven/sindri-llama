# Sindri

<img src="assets/icon/icon-128.png" alt="Sindri's icon: an anvil and a hammer" width="96" align="right">

Sindri is a Windows app for running local language models with
[llama.cpp](https://github.com/ggml-org/llama.cpp). It puts every setting of
`llama-server` in a form, saves them per model, starts and watches the server,
and measures which settings are fastest on your graphics card.

It is for people who want llama.cpp's own settings, all of them, without keeping
command lines in a text file.

![A profile: the settings of one model, its command line and the memory it will need](assets/screenshots/profile.png)

## What it does

- **Shows every setting your llama.cpp has.** Sindri reads them from the
  installed version, so a new one appears as soon as you update llama.cpp.
- **Reads command lines.** Paste one from a forum post and the form fills in.
  Change the form and the command line follows. Anything Sindri does not
  recognise is kept and shown, not dropped.
- **Warns before you launch.** It estimates the memory a model will take on the
  card, and stops settings llama.cpp would refuse.
- **Shows what really happened.** For every running model you see what you asked
  for beside what the server did. If a model fails to load, you get the reason
  in words.
- **Finds the fastest setting.** A sweep tries different splits between card and
  processor, measures each one and offers the winner. A queue can do this
  overnight for several models.
- **Serves your other apps.** One address for all your models. Sindri loads the
  one that is asked for.
- **Looks after the files.** It downloads models from Hugging Face, updates
  llama.cpp, deletes models, and backs up the ones you could not easily get
  again.

![The Servers page: what was asked for beside what llama-server did, and its log](assets/screenshots/servers.png)

## What you need

- Windows 10 or 11, 64-bit.
- One NVIDIA graphics card. The llama.cpp versions Sindri downloads are built for
  CUDA 13:

  | Card | Driver |
  |---|---|
  | RTX 30, 40, 50 | 580 or newer |
  | RTX 20, GTX 16 | the newest one; these need a driver as recent as the build |
  | GTX 10 and older | not supported by these versions |

  Setup tells you if your card or driver will not do.
- Room for the models. Most are between 2 and 25 GB each.

Sindri has been used on two PCs: Windows 11 with an RTX 5080 (16 GB), and Windows
10 with an RTX 4060 (8 GB). With two NVIDIA cards it counts only the first one's
memory and says so. Without one it opens, but a model runs on the processor, and
there is no memory limit to show and no sweep.

## Install

1. Download `Sindri-Setup-<version>.exe` from [Releases](../../releases) and run it.
2. The installer is not signed, so Windows shows a blue "Windows protected your PC"
   window. Choose **More info**, then **Run anyway**.

Then, in Sindri:

1. **Setup → Check for llama.cpp update** downloads and installs llama.cpp, in
   `C:\Tools` unless you pick another folder there. If you already have it,
   **Register build…** takes your `llama-server.exe`.
2. **Models → Add folder…** names the folder your models are in or will go to.
   Search Hugging Face on the same page to download one.
3. **Profiles → New profile**, pick the model, press **Launch**. **Open web UI**
   on the Servers page opens llama.cpp's own chat page.

Closing the window leaves Sindri running beside the clock. Right-click its icon
to load or unload a model, or to quit. Quit before you install a newer version.
Sindri does not look for new versions of itself.

## Using your models from other apps

Switch on **Swap proxy** on the Servers page. Any app that can talk to an
OpenAI-style server then uses this address:

```
http://127.0.0.1:4610/v1
```

The name of the model is the one in the **proxy** box of its profile.
`/v1/models` lists them all. When an app asks for a model that is not loaded,
Sindri stops the one that is and loads the other. Small models such as embedders
can be set to run **beside others** instead.

- **A slow load.** An app waits up to two minutes. After that it gets an error that
  says the model is still loading and to try again; the load goes on, and Windows
  shows a notice when it is ready. The two minutes are the setting
  `proxy_queue_max_s`, in seconds. It has no button: quit Sindri and add a row
  with that `key` and your `value` to the `settings` table of
  `%APPDATA%\Sindri\sindri.db`, with any SQLite editor.
- **Two apps, two big models.** They take turns, because the card holds one. If
  both models take longer than two minutes to load and both apps keep asking,
  neither may get an answer.
- **Who can reach it.** Only programs on this PC, and web pages served from it. Web
  pages from elsewhere are refused.

Three calls let another program borrow the card: `POST /api/v0/unload` frees it
once, `POST /api/v0/hold` keeps it free, and `POST /api/v0/release` gives it back.

## Finding the fastest setting

Models too big for the card run partly on the processor. How much goes where
decides the speed, and one step too far can make a model many times slower. A
sweep loads the model with one split after another, measures each, and stays
below the point where the card is full.

![A finished sweep of one model: every step, its speed, and the winner](assets/screenshots/sweep.png)

This one took six minutes. Its slowest setting gave 32 tokens a second, the winner
about 90. Close other programs that use the card before you start one.

## Backups

**Back up** on a model copies its files and its settings to a folder on another
drive and checks each copy. **Restore…** brings them back without overwriting
anything. A backup is ordinary GGUF files and a text file with the command line,
so it is of use without Sindri too.

- Use a folder on another local or USB drive, or on a network share. A share was
  tried on one NAS, by drive letter and by address, with files up to 1.4 GB:
  about 29 MB a second, both checks included. Not tried: a file over 4 GB, a NAS
  of another make, and a share that drops in the middle of a copy.
- If the NAS is switched off, Sindri says after two or three seconds that the
  backup folder is not reachable, and carries on. When the NAS is back, open the
  Models page again and the marks are back too. This was measured on an address
  that nothing answers at, not on a share that is still mapped to a letter. It holds for the backup folder only: a
  model folder, or the folder llama.cpp is installed to, on a share that stops
  answering was not tried.
- A NAS may keep deleted files in a folder of its own inside the share. Sindri
  leaves the backups in there out of **Restore…** and says so. The space of a
  copy that a newer one replaced comes back when the NAS empties that folder.
- A model that lives on a network folder is not backed up. Give the share a drive
  letter in Windows and it is.
- **Restore…** looks in one model folder only: the one marked *downloads go here*
  on the Models page. If you have more than one model folder, a backed-up model
  that sits in another of them is shown as missing, and counted in "(N missing)"
  on the button, although it is on your disk. Restoring it puts a second copy in
  the download folder, so look where the model is before you restore it.
- The settings file holds the profile as it is. If you set `--api-key` in a
  profile, the key is in there.

## What Sindri sends

Nothing on its own: no telemetry, no account, no check for updates in the
background. It contacts Hugging Face when you search or download there, and
GitHub when you check for a llama.cpp update. Downloads are checked against the
SHA-256 those sites list before they are used. That proves the file is the one
they list, not that it is a good one. **Waiting period** on the Setup page, off
unless you set it, skips llama.cpp versions that are only a few days old.

## Good to know

- The memory figure is an estimate. It gets closer once the model has run.
- Every `llama-server` also has a port of its own, shown on the Servers page. Unlike
  the proxy, llama.cpp answers any web page open in your browser there. An
  `--api-key` in the profile closes that; your apps then have to send it.
- Gated models on Hugging Face cannot be downloaded, because Sindri does not log in.
- On a Windows that is not in English, Sindri may not notice when the driver has
  moved an embedder out of the card's memory. It keeps working, more slowly.

Your profiles and the history are in `%APPDATA%\Sindri`; uninstalling leaves them
there. Models stay in your own folders.

## Build it yourself

You need Node 22.12 or newer, and no compiler.

```
npm ci
npm run dev
```

[DEVELOPING.md](DEVELOPING.md) has the rest: the layout of the code, the tests,
and the rules a change has to keep.

## Bugs and changes

Bug reports are welcome under [Issues](../../issues). Please add the Sindri version
(top right in the window), the llama.cpp version, your card, and what the Servers
page says. Have a look at the log before you post it: it holds the paths of your
models.

Sindri is one person's project, so please do not send pull requests for now. The
licence lets you change your own copy as you like.

## Licence

[MIT](LICENSE). The licences of what Sindri is built from are in the `licenses`
folder of the installed app.

Sindri runs [llama.cpp](https://github.com/ggml-org/llama.cpp) and is not part of
that project. It is named after the dwarf of Norse myth who forged Thor's hammer.
