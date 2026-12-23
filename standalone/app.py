"""Gripora's portable Python desktop updater."""
from datetime import datetime
from pathlib import Path
import json
import os
import queue
import tempfile
import sys
import threading
import time
import webbrowser
import tkinter as tk
from tkinter import filedialog, messagebox, simpledialog, ttk

from core import (Cancelled, CardStore, Catalogue, Installer, MAX_ARCHIVE, SourceMissing, SpaceError, DEVELOPMENT_BUILDER, UNKNOWN_VERSION, LocalZipError, empty_hint, fetch, install_reason, preferred_release,
                  changelog_page, notes_for, release_page,
                  recognise, standing, ticked as tick_for, visible_releases, version_label as release_label)
import steps
import theme
from run_view import RunView
import detect
import ethos_usb
from card_fault import may_be_card_fault
from zip_cache import ZipCache
import update_check
import i18n
from i18n import t
import diagnostics
from diagnostics import debug
from development import (Branch, discover_languages, discover_version_entries, download_and_build,
                         examine_local_zip, version_entry)
from development_ui import (DevelopmentDialog, cached_development_zip, confirm_translation_warnings,
                            drop_development_zip, install_kept)


def catalogue_path():
    root = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))
    return root / "dist" / "catalog.json"


def version_label(path=None):
    """The label written by the build (npm run build): X.Y.Z on a release, X.Y.Z+commit otherwise."""
    path = path or catalogue_path().with_name("version.json")
    try:
        return json.loads(path.read_text(encoding="utf-8"))["label"]
    except (OSError, ValueError, KeyError, TypeError):
        return "(version unknown, run npm run build)"


SYSTEMS = ("EdgeTX", "Ethos")  # the tabs, in alphabetical order
SOURCES = ("download", "local")  # below them, where the package comes from; Download first

# One-off steps whose duration says nothing.
UNTIMED = ("Unchanged files", "Installation complete")
# Steps whose count says nothing; the same list as the web page's.
UNCOUNTED = ("Checking allocation", "Checking the card")


def read_zip(path):
    with open(path, "rb") as handle:
        data = handle.read(MAX_ARCHIVE + 1)
    if len(data) > MAX_ARCHIVE:
        raise ValueError("ZIP exceeds its allowed size.")
    return data


def open_github(url):
    """Open one of the pages the updater derives itself (release page, changelog); nothing else."""
    if isinstance(url, str) and url.startswith("https://github.com/gripora-project/"):
        webbrowser.open(url)
        return True
    return False


class NotesView:
    """The release notes of one release, collapsed, as read-only plain text (the web page's
    details.release-notes). The body is inserted as text: markup in it is shown as written."""
    def __init__(self, app, parent, style="Row.TFrame"):
        self.app = app
        self.open = False
        self.links = {}
        self.shown = ""
        # One release-notes panel open at a time, so the window never pushes its install button
        # out of view (the web page's details elements share one name for the same).
        app.notes_views = getattr(app, "notes_views", [])
        app.notes_views.append(self)
        self.outer = ttk.Frame(parent, style=style)
        self.toggle = ttk.Button(self.outer, text="▸ " + t("notes.title"), style="Link.TButton", command=self.flip)
        self.toggle.pack(anchor="w")
        self.body = ttk.Frame(self.outer, style=style)
        self.text = tk.Text(self.body, height=6, wrap="word", relief="solid", borderwidth=1, font="TkFixedFont",
                            background=theme.SUNKEN, foreground=theme.TEXT, highlightthickness=0)
        scroll = ttk.Scrollbar(self.body, orient="vertical", command=self.text.yview)
        self.text.configure(yscrollcommand=scroll.set, state="disabled")
        self.text.grid(row=0, column=0, sticky="nsew")
        scroll.grid(row=0, column=1, sticky="ns")
        self.body.columnconfigure(0, weight=1)
        self.link_row = ttk.Frame(self.body, style=style)
        self.link_row.grid(row=1, column=0, columnspan=2, sticky="w", pady=(3, 0))
        self.release_link = ttk.Button(self.link_row, text=t("notes.releasePage"), style="Link.TButton",
                                       command=lambda: open_github(self.links.get("release")))
        self.changelog_link = ttk.Button(self.link_row, text=t("notes.changelog"), style="Link.TButton",
                                         command=lambda: open_github(self.links.get("changelog")))

    def flip(self):
        if not self.open:
            for other in self.app.notes_views:
                if other is not self and other.open:
                    other.flip()
        self.open = not self.open
        self.toggle.configure(text=("▾ " if self.open else "▸ ") + t("notes.title"))
        if self.open:
            self.body.pack(fill="x", pady=(3, 0))
            debug(self.shown)
        else:
            self.body.pack_forget()

    def content(self):
        return self.text.get("1.0", "end-1c")

    def show(self, policy, tag=None, development=None):
        """The notes of `policy`'s release `tag`; a development build names what it is built from."""
        if development is not None:
            text = t("notes.development", entry=development)
            self.shown = f"Release notes {policy['id']}: development build {development}"
        else:
            state, body = notes_for(self.app.catalog.notes, policy["id"], tag) if tag else ("missing", "")
            text = body if state == "notes" else t("notes.empty" if state == "empty" else "notes.unavailable")
            self.shown = f"Release notes {policy['id']} {tag}: " + {"notes": f"{len(body)} characters", "empty": "none published",
                                                                   "missing": "not in the catalogue"}[state]
        self.text.configure(state="normal")
        self.text.delete("1.0", "end")
        self.text.insert("1.0", text)
        self.text.configure(state="disabled")
        self.links = {"release": release_page(policy, tag) if tag and development is None else None,
                      "changelog": changelog_page(policy)}
        self.release_link.pack_forget()
        self.changelog_link.pack_forget()
        if self.links["release"]:
            self.release_link.pack(side="left", padx=(0, 10))
        self.changelog_link.pack(side="left")


