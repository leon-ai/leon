"""Select an existing browser without launching one or connecting to its tabs."""

import json
import os
import plistlib
import subprocess
import sys
from pathlib import Path

from browser_harness import daemon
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
_NATIVE_BRAVE = Path('BraveSoftware/Brave-Browser')


def default_profiles(profiles):
    """Narrow profiles only when the system HTTPS handler identifies one."""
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
        def desktop_id(profile):
            if profile.is_relative_to(flatpak):
                return profile.relative_to(flatpak).parts[0]
            return 'brave-browser' if profile.name == _NATIVE_BRAVE.name else profile.name

        return [p for p in profiles if desktop_id(p) == desktop]

    return [p for p in profiles if (p.parent.name if p.name == 'User Data' else p.name) == name]


def preferred_profiles(profiles):
    """Leave an ambiguous choice to the owner instead of guessing a signed-in account."""
    if len(profiles) > 1:
        try:
            return default_profiles(profiles) or profiles
        except (OSError, ValueError, plistlib.InvalidFileException, subprocess.SubprocessError):
            # A missing desktop preference should not turn into a debugging prompt.
            pass
    return profiles


def discover_profiles():
    """Only live endpoints can be used. Other profiles are hints for the permission prompt."""
    if sys.platform.startswith('linux'):
        # Browser Harness lists Flatpak Brave but omits the native Linux profile.
        native = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / _NATIVE_BRAVE
        if native not in daemon.PROFILES:
            daemon.PROFILES.append(native)

    live = preferred_profiles(live_debug_dirs())
    available = [] if live else preferred_profiles([
        profile for profile in daemon.PROFILES if (profile / 'Local State').is_file()
    ])
    return {'live': live, 'available': available}


if __name__ == '__main__':
    print(json.dumps(discover_profiles(), default=str))
