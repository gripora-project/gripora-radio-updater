"""Translations of the updater's own text, shared with the web page (src/i18n.ts):
i18n/<code>.json holds one flat key -> text map per language, English is the base and the
fallback for a missing key. {name} in a text is replaced by a value."""
import json
import locale
import os
from pathlib import Path
import sys

_base = {}
_strings = {}
_current = "en"
languages = {"en": "English"}


def folder():
    bundled = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1])) / "dist" / "i18n"
    return bundled if bundled.is_dir() else Path(__file__).resolve().parents[1] / "i18n"


def settings_path():
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or Path.home())
        return base / "Gripora Radio Updater" / "settings.json"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Gripora Radio Updater" / "settings.json"
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "gripora-updater" / "settings.json"


def system_languages():
    """The operating system's language tags, most preferred first."""
    found = []
    if sys.platform == "win32":
        try:
            import ctypes
            found.append(locale.windows_locale.get(ctypes.windll.kernel32.GetUserDefaultUILanguage(), ""))
        except (AttributeError, OSError):
            pass
    if sys.platform == "darwin":
        # An app started from the Finder gets no LANG; macOS keeps the order in AppleLanguages.
        try:
            import subprocess
            output = subprocess.run(["defaults", "read", "-g", "AppleLanguages"], capture_output=True, text=True, timeout=5).stdout
            found += [part.strip().strip('",') for part in output.splitlines() if part.strip().strip('",()')]
        except (OSError, subprocess.SubprocessError):
            pass
    for name in ("LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"):
        found += [part for part in os.environ.get(name, "").split(":") if part]
    try:
        found.append(locale.getlocale()[0] or "")
    except ValueError:
        pass
    return [tag for tag in found if tag]


def pick(available, stored, preferred):
    """The stored choice, else the first system language there is a translation for, else English."""
    if stored in available:
        return stored
    names = {"german": "de", "english": "en"}
    for tag in preferred:
        code = tag.lower().replace("-", "_").split("_")[0].split(".")[0]
        code = names.get(code, code)
        if code in available:
            return code
    return "en"


def _read(name):
    return json.loads((folder() / name).read_text(encoding="utf-8"))


def setting(name):
    """A remembered choice from the settings file (language, radio-system tab); None if there is none."""
    try:
        return json.loads(settings_path().read_text(encoding="utf-8")).get(name)
    except (OSError, ValueError, AttributeError):
        return None


def store_setting(name, value):
    """Remember one choice, keeping the others in the settings file."""
    try:
        path = settings_path()
        try:
            values = json.loads(path.read_text(encoding="utf-8"))
            values = values if isinstance(values, dict) else {}
        except (OSError, ValueError):
            values = {}
        values[name] = value
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(values), encoding="utf-8")
    except OSError:
        pass


def stored_choice():
    return setting("language")


def load(code=None, remember=False):
    global _base, _strings, _current, languages
    try:
        languages = _read("languages.json")
        _base = _read("en.json")
    except (OSError, ValueError):
        languages, _base = {"en": "English"}, {}
    _current = code if code in languages else pick(list(languages), stored_choice(), system_languages())
    try:
        _strings = _base if _current == "en" else _read(_current + ".json")
    except (OSError, ValueError):
        _strings = _base
    if remember:
        store_setting("language", _current)
    return _current


def current():
    return _current


def t(key, **values):
    if not _base:
        load()
    text = _strings.get(key) or _base.get(key) or key
    for name, value in values.items():
        text = text.replace("{" + name + "}", str(value))
    return text


def phase(text):
    """A progress step from the install code, translated where a text exists for it."""
    key = "phase." + text
    translated = t(key)
    return text if translated == key else translated
