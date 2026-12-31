# Leon Window Access for GNOME Shell 50

Leon AI maintains this experimental extension. It lets an approved worker inspect individual
windows on GNOME Wayland. It implements the window subset of
[Cua's WinRects protocol](https://github.com/trycua/cua/tree/main/libs/cua-driver)
using GNOME Shell window actors. The adapted geometry and capture code is
credited in `extension.js` and distributed under the accompanying MIT license.

## Scope

**Allow once** covers **all application windows** accessible to the extension
until the driver's D-Bus connection closes or the extension is disabled.
**Remember** lets future local CUA workers for the same profile reconnect.
Use it only on a trusted account. To forget every profile, remove the grants
in `$XDG_CONFIG_HOME/leon-window-access/` (normally `~/.config/leon-window-access/`).
Only approve a request you initiated. Compare the executable and PID in the
dialog with the worker PID reported by Leon. Escape denies the request.
A separate GNOME Remote Desktop prompt may be required for input.

Each image is limited to a selected window. Popups with their own surfaces
can require a separate observation. Desktop screenshots, stage crops, cursor
overlays, live watching and recording are unavailable in this mode.
A successful input receipt can have an unverified effect. Check the resulting
window before continuing. Changing the display layout requires a fresh image.

When Rounded Window Corners is active, the helper suspends the selected
window's rounding effect during capture and immediately restores it. Leon
discards fully transparent images. When the accessibility tree spans several
windows, Leon can click a unique named control in the active frame. Only use
element tokens from a current window snapshot.

## First use

On GNOME Shell 50 with Wayland, Leon offers to install **Leon Window Access**
when you first use local desktop interaction. The files ship with Leon. The
prompt uses Zenity on the computer that runs the app. **Enable** approves
the extension setup. Closing the prompt leaves it unapproved. **Not now**
keeps accessibility-only control available on a fresh setup. If Zenity is
missing, use the manual steps below or install Zenity and restart the worker.

Review the code first. Shell extensions run inside GNOME Shell. Use a test
session for evaluation. Keep Cua's `winrects@cua` disabled on GNOME 50.
The helpers share a D-Bus interface. Never enable both together.

After approval, Leon installs `window-access@getleon.ai` in your account's
GNOME extension directory and requests activation. If GNOME has not discovered
the extension yet, save your work, sign out and sign back in. Retry the task
and review the separate worker permission prompt. Installation alone grants
no worker access.

## Migration and updates

If `leon-windows@leon.ai` is active, choose **Enable** to stage the
replacement. Until Shell loads it, you can grant the active helper one-time
access. A disabled replacement requires confirmation before activation,
even when Leon staged its files in a previous session. Once GNOME discovers `window-access@getleon.ai`, Leon disables
the old helper, waits for it to release the shared service and enables the
replacement. If activation fails, leave the old helper off and check the
replacement in GNOME Extensions. Once it is active, you can remove the old copy
with `gnome-extensions uninstall leon-windows@leon.ai`.

Leon offers to update `window-access@getleon.ai` in place when the
installed files still match its receipt. It preserves manual installations, local
edits and newer versions. A running Shell can retain earlier code until the
next sign-in. To stop using window access, disable the extension in GNOME
Extensions and restart the worker. Leon respects an explicit disable.

## Manual installation

From the Leon checkout, use the GNOME extension tools.

```sh
gnome-extensions pack --extra-source=LICENSE.md \
  tools/computer_use/cua/src/nodejs/lib/cua/linux/gnome/extension
gnome-extensions install ./window-access@getleon.ai.shell-extension.zip
```

If GNOME does not list the extension yet, save your work and sign out and
back in. Disable any other window helper before enabling the extension.

```sh
gnome-extensions enable window-access@getleon.ai
gnome-extensions info window-access@getleon.ai
```

Check for an active state and restart the Leon tool worker. Open Calculator,
request a window observation, approve the matching PID and check that the
returned image shows the same window.

## Removal

```sh
gnome-extensions disable window-access@getleon.ai
gnome-extensions uninstall window-access@getleon.ai
```

Restart the worker. Without a helper, Leon limits GNOME 50 interaction to
verified accessibility controls. A Linux folder can also be opened with
`open_app` and `folder_path` alone through the session file manager.
Check `location_verified` to distinguish a confirmed location from a handoff.