class PackageRow:
    """One package, laid out like the web page's package card."""
    def __init__(self, app, parent, index, policy, changed):
        self.app = app
        self.policy = policy
        self.releases = []
        self.visible = []
        self.groups = {}
        self.words = {"candidate": t("packages.candidate"), "snapshot": t("packages.snapshot")}
        self.language_codes = {}
        self.checked = tk.BooleanVar()
        self.tick = None  # the tick the pilot set or took away, with what it was given for (core.ticked)
        self.picked_file = None  # the version and language chosen by hand; stays until another card is chosen
        self.on_card = None  # the version and language on the card, with its standing in self.state
        self.state = "none"
        # Development builds offered in the Version list (desktop only): label -> Branch.
        self.development = {}
        self.previous_development = None  # the one chosen by hand
        self.development_language = None  # the language chosen for a development build
        self.chosen_language = None  # the language chosen by hand since the card was chosen
        self.installed_language = None
        self.status = tk.StringVar(value=policy["system"])
        self.hint = tk.StringVar()
        self.metadata = tk.StringVar()
        self.border = tk.Frame(parent, background=theme.LINE)
        self.border.grid(row=index, column=0, sticky="ew", pady=4)
        self.frame = ttk.Frame(self.border, style="Row.TFrame", padding=(12, 9))
        self.frame.pack(fill="x", padx=1, pady=1)
        self.frame.columnconfigure(0, weight=1)
        self.frame.columnconfigure(1, weight=1)
        self.check = ttk.Checkbutton(self.frame, text=policy["name"], variable=self.checked,
                                     command=self.ticked, style="Package.TCheckbutton")
        self.check.grid(row=0, column=0, sticky="w")
        self.status_label = ttk.Label(self.frame, textvariable=self.status, style="Muted.TLabel")
        self.status_label.grid(row=0, column=1, sticky="e")
        # A word on the installed version, where the status line needs one.
        self.note = tk.StringVar()
        self.note_label = ttk.Label(self.frame, textvariable=self.note, style="Muted.TLabel", wraplength=480, justify="left")
        self.hint_label = ttk.Label(self.frame, textvariable=self.hint, style="Muted.TLabel", wraplength=480)
        self.versions, self.languages = [ttk.Combobox(self.frame, state="readonly", width=26) for _ in range(2)]
        self.version_label = ttk.Label(self.frame, text=t("packages.version"), style="Panel.TLabel")
        self.language_label = ttk.Label(self.frame, text=t("packages.language"), style="Panel.TLabel")
        self.versions.bind("<<ComboboxSelected>>", lambda _event: (self.change_version(), self.chosen_by_hand()))
        self.languages.bind("<<ComboboxSelected>>", lambda _event: (self.language_chosen(), self.chosen_by_hand()))
        self.footer = ttk.Frame(self.frame, style="Row.TFrame")
        ttk.Label(self.footer, textvariable=self.metadata, style="Muted.TLabel").pack(side="left")
        self.download = ttk.Button(self.footer, text=t("packages.download"), command=lambda: app.save_zip(self))
        self.download.pack(side="right")
        self.notes = NotesView(app, self.frame)
        self.changed = changed

    def ticked(self):
        self.tick = {"on": self.checked.get(), "given": self.shown(meant=True)}
        self.changed()

    def chosen_by_hand(self):
        """A version, a development build or a language the pilot chose is meant to be installed: it
        stays chosen, and ticks the package once a card is chosen. Nothing else does; the tick can be
        taken away again."""
        release = self.selected()
        self.picked_file = release["file"] if release else None
        self.previous_development = self.selected_branch()
        if self.app.compatible(self.policy["id"]):
            self.checked.set(True)
            self.ticked()

    def shown(self, meant=False):
        """What the row shows, for core.ticked(). While the languages of a development build are looked up
        there is none; `meant`: the one it will take if the build has it."""
        branch, language = self.selected_branch(), self.language_codes.get(self.languages.get(), self.languages.get())
        if branch is not None:
            wanted = self.development_language or self.chosen_language or self.installed_language or ""
            return {"id": branch.name, "language": language or (wanted if meant else ""), "development": True}
        release = self.selected()
        return {"id": release["tag"] if release else "", "language": language, "development": False}

    def settle_tick(self):
        checked, kept = tick_for(self.on_card is not None, self.state, self.shown(), self.tick)
        self.checked.set(checked)
        if not kept:
            self.tick = None

    def forget(self):
        """A new card, or nothing offered any more: the choice goes back to the rule, as on the web page."""
        self.picked_file = None
        self.previous_development = None
        self.development_language = self.chosen_language = None
        self.tick = None
        self.versions.set("")
        self.languages.set("")

    def load(self, releases, installed, compatible, include_test):
        self.installed_language = installed[1] if installed else None
        kept = self.previous_development
        self.releases = [release for release in releases if release["packageId"] == self.policy["id"]]
        self.visible = visible_releases(self.releases, include_test)
        # Only the open tab's packages; a card of the other radio system hides the package, as the web page does.
        if self.app.store is not None and self.app.info and self.app.info["system"] != "unknown" and not compatible:
            self.border.grid_remove()
            self.checked.set(False)
            return
        if not self.on_tab():
            self.border.grid_remove()  # the tick stays for when its tab is open again
            return
        self.border.grid()
        self.on_card = {"version": installed[0], "language": installed[1],
                        "uncertain": self.policy["id"] in (self.app.info or {}).get("uncertain", ())} if installed else None
        for widget in (self.hint_label, self.version_label, self.language_label, self.versions, self.languages, self.footer,
                       self.notes.outer):
            widget.grid_remove()
        # While test versions are shown: master and the official branches, after the releases.
        # They are built from source on this computer when installed.
        entries = self.app.development.get(self.policy["id"], []) if include_test else []
        self.development = {version_entry(branch, date): branch for branch, date in entries}
        found = standing(self.visible, self.on_card)
        if self.on_card and not self.visible and self.development:
            found = ("incomparable", None, None, None)  # only development builds are offered
        self.state = found[0]
        self.show_standing(installed, found, compatible)
        if not self.visible and not self.development:
            self.hint.set(t(empty_hint(self.releases, include_test)))
            self.hint_label.grid(row=2, column=0, columnspan=2, sticky="w", pady=(4, 0))
            self.forget()
            self.checked.set(False)
            self.changed()
            return
        self.version_label.grid(row=2, column=0, sticky="w", pady=(6, 0))
        self.language_label.grid(row=2, column=1, sticky="w", pady=(6, 0), padx=(8, 0))
        self.versions.grid(row=3, column=0, sticky="ew")
        self.languages.grid(row=3, column=1, sticky="ew", padx=(8, 0))
        self.footer.grid(row=4, column=0, columnspan=2, sticky="ew", pady=(7, 0))
        self.notes.outer.grid(row=5, column=0, columnspan=2, sticky="ew", pady=(4, 0))
        self.groups = {}
        for release in self.visible:
            self.groups.setdefault(release["tag"], []).append(release)
        self.labels = {release_label(entries[0], self.words): tag for tag, entries in self.groups.items()}
        self.versions["values"] = tuple(self.labels) + tuple(self.development)
        preferred = preferred_release(self.visible, self.on_card, self.picked_file, self.remembered_languages().get(self.policy["id"]))
        # A development build stays chosen while it is offered (the same commit, or the same branch).
        branch = next((label for label, row in self.development.items() if kept and row.name == kept.name), None)
        self.versions.set(branch or (release_label(preferred, self.words) if preferred else next(iter(self.development))))
        if branch or not preferred or preferred["file"] != self.picked_file:
            self.picked_file = None
        if not branch:
            self.previous_development = None
        self.change_version(preferred["language"] if preferred else None)

    def show_standing(self, installed, found, compatible):
        """What the row says about the version on the card, as the web page's showStanding: the status
        beside the name, and below it a sentence where that needs a word."""
        state, target, elsewhere, test = found
        label = lambda release: release_label(release, self.words)
        self.status_label.configure(style="Update.TLabel" if state == "update" else "Muted.TLabel")
        notes = []
        if not installed:
            self.status.set(t("packages.notInstalled") if compatible else self.policy["system"])
        else:
            version, language = installed[0], installed[1] or ""
            if state == "update":
                self.status.set(t("packages.updateAvailable", installed=version, version=label(target)))
            elif state == "current":
                self.status.set(t("packages.upToDate", version=version))
            else:
                self.status.set(t("packages.notReadable") if version in (None, "", UNKNOWN_VERSION) else t("packages.installed", version=version))
            if state == "newer":
                notes.append(t("packages.noteNewer"))
            if state == "incomparable":
                notes.append(t("packages.noteIncomparable"))
            if state == "uncertain":
                notes.append(t("packages.noteUncertain"))
            if state == "language":
                notes.append(t("packages.noteLanguage", version=label(elsewhere), language=language))
            elif elsewhere:
                notes.append(t("packages.noteElsewhere", version=label(elsewhere), language=language))
            if test:
                notes.append(t("packages.noteTest", version=label(test)))
        self.note.set(" ".join(notes))
        if notes:
            self.note_label.grid(row=1, column=0, columnspan=2, sticky="w", pady=(4, 0))
        else:
            self.note_label.grid_remove()

    def development_languages(self, branch):
        """The languages the commit provides, as the Master / Branches dialog finds them; None while
        they are being looked up."""
        return self.app.development_languages(self.policy["id"], branch)

    def change_version(self, language=None):
        branch = self.selected_branch()
        if branch is not None:
            rows = [{"language": lang} for lang in (self.development_languages(branch) or ())]
        else:
            rows = self.groups.get(self.labels.get(self.versions.get()), [])
        languages = tuple(dict.fromkeys(r["language"] for r in rows))
        current = self.language_codes.get(self.languages.get(), self.languages.get())
        # A development build keeps the language chosen for it; else the one chosen by hand, the card's and
        # the one remembered come before the release's, which may not have had them.
        order = (self.development_language, self.chosen_language, self.installed_language,
                 self.remembered_languages().get(self.policy["id"]), current, language) if branch is not None else (language, current)
        chosen = next((lang for lang in order + ("en", "all") if lang in languages), languages[0] if languages else "")
        everything = t("packages.languageAll")
        self.language_codes = {(everything if lang == "all" else lang): lang for lang in languages}
        self.languages["values"] = tuple(self.language_codes)
        self.languages.set(everything if chosen == "all" else chosen)
        self.change_language()

    def language_chosen(self):
        """The pilot chose a language by hand: remembered for this package (the web page: updater.packageLanguages)."""
        self.chosen_language = self.language_codes.get(self.languages.get(), self.languages.get())
        if self.selected_branch() is not None:
            self.development_language = self.chosen_language
        self.change_language()
        i18n.store_setting("packageLanguages", {**self.remembered_languages(), self.policy["id"]: self.chosen_language})

    @staticmethod
    def remembered_languages():
        stored = i18n.setting("packageLanguages")
        return stored if isinstance(stored, dict) else {}

    def change_language(self):
        release = self.selected()
        if self.selected_branch() is not None:
            languages = self.development_languages(self.selected_branch())
            failed = self.app.language_lists.get((self.policy["id"], self.selected_branch().commit)) == "failed"
            self.metadata.set(t("packages.developmentBuild") if languages is not None else
                              t("development.languagesUnavailable") if failed else t("development.loadingLanguages"))
            self.notes.show(self.policy, development=self.versions.get())
        elif release:
            self.notes.show(self.policy, release["tag"])
            size = f"{release['size'] / (1024 * 1024):.1f} MiB"
            self.metadata.set(size + ("" if release["channel"] == "release" else " | " + t("packages.testVersion")))
        self.settle_tick()
        self.changed()

    def on_tab(self):
        """Only the open tab's packages are shown and installed."""
        return self.policy["system"] == self.app.system_tab.get()

    def selected_branch(self):
        """The development branch chosen in the Version list, else None."""
        return self.development.get(self.versions.get())

    def selected_development(self):
        """(branch, language) of a chosen development build whose language is known, else None."""
        branch = self.selected_branch()
        languages = self.development_languages(branch) if branch else None
        language = self.language_codes.get(self.languages.get(), self.languages.get())
        return (branch, language) if languages and language in languages else None

    def selected(self):
        if self.selected_branch() is not None:
            return None
        tag = getattr(self, "labels", {}).get(self.versions.get())
        language = self.language_codes.get(self.languages.get(), self.languages.get())
        return next((r for r in self.visible if r["tag"] == tag and r["language"] == language), None)

    def enable(self, enabled, downloadable):
        self.check.configure(state="normal" if enabled and (self.visible or self.development) else "disabled")
        for field in (self.versions, self.languages):
            field.configure(state="readonly" if enabled else "disabled")
        self.download.configure(state="normal" if downloadable else "disabled")


