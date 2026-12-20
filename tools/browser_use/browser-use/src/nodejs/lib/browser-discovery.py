"""Select an existing browser without launching one or connecting to its tabs."""

import json
import plistlib
import subprocess
import sys
from pathlib import Path

from browser_use.browser.local import live_debug_dirs


# Match OS handler identifiers to the profile names returned by Browser Harness.
_MAC_PROFILES = {
    'com.google.chrome': 'Chrome',
    'com.google.chrome.canary': 'Chrome Canary',
    'com.brave.browser': 'Brave-Browser',
    'com.microsoft.edgemac': 'Microsoft Edge',
    'com.microsoft.edgemac.beta': 'Microsoft Edge Beta',
    'com.microsoft.edgemac.dev': 'Microsoft Edge Dev',
    'com.microsoft.edgemac.canary': 'Microsoft Edge Canary',
    'company.thebrowser.browser': 'Arc',
    'company.thebrowser.dia': 'Dia',
    'ai.perplexity.comet': 'Comet',
}
_WINDOWS_PROFILES = {
    'chromehtml': 'Chrome',
    'chromiumhtm': 'Chromium',
    'msedgehtm': 'Edge',
    'bravehtml': 'Brave-Browser',
}
_WINDOWS_HTTPS = r'Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice'
_DEFAULT_BROWSER_TIMEOUT = 2


def default_profiles(profiles):
    """Narrow live profiles only when the system HTTPS handler identifies one."""
    if sys.platform == 'darwin':
        preferences = Path.home() / 'Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist'
        with preferences.open('rb') as source:
            handlers = plistlib.load(source).get('LSHandlers', [])
        handler = next((item.get('LSHandlerRoleAll', '') for item in handlers
                        if item.get('LSHandlerURLScheme') == 'https'), '')
        name = _MAC_PROFILES.get(handler.casefold())
    elif sys.platform == 'win32':
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, _WINDOWS_HTTPS) as key:
            handler = winreg.QueryValueEx(key, 'ProgId')[0]
        name = _WINDOWS_PROFILES.get(handler.partition('.')[0].casefold())
    else:
        desktop = subprocess.check_output(
            ['xdg-settings', 'get', 'default-web-browser'], text=True, timeout=_DEFAULT_BROWSER_TIMEOUT
        ).strip().removesuffix('.desktop')
        # Native and Flatpak installs can share a directory name. Match the
        # Flatpak application ID independently of its nested config layout.
        flatpak = Path.home() / '.var' / 'app'
        return [p for p in profiles
                if (p.relative_to(flatpak).parts[0] if p.is_relative_to(flatpak) else p.name) == desktop]

    return [p for p in profiles if (p.parent.name if p.name == 'User Data' else p.name) == name]


def discover_profiles():
    """Leave an ambiguous choice to the owner instead of guessing a signed-in account."""
    profiles = live_debug_dirs()
    if len(profiles) > 1:
        try:
            return default_profiles(profiles) or profiles
        except (OSError, ValueError, plistlib.InvalidFileException, subprocess.SubprocessError):
            # A missing desktop preference should not turn into a debugging prompt.
            pass
    return profiles


if __name__ == '__main__':
    print(json.dumps([str(profile) for profile in discover_profiles()]))