class App:
    def __init__(self, root, catalog, first=True):
        self.root, self.catalog = root, catalog
        self.notes_views = []
        self.store = None
        self.info = None
        self.pending = None
        self.busy = False
        self.stop = None  # the Cancel of the running action on the card, if it has one
        self.prepared = None  # the Installer made last
        self.running = None  # the Installer of the running action, if it has one
        self.closing = self.asking = False  # the pilot chose to close during an installation; is being asked
        # Kept when the window is rebuilt in another language: background lookups still report here.
        self.events = getattr(self, "events", None) or queue.Queue()
        # Step lines from any thread reach the activity log through the event queue.
        diagnostics.set_sink(lambda message: self.events.put(("log", message)))
        self.last_phase = ""
        self.development_dialog = None
        # Development builds in the Version lists; kept when the window is rebuilt in another language.
        self.development = getattr(self, "development", {})
        self.development_requested = getattr(self, "development_requested", False)
        self.language_lists = getattr(self, "language_lists", {})
        root.title(t("app.title") + " " + version_label())
        root.geometry("1100x880")
        root.minsize(900, 700)
        root.protocol("WM_DELETE_WINDOW", self.close)
        if sys.platform == "darwin":
            root.createcommand("::tk::mac::Quit", self.close)  # Cmd-Q and Quit in the menu
        family = theme.apply(root)
        # Header bar: the same wordmark, subtitle and refresh action as the web page.
        header = ttk.Frame(root, style="Header.TFrame", padding=(22, 12))
        header.pack(fill="x")
        icon = catalogue_path().with_name("images") / "favicon-192.png"
        if icon.is_file():
            self.icon = tk.PhotoImage(file=str(icon))
            root.iconphoto(True, self.icon)
            self.mark = self.icon.subsample(6)
            ttk.Label(header, image=self.mark, style="Wordmark.TLabel").pack(side="left")
        else:
            ttk.Label(header, text="RF", style="Mark.TLabel").pack(side="left")
        ttk.Label(header, text="Gripora", style="Wordmark.TLabel").pack(side="left", padx=(9, 14))
        tk.Frame(header, background=theme.CHROME_BORDER, width=1, height=20).pack(side="left", padx=(0, 14))
        ttk.Label(header, text=t("header.subtitle"), style="Subtitle.TLabel").pack(side="left")
        self.refresh_button = ttk.Button(header, text=t("header.refresh"), command=self.refresh, style="Chrome.TButton")
        # Language of the updater itself: the system's at first, then the pilot's choice.
        self.language = ttk.Combobox(header, values=list(i18n.languages.values()), state="readonly", width=9)
        self.language.set(i18n.languages.get(i18n.current(), "English"))
        self.language.bind("<<ComboboxSelected>>", lambda _event: self.change_language())
        self.refresh_button.pack(side="right")
        self.language.pack(side="right", padx=(8, 0))
        # The desktop app's extra: official branches built from source.
        self.development_button = ttk.Button(header, text=t("header.development"), command=self.open_development, style="Chrome.TButton")
        self.development_button.pack(side="right", padx=8)
        # The activity log and the footer stay at the bottom; the page above them scrolls when the
        # window is too short, so the log is never pushed out of sight.
        bottom = ttk.Frame(root, padding=(22, 0, 22, 0))
        bottom.pack(side="bottom", fill="x")
        # Above the scrolling page and fixed: the intro, the tab rows and right below them the status
        # of the running action with its progress and Cancel, as on the web page.
        top = ttk.Frame(root, padding=(22, 16, 22, 0))
        top.pack(fill="x")
        area, page_holder = theme.scrollable(root)
        area.pack(fill="both", expand=True)
        page = ttk.Frame(page_holder, padding=(22, 0, 22, 8))
        page.pack(fill="both", expand=True)
        self.intro = ttk.Frame(top)
        self.intro.pack(fill="x")
        ttk.Label(self.intro, text=t("intro.title"), style="Intro.TLabel").pack(anchor="w")
        ttk.Label(self.intro, text=t("intro.text"),
                  style="PageMuted.TLabel").pack(anchor="w", pady=(0, 12))
        self.top_first = ttk.Frame(top)  # keeps the place of the intro
        self.top_first.pack()
        # Filled by the start-up check when a newer updater is published.
        self.update_notice = ttk.Label(top, style="Notice.TLabel", cursor="hand2")
        self.update_url = None
        self.update_notice.bind("<Button-1>", lambda _event: self.update_url and webbrowser.open(self.update_url))
        # One tab per radio system, in alphabetical order and alike, so neither brand comes first by
        # design: the recognised card's, else the last one chosen, else EdgeTX as the first. The
        # same rule as the web page.
        stored = i18n.setting("systemTab")
        self.system_tab = tk.StringVar(value=getattr(self, "kept_tab", None) or (stored if stored in SYSTEMS else SYSTEMS[0]))
        self.shown_tab = self.system_tab.get()
        self.tab_buttons = self.tab_row(top, {system: system for system in SYSTEMS}, self.system_tab,
                                        lambda: self.choose_tab(self.system_tab.get()))
        # Below them, where the package comes from: the published releases or a ZIP the pilot has.
        # Download first; the choice is kept per system tab. The same rule as the web page.
        stored = i18n.setting("sourceTabs")
        stored = stored if isinstance(stored, dict) else {}
        self.source_tabs = getattr(self, "kept_sources", None) or {
            system: "local" if stored.get(system) == "local" else "download" for system in SYSTEMS}
        self.source_tab = tk.StringVar(value=self.source_tabs[self.system_tab.get()])
        self.source_buttons = self.tab_row(top, {"download": t("source.download"), "local": t("source.local")},
                                           self.source_tab, lambda: self.choose_source(self.source_tab.get()))
        self.first_tab_row = self.tab_buttons[SYSTEMS[0]].master
        # The status of the running action, its progress and Cancel (shown while an installation runs).
        _, action = theme.panel(top, fill="x", pady=(0, 10))
        action.configure(padding=(14, 8))
        line = ttk.Frame(action, style="Panel.TFrame")
        line.pack(fill="x")
        self.status = tk.StringVar(value=t("status.ready"))
        self.stop_button = ttk.Button(line, text=t("action.cancel"), command=self.stop_action)
        self.status_label = ttk.Label(line, textvariable=self.status, style="Panel.TLabel", wraplength=900)
        self.status_label.grid(row=0, column=0, sticky="ew", pady=(0, 4))
        line.columnconfigure(0, weight=1)  # a long status gives way; Cancel keeps its own column
        self.progress = ttk.Progressbar(action, mode="determinate")
        self.progress.pack(fill="x")
        # The steps of a running installation take the place of the status line and the bar (run_view.py);
        # kept, with what came out of it, when the window is rebuilt in another language.
        self.run_head = ttk.Frame(line, style="Panel.TFrame")
        self.run_box = ttk.Frame(action, style="Panel.TFrame")
        self.view = getattr(self, "view", None) or RunView(self.show_run, self.short_window)
        action.bind("<Configure>", lambda event: self.status_label.configure(wraplength=max(300, event.width - 40)))
        self.view.attach(self.run_head, self.run_box)
        self.root.bind("<Configure>", lambda event: self.view.resized() if event.widget is self.root else None)
        layout = ttk.Frame(page)
        layout.pack(fill="x")
        self.page_layout = layout
        layout.columnconfigure(0, weight=4, uniform="columns")
        layout.columnconfigure(1, weight=8, uniform="columns")
        # Radio card panel.
        card_outer, card = theme.panel(layout)
        card_outer.grid(row=0, column=0, sticky="nsew", padx=(0, 12))
        ttk.Label(card, text=t("card.title"), style="Title.TLabel").pack(anchor="w")
        theme.divider(card)
        state = ttk.Frame(card, style="Panel.TFrame")
        state.pack(fill="x", pady=(10, 4))
        self.card_dot = tk.Canvas(state, width=11, height=11, background=theme.SURFACE, highlightthickness=0)
        self.dot = self.card_dot.create_oval(1, 1, 10, 10, fill=theme.IDLE, outline="")
        self.card_dot.pack(side="left", padx=(0, 7))
        self.card_name = tk.StringVar(value=t("card.none"))
        ttk.Label(state, textvariable=self.card_name, style="Strong.TLabel", wraplength=230).pack(side="left")
        self.card_label = tk.StringVar(value=t("card.hint.none"))
        self.card_label_widget = ttk.Label(card, textvariable=self.card_label, style="Muted.TLabel", wraplength=250)
        self.card_label_widget.pack(anchor="w", fill="x")
        # Step 1 for Ethos (on the Ethos tab): storage mode; then the drive (the web page's order too).
        self.switch_ethos = ttk.Button(card, text=t("card.step1"), command=self.switch_ethos_storage)
        # Cards found on this computer, as the EdgeTX suite updater lists them; only recognised
        # radio cards are offered, and one is chosen by itself only when it is the only one.
        found = ttk.Frame(card, style="Panel.TFrame")
        found.pack(fill="x", pady=(12, 0))
        self.found_frame = found
        # In the desktop app the list is the second step; the button below is only the way to a
        # folder the search did not find. On the web page the button is the step itself.
        self.found_label = ttk.Label(found, style="Panel.TLabel", wraplength=300)
        self.found_label.pack(anchor="w")
        self.show_steps()
        found_row = ttk.Frame(found, style="Panel.TFrame")
        found_row.pack(fill="x", pady=(3, 0))
        self.found = ttk.Combobox(found_row, state="readonly")
        self.found.pack(side="left", fill="x", expand=True)
        self.found.bind("<<ComboboxSelected>>", lambda _event: self.choose_found())
        self.scan_button = ttk.Button(found_row, text="\u27f3", width=3, command=self.scan)
        self.scan_button.pack(side="left", padx=(6, 0))
        self.found_paths = {}
        self.found_cards = []
        self.usb_hint = tk.StringVar()
        ttk.Label(found, textvariable=self.usb_hint, style="Muted.TLabel", wraplength=300).pack(anchor="w", pady=(4, 0))
        self.choose = ttk.Button(card, text=t("card.otherFolder"), command=self.choose_card)
        self.choose.pack(fill="x", pady=(10, 0))
        self.recovery = ttk.Frame(card, style="Panel.TFrame")
        ttk.Label(self.recovery, text=t("recovery.title"), style="Strong.TLabel").pack(anchor="w", pady=(12, 2))
        self.recovery_detail = tk.StringVar()
        ttk.Label(self.recovery, textvariable=self.recovery_detail, style="Muted.TLabel", wraplength=250).pack(anchor="w")
        self.resume_button = ttk.Button(self.recovery, text=t("recovery.resume"), command=lambda: self.resume(False), style="Primary.TButton")
        self.resume_button.pack(fill="x", pady=(8, 0))
        self.repair_button = ttk.Button(self.recovery, text=t("recovery.repair"), command=lambda: self.resume(True))
        self.repair_button.pack(fill="x", pady=(5, 0))
        self.cancel_button = ttk.Button(self.recovery, text=t("recovery.cancel"), command=self.cancel)
        self.cancel_button.pack(fill="x", pady=(5, 0))
        # Software packages panel.
        packages_outer, packages = theme.panel(layout)
        packages_outer.grid(row=0, column=1, sticky="nsew")
        head = ttk.Frame(packages, style="Panel.TFrame")
        head.pack(fill="x")
        ttk.Label(head, text=t("packages.title"), style="Title.TLabel").pack(side="left")
        self.source = tk.StringVar(value=self.source_text())
        ttk.Label(head, textvariable=self.source, style="Muted.TLabel").pack(side="right")
        theme.divider(packages)
        # A card of the other system while this tab is open: say where its packages are.
        self.other_card = tk.StringVar()
        self.other_card_label = ttk.Label(packages, textvariable=self.other_card, style="Muted.TLabel", wraplength=560)
        # The two source panels, one shown at a time (the web page's #source-download, #source-local).
        self.source_body = ttk.Frame(packages, style="Panel.TFrame")
        self.source_body.pack(fill="x")
        self.download = ttk.Frame(self.source_body, style="Panel.TFrame")
        # Remembered in the settings file (the web page: updater.includeTest).
        self.include_test = tk.BooleanVar(value=i18n.setting("includeTest") is True)
        self.test_toggle = ttk.Checkbutton(self.download, text=t("packages.includeTest"),
                                           variable=self.include_test, command=self.toggle_test)
        self.test_toggle.pack(anchor="w", pady=(8, 2))
        group = ttk.Frame(self.download, style="Panel.TFrame")
        group.pack(fill="x")
        self.package_group = group
        group.columnconfigure(0, weight=1)
        self.rows = []
        for i, policy in enumerate(catalog.policies.values()):
            self.rows.append(PackageRow(self, group, i, policy, self.availability))
        actions = ttk.Frame(self.download, style="Panel.TFrame")
        actions.pack(fill="x", pady=(8, 0))
        self.install_button = ttk.Button(actions, text=t("packages.install"), command=self.install, style="Primary.TButton")
        self.install_button.pack(side="right")
        # Why the install button is grey, beside it (the web page's install-reason).
        self.install_reason = ttk.Label(actions, style="Muted.TLabel", wraplength=330, justify="right")
        self.install_reason.pack(side="right", padx=(8, 10))
        self.clear_button = ttk.Button(actions, text=t("packages.clearCache"), command=self.clear_cache)
        self.clear_button.pack(side="left")
        # Install from a local ZIP.
        self.local = ttk.Frame(self.source_body, style="Panel.TFrame")
        ttk.Label(self.local, text=t("local.text"), style="Muted.TLabel", wraplength=560, justify="left").pack(anchor="w", pady=(8, 0))
        local_row = ttk.Frame(self.local, style="Panel.TFrame")
        local_row.pack(fill="x", pady=(6, 0))
        self.local_button = ttk.Button(local_row, text=t("local.install"), command=self.install_local, style="Primary.TButton")
        self.local_button.pack(side="right")
        # What was found in the chosen ZIP, read-only, the same lines as the web page shows.
        self.local_found = tk.StringVar(value="")
        self.local_found_label = ttk.Label(self.local, textvariable=self.local_found, style="Muted.TLabel", wraplength=560, justify="left")
        self.local_found_label.pack(anchor="w", pady=(6, 0))
        self.local_notes = NotesView(self, self.local, style="Panel.TFrame")  # a published release's notes
        self.show_source()
        # The activity log; the status itself is below the tabs, and the page gets the room.
        status_outer, status = theme.panel(bottom, fill="x", pady=(4, 0))
        # Closed until the pilot opens it or something goes wrong, as on the web page.
        self.log_toggle = ttk.Button(status, style="Link.TButton", command=lambda: self.open_log(not self.log_open))
        self.log_toggle.pack(anchor="w")
        self.log_body = ttk.Frame(status, style="Panel.TFrame")
        self.open_log(getattr(self, "log_open", False))
        self.log = tk.Text(self.log_body, height=4, state="disabled", wrap="word", background=theme.SUNKEN, foreground=theme.TEXT,
                           relief="flat", highlightthickness=1, highlightbackground=theme.LINE, font=("Consolas", 9) if sys.platform == "win32" else ("Menlo", 10) if sys.platform == "darwin" else ("DejaVu Sans Mono", 9))
        # Packed from the bottom first, so a short window shrinks the log and never hides the button.
        # The debug log, off by default and remembered in the settings file (the web page: updater.debugLog).
        self.debug_log = tk.BooleanVar(value=i18n.setting("debugLog") is True)
        diagnostics.set_verbose(self.debug_log.get())
        self.debug_toggle = ttk.Checkbutton(self.log_body, text=t("status.debugLog"), variable=self.debug_log, command=self.toggle_debug)
        self.debug_toggle.pack(side="bottom", anchor="w", pady=(4, 0))
        ttk.Button(self.log_body, text=t("status.saveLog"), command=self.save_log).pack(side="bottom", anchor="w", pady=(6, 0))
        self.log.pack(fill="both", expand=True)
        ttk.Label(bottom, text=t("app.title") + " " + version_label(), style="PageMuted.TLabel").pack(pady=(4, 8))
        self.render()
        if first:
            root.after(100, self.poll)
            root.after(200, self.refresh)
            root.after(400, self.check_for_update)
            root.after(300, lambda: self.scan(choose_single=True))
            if self.include_test.get():
                self.discover_development()
        elif getattr(self, "newer", None):
            self.show_update(self.newer)

    def tab_row(self, parent, labels, variable, command):
        """One row of tabs alike, for the radio systems and for the package source: the web page's
        markRow and wireRow. Returns the buttons by value."""
        row = ttk.Frame(parent)
        row.pack(fill="x", pady=(0, 10))
        buttons = {}
        for column, (value, label) in enumerate(labels.items()):
            row.columnconfigure(column, weight=1, uniform="tabs")
            button = ttk.Radiobutton(row, text=label, value=value, variable=variable, command=command, style="Tab.Toolbutton")
            button.grid(row=0, column=column, sticky="ew", padx=(0, 6) if column == 0 else (6, 0))
            # Keyboard as on the web page (the WAI-ARIA tabs pattern): Tab reaches the tabs, the
            # arrows and Home/End move between them, Enter or Space opens the focused one.
            button.configure(takefocus=True)
            for key in ("<Return>", "<KP_Enter>", "<space>"):
                button.bind(key, lambda _event, button=button: (button.invoke(), "break")[1])
            for key, step in (("<Right>", 1), ("<Left>", -1), ("<Home>", "first"), ("<End>", "last")):
                button.bind(key, lambda _event, here=column, step=step, buttons=buttons: (self.focus_tab(here, step, buttons), "break")[1])
            buttons[value] = button
        return buttons

    def focus_tab(self, here, step, buttons=None):
        buttons = list((self.tab_buttons if buttons is None else buttons).values())
        target = 0 if step == "first" else len(buttons) - 1 if step == "last" else (here + step) % len(buttons)
        buttons[target].focus_set()

    def choose_source(self, source):
        """Show the published releases or the local-ZIP form on the open system tab, and remember it."""
        self.source_tabs[self.system_tab.get()] = source
        i18n.store_setting("sourceTabs", dict(self.source_tabs))
        self.show_source()

    def show_source(self):
        source = self.source_tabs[self.system_tab.get()]
        self.source_tab.set(source)
        shown, hidden = (self.local, self.download) if source == "local" else (self.download, self.local)
        hidden.pack_forget()
        shown.pack(fill="x")

    def show_steps(self):
        """The Ethos storage-mode step belongs to the Ethos tab only."""
        steps = ethos_usb.available() and self.system_tab.get() == "Ethos"
        if steps:
            self.switch_ethos.pack(fill="x", pady=(12, 0), before=self.found_frame)
        else:
            self.switch_ethos.pack_forget()
        self.found_label.configure(text=t("card.step2found") if steps else t("card.found"))

    def choose_tab(self, system, by_card=False):
        """Show one system's steps and packages; `by_card` when a recognised card chose it."""
        changed = system != getattr(self, "shown_tab", None)
        self.system_tab.set(system)
        self.shown_tab = system
        i18n.store_setting("systemTab", system)
        if by_card and changed:
            self.log_line(t("tabs.switched", system=system))
        elif changed and self.info is not None and self.info["system"] in SYSTEMS and self.info["system"] != system:
            # Once per switch by the pilot, not on a re-render: the card does not belong to this tab.
            self.log_line(t("tabs.manual", system=system, card=self.info["system"]))
        self.show_steps()
        if changed and hasattr(self, "local_found"):
            self.show_local_found()  # what was found in a local ZIP was checked against the other tab
        if hasattr(self, "download"):
            self.show_source()
        self.render()

    def toggle_test(self):
        i18n.store_setting("includeTest", self.include_test.get())
        if self.include_test.get():
            self.discover_development()
        self.render()

    def discover_development(self, again=False):
        """Look up master and the official branches of every package off the UI thread, once,
        when test versions are first shown. It never makes the app busy; a package GitHub does not
        answer for is logged and simply offers no development builds."""
        if self.development_requested and not again:
            return
        self.development_requested = True
        packages, events = list(self.catalog.policies), self.events

        # The thread holds the queue, not the window: Tk objects must never be freed off the UI thread.
        def run():
            for package in packages:
                try:
                    events.put(("development", (package, discover_version_entries(package), None)))
                except Exception as error:
                    events.put(("development", (package, [], str(error))))
        threading.Thread(target=run, daemon=True).start()

    def development_languages(self, package, branch):
        """The languages a development commit offers; looked up in the background the first time.
        A failed lookup is not repeated until the catalogue is refreshed."""
        key = (package, branch.commit)
        if self.language_lists.get(key) == "failed":
            return None
        if key not in self.language_lists:
            self.language_lists[key] = None
            events = self.events

            def run():
                try:
                    languages = discover_languages(package, branch)
                except Exception as error:
                    events.put(("log", t("development.languagesFailed", branch=branch.name, error=error)))
                    languages = None
                events.put(("development-languages", (key, languages)))
            threading.Thread(target=run, daemon=True).start()
        return self.language_lists[key]

    def check_for_update(self):
        def run():
            self.events.put(("update", update_check.check(version_label(), fetch)))
        threading.Thread(target=run, daemon=True).start()

    def show_update(self, newer):
        self.newer = newer
        if newer:
            self.update_url = newer["url"]
            self.update_notice.configure(text=t("update.available", version=newer["version"]))
            self.update_notice.pack(anchor="w", pady=(0, 10), before=self.first_tab_row)

    def change_language(self):
        """Rebuild the window in the chosen language; the card and the catalogue stay."""
        code = next((code for code, name in i18n.languages.items() if name == self.language.get()), "en")
        if self.busy or code == i18n.current():
            self.language.set(i18n.languages.get(i18n.current(), "English"))
            return
        i18n.load(code, remember=True)
        if self.development_dialog and not self.development_dialog.closed:
            self.development_dialog.close()
        kept = (self.store, self.info, self.pending, self.include_test.get(), self.log.get("1.0", "end-1c"))
        self.kept_tab = self.system_tab.get()
        self.kept_sources = dict(self.source_tabs)
        rows = {row.policy["id"]: (row.picked_file, row.tick,
                                   row.previous_development, row.development_language, row.chosen_language)
                for row in self.rows}
        progress = (self.progress["value"], self.progress["maximum"])
        status = self.status.get()
        for widget in self.root.winfo_children():
            widget.destroy()
        self.__init__(self.root, self.catalog, first=False)
        self.store, self.info, self.pending = kept[:3]
        self.include_test.set(kept[3])
        for row in self.rows:
            if row.policy["id"] in rows:
                row.picked_file, row.tick, row.previous_development, row.development_language, row.chosen_language = rows[row.policy["id"]]
                row.versions.set("")  # the next render takes the kept choice, not the fresh default
        self.progress.configure(value=progress[0], maximum=progress[1])
        self.status.set(status)
        self.source.set(self.source_text())
        self.log.configure(state="normal")
        self.log.insert("end", kept[4] + ("\n" if kept[4] else ""))
        self.log.configure(state="disabled")
        self.render()

    def source_text(self, count=None):
        keys = {"GitHub releases": "catalogue.github", "Hosted catalogue": "catalogue.hosted",
                "Bundled packages": "catalogue.bundled", "Offline catalogue": "catalogue.offline"}
        name = t(keys[self.catalog.source]) if self.catalog.source in keys else self.catalog.source
        return name if count is None else name + " | " + t("catalogue.packages", count=count)

    def toggle_debug(self):
        diagnostics.set_verbose(self.debug_log.get())
        i18n.store_setting("debugLog", self.debug_log.get())
        self.log_line("Debug log " + ("on" if self.debug_log.get() else "off"))

    def open_log(self, shown):
        self.log_open = shown
        self.log_toggle.configure(text=("▾ " if shown else "▸ ") + t("status.log"))
        if shown:
            self.log_body.pack(fill="both", expand=True, pady=(4, 0))
        else:
            self.log_body.pack_forget()

    def log_line(self, text):
        self.log.configure(state="normal")
        self.log.insert("end", f"[{datetime.now():%H:%M:%S}] {text}\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def save_log(self):
        path = filedialog.asksaveasfilename(defaultextension=".txt", filetypes=[("Text log", "*.txt")])
        if path:
            try:
                Path(path).write_text(self.log.get("1.0", "end-1c"), encoding="utf-8")
            except OSError as error:
                messagebox.showerror(t("status.saveLog"), str(error))

    def show_run(self, shown, over):
        """The steps instead of the plain status line and its bar; the line again below them once the
        run is over, with what came out of it."""
        if shown:
            self.run_head.grid(row=0, column=0, sticky="ew", pady=(0, 4))
            self.run_box.pack(fill="x")
            self.progress.pack_forget()
        else:
            self.run_head.grid_remove()
            self.run_box.pack_forget()
            self.progress.pack(fill="x")
        if shown and not over:
            self.status_label.grid_remove()
        else:
            self.status_label.grid(row=1 if shown else 0, column=0, columnspan=2 if shown else 1, sticky="ew", pady=(0, 4))
        # A short window needs the room: Resume is on the scrolling page below the steps.
        if shown and self.short_window():
            self.intro.pack_forget()
        elif not self.intro.winfo_manager():
            self.intro.pack(fill="x", side="top", before=self.top_first)

    def short_window(self):
        return self.root.winfo_height() < 860

    def tell_view(self, method, *args, **values):
        """From the thread of the action: the step display is drawn by the window's own."""
        self.events.put(("view", (method, args, values)))

    def package_about(self, release, branch=None):
        """How the step display names a package, and whether the card holds a version of it."""
        package = release["packageId"]
        version = f"{branch.name} {branch.commit[:7]}" if branch else "" if release["version"] == UNKNOWN_VERSION else release["version"]
        return dict(name=self.catalog.policies[package]["name"], version=version,
                    installed=bool(self.info and package in self.info["packages"]))

    def report(self, phase, done, total, detail, journal=steps.KEEP):
        # Stamped where the work happens, so the time a phase took does not depend on the window.
        self.events.put(("progress", (phase, done, total, detail, time.monotonic(), journal)))

    def close_phase(self, now=None):
        """Log how long the phase that just ended took (shared with the web page: status.phaseTook)."""
        if self.last_phase and self.last_phase not in UNTIMED:
            took = (now if now is not None else time.monotonic()) - self.phase_started
            self.log_line(t("status.phaseTook", phase=i18n.phase(self.last_phase), seconds=f"{took:.1f}"))
        self.last_phase = ""

    def worker(self, action, callback=None, stop=None):
        """`stop`: the threading.Event of an action on the card the pilot can cancel (the Installer's)."""
        if self.busy:
            return
        self.busy = True
        if self.view.over:  # what an earlier action left there
            self.view.clear()
        self.stop = stop
        # Noted here: a discard gives up its Cancel (`Installer.stop`) once it removes files.
        self.running = self.prepared if stop is not None and self.prepared is not None and self.prepared.stop is stop else None
        self.installed_now = 0  # packages this action has finished installing
        self.last_phase = ""
        self.availability()
        def execute():
            try:
                result = action()
                self.events.put(("done", (callback, result)))
            except Cancelled as stopped:
                self.events.put(("cancelled", (stopped.phase, stopped.written)))
            except Exception as error:
                self.events.put(("error", error))
        threading.Thread(target=execute, daemon=True).start()

    def stop_action(self):
        """Cancel: the running action stops after the current file or step."""
        if self.stop is None or self.stop.is_set():
            return
        self.stop.set()
        diagnostics.note(t("action.cancelling"))
        self.status.set(t("action.cancelling"))
        self.view.cancelling()
        self.availability()

    def installer(self):
        """An Installer for one action on the card, with its own Cancel."""
        installer = Installer(self.catalog.policies, self.store, lambda *event: self.report(*event, installer.journal), threading.Event())
        self.prepared = installer
        return installer

    def poll(self):
        try:
            while True:
                event, value = self.events.get_nowait()
                if event == "cards":
                    self.show_found(*value)
                    continue
                if event == "update":
                    self.show_update(value)
                    continue
                if event == "log":
                    self.log_line(value)
                    continue
                if event == "development":
                    package, entries, error = value
                    if error:
                        self.log_line(t("development.branchesFailed", package=self.catalog.policies[package]["name"], error=error))
                    else:
                        self.development[package] = entries
                    if not self.busy:
                        self.render()
                    continue
                if event == "development-languages":
                    key, languages = value
                    self.language_lists[key] = "failed" if languages is None else languages
                    for row in self.rows:
                        branch = row.selected_branch()
                        if row.policy["id"] == key[0] and branch is not None and branch.commit == key[1]:
                            row.change_version()
                    self.availability()
                    continue
                if event == "installed":
                    self.installed_now += 1
                    for row in self.rows:
                        if row.policy["id"] == value:
                            row.checked.set(False)
                            row.ticked()
                    continue
                if event == "view":
                    method, args, values = value
                    getattr(self.view, method)(*args, **values)
                    continue
                if event == "progress":
                    phase, done, total, detail, stamp, journal = value
                    self.view.progress(phase, done, total, journal)
                    if phase != self.last_phase:
                        self.close_phase(stamp)
                        self.log_line(t("status.unchanged", count=done, total=total) if phase == "Unchanged files" else i18n.phase(phase))
                        self.last_phase, self.phase_started = phase, stamp
                    counted = "" if phase in UNCOUNTED else f" ({done}/{total})"
                    self.status.set(f"{i18n.phase(phase)}{counted}" + (f" — {detail}" if detail else ""))
                    self.progress.configure(maximum=max(1, total), value=done)
                else:
                    self.busy = False
                    self.stop = None
                    self.close_phase()
                    if event in ("cancelled", "error"):  # before a message box holds the window up
                        self.view.end("stopped" if event == "cancelled" else "failed")
                    if self.closing:
                        # The card is left as after any stop; nothing further is started or read.
                        if event == "error":
                            messagebox.showerror(t("app.title"), self.error_text(value))
                        self.root.destroy()
                        return
                    if event == "cancelled":
                        # Stopped after the current file or step; the card is read again, so an
                        # installation that had begun to write offers Resume.
                        phase, written = value
                        self.log_line(t("action.cancelledLog", phase=i18n.phase(phase)))
                        key = (("action.cancelledPartlyResume" if written else "action.cancelledPartly") if self.installed_now
                               else "action.cancelledResume" if written else "action.cancelledNothing")
                        message = t(key, count=self.installed_now)
                        self.status.set(message)
                        self.log_line(message)
                        self.inspect_after()
                    elif event == "error":
                        self.open_log(True)  # it shows what led to the error
                        value = self.error_text(value)
                        self.status.set(value)
                        self.log_line(value)
                        messagebox.showerror(t("app.title"), value)
                        self.inspect_after()
                    else:
                        callback, result = value
                        if callback:
                            callback(result)
                        # The callback may have started the next step (the install after the
                        # download): the card is not read while that writes to it, but after it.
                        if not self.busy:
                            self.view.done()
                            self.inspect()
                    self.availability()
        except queue.Empty:
            pass
        self.view.tick()
        self.root.after(70, self.poll)

    @staticmethod
    def error_text(error):
        if isinstance(error, SpaceError):
            return t(error.key, **error.values)
        return str(error) + ("\n\n" + t("error.cardCheck") if may_be_card_fault(error) else "")

    def refresh(self):
        self.status.set(t("catalogue.loadingGithub"))
        def refresh_catalogue():
            try:
                return self.catalog.refresh(), None
            except Exception as error:
                return self.catalog.releases, str(error)
        if self.include_test.get():
            self.discover_development(again=True)
        self.language_lists = {key: value for key, value in self.language_lists.items() if value != "failed"}
        def loaded(result):
            releases, error = result
            self.source.set(self.source_text(len(releases)))
            self.log_line(t("catalogue.count", source=self.source_text(), count=len(releases)))
            if error:
                self.status.set(t("catalogue.githubUnavailable"))
                self.log_line(error)
            else:
                self.status.set(t("catalogue.updated"))
            self.render()
        self.worker(refresh_catalogue, loaded)

    def scan(self, choose_single=False):
        """Look for radio cards off the UI thread. It only reads, so it also runs while the
        catalogue loads; choosing the single card found waits until nothing else runs."""
        self.found.set(t("card.scanning"))

        def run():
            cards = detect.find_cards()
            self.events.put(("cards", (cards, choose_single, None if cards else detect.usb_hint())))
        threading.Thread(target=run, daemon=True).start()

    def show_found(self, cards, choose_single, hint=None):
        self.found_cards = cards
        self.found_paths = {f"{path} | {info['system']}" + (f" {info['board']}" if info.get("board") else "") +
                            (f" ({t('storage.' + info['storage'])})" if info.get("storage") else ""): path
                            for path, info in cards}
        self.found["values"] = tuple(self.found_paths)
        current = next((name for name, path in self.found_paths.items()
                        if self.store and Path(path).resolve() == self.store.root), "")
        self.found.set(current or (t("card.noneFound") if not cards else ""))
        # A radio is on USB but its card is not showing: say what to do on the radio, in the card panel.
        self.usb_hint.set(t("usb." + hint) if hint else "")
        if hint:
            self.log_line(t("usb." + hint))
        if choose_single and self.store is None:
            if self.busy:
                self.root.after(300, lambda: self.show_found(cards, choose_single, hint))
                return
            # One card, or the drives of one Ethos radio: then the drive the Ethos updater uses.
            ethos = [row for row in cards if row[1]["system"] == "Ethos"]
            if len(cards) == 1:
                self.select_card(cards[0][0])
            elif ethos and len(ethos) == len(cards) and ethos_usb.pick(ethos):
                self.select_card(ethos_usb.pick(ethos))

    def choose_found(self):
        path = self.found_paths.get(self.found.get())
        if path:
            self.select_card(path)

    def switch_ethos_storage(self):
        if self.busy:
            return
        if ethos_usb.connected() is False:
            messagebox.showinfo(t("card.switchEthos"), t("ethos.notConnected"))
            return
        self.status.set(t("ethos.waiting"))
        self.log_line(t("ethos.waiting"))
        self.worker(lambda: ethos_usb.switch_and_wait(detect.find_cards), self.ethos_switched)

    def ethos_switched(self, path):
        if path:
            self.log_line(t("ethos.appeared", path=path))
            self.select_card(path)
        else:
            self.status.set(t("ethos.noDrive"))
            self.log_line(t("ethos.noDrive"))
        self.scan()

    def choose_card(self):
        path = filedialog.askdirectory(title=t("card.chooseTitle"))
        if path:
            self.select_card(path)

    def select_card(self, path):
        if path:
            try:
                candidate = CardStore(path)
                info = recognise(candidate)
                if info["system"] == "unknown":
                    raise ValueError(t("card.firmwareDrive") if info.get("firmwareDrive") else t("card.notCard"))
                if info["system"] == "Ethos":
                    others = [(p, i) for p, i in self.found_cards if i["system"] == "Ethos"]
                    preferred = ethos_usb.pick(others)
                    if not info.get("scripts"):
                        messagebox.showwarning(t("card.choose"), t("ethos.notScriptsDrive"))
                    elif preferred and Path(preferred).resolve() != Path(path).resolve():
                        messagebox.showwarning(t("card.choose"), t("ethos.otherDrive", path=preferred))
                pending = Installer(self.catalog.policies, candidate).pending()
                self.store, self.info, self.pending = candidate, info, pending
                self.view.clear()  # what an earlier action left there was about the card then
                for row in self.rows:
                    row.forget()
                self.log_line(t("status.selected", path=path, system=info["system"]))
                if info["system"] in SYSTEMS:
                    self.choose_tab(info["system"], by_card=True)
                self.render()
            except Exception as error:
                messagebox.showerror(t("card.choose"), str(error))

    def inspect(self):
        if not self.store:
            return
        try:
            started = time.monotonic()
            self.info = diagnostics.traced("recognising the card", lambda: recognise(self.store))
            diagnostics.note(f"Card read: {self.info['system']}" + (f" ({self.info['storage']})" if self.info.get("storage") else "")
                             + f" in {round((time.monotonic() - started) * 1000)} ms")
            self.pending = diagnostics.traced("checking for an unfinished installation",
                                              lambda: Installer(self.catalog.policies, self.store).pending())
            if self.pending:
                diagnostics.note(f"Unfinished installation found: {self.pending['phase']}")
        except Exception as error:
            self.open_log(True)
            self.status.set(str(error))
            self.log_line(str(error))
            self.store, self.info, self.pending = None, None, None
        self.render()

    def inspect_after(self):
        """Reads the card again after an action that did not finish, and says what is on it."""
        self.inspect()
        self.view.card_read(steps.UNREADABLE if self.store is None else self.pending["phase"] if self.pending else None)

    def local_ready(self):
        """A local ZIP is taken on the tab of the chosen card, with nothing interrupted; its package
        is detected from the ZIP itself (the web page's localReady)."""
        return (self.store is not None and self.pending is None and self.info is not None
                and self.info["system"] == self.system_tab.get())

    def compatible(self, package):
        return self.info is not None and self.info["system"] == self.catalog.policies[package]["system"]

    def render(self):
        if self.store and self.info:
            ready = self.info["system"] != "unknown"
            self.card_name.set(f"{self.store.root} | {self.info['system']}")
            details = [f"{t('card.radio')}: {self.info['board']}" if self.info["board"] else "",
                       f"{t('card.firmware')}: {self.info['firmware']}" if self.info["firmware"] else ""]
            for package, installed in self.info["packages"].items():
                details.append(f"{self.catalog.policies[package]['name']}: {installed[0] or t('card.versionUnknown')}" +
                               (f" | {installed[1]}" if installed[1] else ""))
            self.card_label.set("\n".join(x for x in details if x) or t("card.hint.ready"))
            self.card_dot.itemconfigure(self.dot, fill=theme.SUCCESS if ready else theme.WARNING)
        else:
            self.card_name.set(t("card.none"))
            self.card_label.set(t("card.hint.none"))
            self.card_dot.itemconfigure(self.dot, fill=theme.IDLE)
        if self.pending:
            release = self.pending["release"]
            self.recovery_detail.set(t("recovery.staging" if self.pending["phase"] == "staging" else "recovery.other",
                                       name=self.catalog.policies[release["packageId"]]["name"], version=release["version"],
                                       phase=self.pending["phase"]))
            self.recovery.pack(fill="x")
        else:
            self.recovery.pack_forget()
        for row in self.rows:
            package = row.policy["id"]
            installed = self.info["packages"].get(package) if self.info else None
            row.load(self.catalog.releases, installed, self.compatible(package), self.include_test.get())
        tab = self.system_tab.get()
        other = self.info is not None and self.info["system"] in SYSTEMS and self.info["system"] != tab
        self.other_card.set(t("tabs.otherCard", system=self.info["system"]) if other else "")
        if other:
            self.other_card_label.pack(anchor="w", pady=(4, 0), before=self.source_body)
        else:
            self.other_card_label.pack_forget()
        self.availability()

    def availability(self):
        if not hasattr(self, "install_button"):
            return
        # Cancel is the one control that works while an action runs.
        stoppable = self.busy and getattr(self, "stop", None) is not None
        if stoppable and not self.stop_button.winfo_manager():
            self.stop_button.grid(row=0, column=1, sticky="e", padx=(8, 0))
        elif not stoppable and self.stop_button.winfo_manager():
            self.stop_button.grid_remove()
        self.stop_button.configure(state="disabled" if stoppable and self.stop.is_set() else "normal")
        enabled = not self.busy
        ready = enabled and self.store is not None and self.pending is None
        for row in self.rows:
            release = row.selected()
            row.enable(enabled and not self.pending and (not self.store or self.compatible(row.policy["id"])),
                       enabled and release is not None and self.catalog.downloadable(release))
        def state(button, active):
            button.configure(state="normal" if active else "disabled")
        state(self.choose, enabled)
        state(self.scan_button, enabled)
        state(self.switch_ethos, enabled)
        self.found.configure(state="readonly" if enabled else "disabled")
        state(self.refresh_button, enabled)
        state(self.clear_button, enabled and self.catalog.zips is not None)
        state(self.development_button, enabled)
        state(self.test_toggle, enabled)
        for tab in (*self.tab_buttons.values(), *self.source_buttons.values()):
            state(tab, enabled)
        ticked = [row for row in self.rows if row.checked.get() and self.compatible(row.policy["id"]) and row.on_tab()]
        reason = install_reason(self.info["system"] if self.store is not None and self.info else None, self.system_tab.get(),
                                self.pending is not None, False, bool(ticked), any(
            row.selected_development() or (row.selected() and self.catalog.downloadable(row.selected())) for row in ticked))
        state(self.install_button, enabled and not reason)
        self.install_reason.configure(text=t(reason, system=self.info["system"] if self.info else "") if enabled and reason else "")
        state(self.local_button, ready and self.local_ready())
        state(self.resume_button, enabled and self.pending is not None)
        state(self.repair_button, enabled and self.pending is not None and self.pending["phase"] != "complete")
        state(self.cancel_button, enabled and self.pending is not None and self.pending["phase"] in ("staging", "ready"))

    def confirm(self, title):
        return messagebox.askyesno(t("app.title"), t("confirm.card", action=title, card=self.store.root))

    def install(self):
        """Download the chosen releases and build the chosen development commits, then install all
        of them through the same installer. A development build goes the Master / Branches
        dialog's way (download the pinned commit, build, verify), without a ZIP being saved."""
        chosen = []
        for row in self.rows:
            if not row.checked.get() or not self.compatible(row.policy["id"]) or not row.on_tab():
                continue
            development = row.selected_development()
            if development:
                chosen.append((row.policy["id"], None) + development)
            elif row.selected() and self.catalog.downloadable(row.selected()):
                chosen.append((row.policy["id"], row.selected(), None, None))
            elif row.selected():
                # Not available from this catalogue (offline, or only cached metadata): the other
                # ticked packages are still installed.
                self.log_line(t("packages.notDownloadable", name=row.policy["name"], version=row.selected()["version"]))
        if not chosen:
            return
        names = [release["asset"] if release else f"{self.catalog.policies[package]['name']} {branch.name} {branch.commit[:7]}"
                 for package, release, branch, _ in chosen]
        if not self.confirm(t("confirm.install", list=", ".join(names))):
            return
        policies, store = self.catalog.policies, self.store

        stop = threading.Event()

        def report(*progress):
            self.report(*progress)
            check_stop()

        def check_stop():
            if stop.is_set():  # nothing is written to the card before every package is here
                raise Cancelled(t("status.downloading"), False)

        about = [self.package_about(release or dict(packageId=package, version=""), branch) for package, release, branch, _ in chosen]
        for entry in about:
            entry["way"] = "staged" if entry["installed"] else "direct"

        def fetch_all():
            packages = []
            for i, (package, release, branch, language) in enumerate(chosen, 1):
                source = "download" if release else "build"
                self.tell_view("begin", **about[i - 1], source=source, index=i, count=len(chosen))
                self.tell_view("enter", source)
                check_stop()
                if release:
                    self.report(t("status.downloading"), 0, 1, release["asset"])
                    packages.append((release, self.catalog.download(release, check_stop)))
                else:
                    self.events.put(("log", t("development.building", branch=branch.name, commit=branch.commit[:7])))
                    built, data = download_and_build(policies, package, branch, language, report)
                    self.events.put(("log", t("development.built", branch=branch.name, commit=branch.commit[:7], sha=built["sha256"])))
                    packages.append((built, data))
            check_stop()
            return packages

        def install_all(packages):
            if stop.is_set():  # pressed after the last download, before the window heard of its end
                self.worker(check_stop, stop=stop)
                return
            # Ethos sources may leave translation markers; the pilot decides, as in the dialog.
            packages = [(release, data, entry) for (release, data), entry in zip(packages, about) if confirm_translation_warnings(release, self.root)
                        or self.log_line(t("development.cancelled"))]
            if not packages:
                self.view.clear()
                return
            installer = self.installer()

            def run():
                for i, (release, data, entry) in enumerate(packages, 1):
                    self.tell_view("begin", **entry, source="build" if release.get("sourceBuild") else "download", index=i, count=len(packages))
                    self.tell_view("enter", "compare")
                    install_kept(installer, release, data)
                    self.tell_view("summary", installer.total, installer.counts)
                    # As on the web page: each package is unticked as soon as it is installed,
                    # so a later failure does not offer it again.
                    self.events.put(("installed", release["packageId"]))
            self.worker(run, lambda _result: self.status.set(t("status.complete")), stop=installer.stop)

        self.worker(fetch_all, install_all, stop=stop)

    def clear_cache(self):
        try:
            self.catalog.zips.clear()
        except OSError as error:
            messagebox.showerror(t("packages.clearCache"), str(error))
            return
        self.view.clear()
        self.status.set(t("status.cacheCleared"))
        self.log_line(t("status.cacheCleared"))

    def save_zip(self, row):
        release = row.selected()
        if not release:
            return
        path = filedialog.asksaveasfilename(initialfile=release["asset"], defaultextension=".zip",
                                            filetypes=[("ZIP archive", "*.zip")])
        if path:
            def save():
                data = self.catalog.download(release)
                Path(path).write_bytes(data)
                return path
            self.worker(save, lambda result: self.log_line(t("status.savedZip", path=result, sha=release["sha256"])))

    def local_version(self, release):
        """The version shown for a local ZIP; "unknown" when its own files name none."""
        if release["version"] == UNKNOWN_VERSION:
            return t("packages.unknown")
        return release_label(release, {"candidate": t("packages.candidate"), "snapshot": t("packages.snapshot")})

    def show_local_found(self, release=None, check=None):
        """What was found in a local ZIP, read-only (the web page's #local-found)."""
        self.local_notes.outer.pack_forget()
        if release is None:
            self.local_found.set("")
            return
        if check == "official":
            self.local_notes.show(self.catalog.policies[release["packageId"]], release["tag"])
            self.local_notes.outer.pack(anchor="w", fill="x", pady=(4, 0))
        line = {"official": "local.checkOfficial", "checksum": "local.checkChecksum"}.get(check, "local.unverified")
        self.local_found.set(t("local.package") + ": " + self.catalog.policies[release["packageId"]]["name"] + "\n"
                             + t("local.version") + ": " + self.local_version(release) + "\n" + t(line))
        self.local_found_label.configure(style="Warning.TLabel" if check == "unverified" else "Muted.TLabel")

    def install_local(self):
        """The web page's installLocal: choose the ZIP, an optional SHA-256, check the ZIP, show what
        was found, then one confirmation (with the warning for an unchecked ZIP) before any write."""
        if not self.local_ready():
            return
        system = self.system_tab.get()
        self.show_local_found()
        path = filedialog.askopenfilename(title=t("local.chooseFile"), filetypes=[("ZIP archive", "*.zip")])
        if not path:
            return
        expected = simpledialog.askstring(t("local.install"), t("local.shaPrompt"), parent=self.root)
        if expected is None:  # Cancel; OK on an empty field checks the ZIP against the catalogue
            return
        installer = self.installer()

        def run():
            data = read_zip(path)
            try:
                release, check = examine_local_zip(self.catalog.policies, system, path, data, expected, self.catalog.releases)
            except LocalZipError as error:
                raise ValueError(t(error.key, **error.values)) from None
            if not self.compatible(release["packageId"]):
                raise ValueError(t("error.wrongCard"))
            return release, check, data

        def examined(result):
            release, check, data = result
            name = self.catalog.policies[release["packageId"]]["name"]
            self.show_local_found(release, check)
            line = {"official": "local.checkOfficial", "checksum": "local.checkChecksum"}.get(check, "local.unverifiedShort")
            self.log_line(t("local.found", name=name, version=self.local_version(release)) + " " + t(line))
            question = t("confirm.installOn", name=name, version=self.local_version(release), card=self.store.root)
            # An unchecked ZIP needs its own explicit yes: the warning is part of the question.
            if check == "unverified":
                accepted = messagebox.askyesno(t("app.title"), t("local.unverified") + "\n\n" + question,
                                               icon="warning", default="no", parent=self.root)
            else:
                accepted = messagebox.askyesno(t("app.title"), question, parent=self.root)
            if not accepted or not confirm_translation_warnings(release, self.root):
                self.status.set(t("local.cancelled"))
                self.log_line(t("local.cancelled"))
                return
            done = t("local.doneUnverified" if check == "unverified" else "local.done")
            about = self.package_about(release)

            def install():
                self.tell_view("begin", **about, way="staged" if about["installed"] else "direct")
                installer.install(release, data)
                self.tell_view("summary", installer.total, installer.counts)
            self.worker(install, lambda _: (self.status.set(done), self.log_line(done)), stop=installer.stop)

        self.worker(run, examined)

    def resume(self, repair):
        if not self.pending:
            return
        tx = self.pending
        path = None
        original = tx["release"]
        remote = next((release for release in self.catalog.releases if release["packageId"] == original["packageId"]
                       and release["sha256"] == original["sha256"] and release["size"] == original["size"]
                       and self.catalog.downloadable(release)), None)
        source = original.get("sourceBuild")
        rebuild = source and source["builder"] == DEVELOPMENT_BUILDER and tx["phase"] == "staging"
        # The kept ZIP finishes the staging too when the catalogue is offline or no longer has the release.
        kept_zip = self.catalog.kept(original) if tx["phase"] == "staging" and remote is None and not repair and not rebuild else None
        if repair or (tx["phase"] == "staging" and remote is None and not rebuild and kept_zip is None):
            path = filedialog.askopenfilename(title=t("confirm.chooseOriginal"), filetypes=[("ZIP archive", "*.zip")])
            if not path:
                return
        detail = t("confirm.resume")
        if rebuild and not path:
            detail += "\n" + t("confirm.rebuild", commit=source["commit"])
        if self.confirm(detail):
            installer = self.installer()
            installer.written = True  # an unfinished installation is on the card already

            def recover():
                # Only asked for when a file is neither staged nor in place: the release again from
                # its source, or the development build's kept ZIP; both are checked against the
                # SHA-256 in the journal. Otherwise the pilot is asked for the file, as before.
                kept = self.catalog.kept(original)
                if kept is not None:
                    return kept
                if remote is not None:
                    self.events.put(("log", t("recovery.downloading", asset=original["asset"])))
                    self.tell_view("enter", "download")
                    return self.catalog.download(remote, installer.check_cancel)
                return cached_development_zip(original)

            def run():
                self.tell_view("begin", **self.package_about(original), way="resume", journal=tx["phase"])
                if path:
                    data = read_zip(path)
                elif rebuild:
                    data = cached_development_zip(original)
                    if data is None:
                        _, data = download_and_build(self.catalog.policies, original["packageId"],
                            Branch(source["branch"], source["commit"]), source["language"], self.report)
                elif tx["phase"] == "staging":
                    self.tell_view("enter", "download")
                    data = kept_zip if kept_zip is not None else self.catalog.download(remote, installer.check_cancel)
                else:
                    data = None
                installer.journal = tx["phase"]
                try:
                    installer.resume(data, recover=recover)
                except SourceMissing:
                    # Neither on the card nor to be had again: only the pilot's own copy of the ZIP helps.
                    if path:
                        raise
                    raise ValueError(t("error.originalUnavailable")) from None
                self.tell_view("summary", installer.total, installer.counts)
                drop_development_zip(original)
            self.worker(run, lambda _result: self.status.set(t("status.recovered")), stop=installer.stop)

    def cancel(self):
        if self.pending and self.confirm(t("confirm.cancelDesktop")):
            installer, about, phase = self.installer(), self.package_about(self.pending["release"]), self.pending["phase"]
            installer.written = installer.discarding = True

            def discard():
                self.tell_view("begin", **about, way="discard", journal=phase)
                installer.cancel()
            self.worker(discard, lambda _result: self.status.set(t("status.prepCancelled")), stop=installer.stop)

    def open_development(self):
        if self.busy:
            return
        if self.development_dialog and not self.development_dialog.closed:
            self.development_dialog.window.focus_set()
        else:
            self.development_dialog = DevelopmentDialog(self)

    def close(self):
        """The window's close button and, on macOS, Cmd-Q. While an installation runs the pilot is asked;
        it then stops after the current file, as with Cancel, and the window closes once it has."""
        if self.closing or self.asking:
            return
        if self.busy and self.stop is None:
            messagebox.showinfo(t("app.title"), t("status.wait"))
            return
        if self.busy:
            running = self.running
            # A discard that has begun to remove files runs to its end.
            discarding = running is not None and running.discarding
            question = (("close.questionDiscard", "close.discarding") if discarding else
                        ("close.question", "close.written" if running is not None and running.written else "close.untouched"))
            self.asking = True
            try:
                if not messagebox.askyesno(t("app.title"), "\n\n".join(map(t, question)), icon="warning", default="no", parent=self.root):
                    return
            finally:
                self.asking = False
            if self.busy:  # it may have ended while the question was open
                self.closing = True
                if self.stop is not None:
                    self.stop_action()
                self.status.set(t("close.closingDiscard" if discarding else "close.closing"))
                return
        self.root.destroy()


def single_instance():
    """Hold an operating-system file lock for the lifetime of the app."""
    # Named per user, so another account's lock in a shared temp folder neither blocks nor fails this one.
    user = str(os.getuid()) if hasattr(os, "getuid") else (os.environ.get("USERNAME") or "user")
    try:
        handle = open(Path(tempfile.gettempdir()) / f"gripora-updater-{user}.lock", "a+b")
    except OSError as error:
        raise RuntimeError(f"The updater cannot create its lock file: {error}") from error
    handle.seek(0, 2)
    if handle.tell() == 0:
        handle.write(b"\0")
        handle.flush()
    handle.seek(0)
    try:
        if sys.platform == "win32":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        raise RuntimeError("Another Gripora Updater is running.")
    return handle

def main():
    hosted = next((arg.split("=", 1)[1] for arg in sys.argv[1:] if arg.startswith("--catalog-url=")), os.environ.get("GRIPORA_CATALOG_URL"))
    catalogue = Catalogue(catalogue_path(), hosted)
    catalogue.zips = ZipCache()
    i18n.load()
    root = tk.Tk()
    try:
        with single_instance():
            App(root, catalogue)
            root.mainloop()
    except RuntimeError as error:
        messagebox.showerror(t("app.title"), str(error))
        root.destroy()


if __name__ == "__main__":
    # Before Tk and the instance lock. A windowed Windows build has no console of its
    # own; it prints when its output is piped or redirected, as the CI does.
    if sys.argv[1:] == ["--version"]:
        print(version_label())
        raise SystemExit(0)
    import tls
    tls.use_system_store()
    if sys.argv[1:] == ["--check-tls"]:
        raise SystemExit(tls.check())
    if len(sys.argv) == 3 and sys.argv[1] in ("--self-test", "--self-test-development"):
        from self_test import smoke, smoke_development
        result = Path(sys.argv[2])
        try:
            check = smoke_development if sys.argv[1] == "--self-test-development" else smoke
            check(catalogue_path(), result)
        except Exception as error:
            result.write_text(str(error), encoding="utf-8")
            raise SystemExit(1)
    else:
        main()
