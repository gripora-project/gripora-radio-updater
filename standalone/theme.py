"""The desktop app's colours and fonts, taken from the Gripora Configurator's light theme
(the same values as the :root variables in site/style.css), so the app and the web page look
alike. Change a colour here and there together."""
import tkinter as tk
from tkinter import font as tkfont, ttk

CHROME = "#202428"          # header bar
CHROME_FG = "#dce1e5"
CHROME_MUTED = "#969fa6"
CHROME_BORDER = "#373e43"
ACCENT = "#f04400"          # Gripora brand orange
ACCENT_DARK = "#cc3a00"
ACCENT_SOFT = "#ffefe8"
BG = "#f1f2f3"
SURFACE = "#ffffff"
SUNKEN = "#f9fafa"
LINE = "#e3e6e8"
BORDER = "#bcc2c7"
TEXT = "#131516"
MUTED = "#545c64"
SUCCESS = "#197040"
WARNING = "#8a5300"
DANGER = "#a4262c"
IDLE = "#a7b3b9"


def family(root):
    available = set(tkfont.families(root))
    return next((name for name in ("Open Sans", "Segoe UI", "SF Pro Text", "Helvetica Neue", "Cantarell", "DejaVu Sans")
                 if name in available), "TkDefaultFont")


def apply(root):
    """Configure ttk styles; returns the font family used."""
    name = family(root)
    root.configure(background=BG)
    style = ttk.Style(root)
    style.theme_use("clam")
    base = (name, 10)
    style.configure(".", background=BG, foreground=TEXT, font=base)
    style.configure("TFrame", background=BG)
    style.configure("Panel.TFrame", background=SURFACE)
    style.configure("Row.TFrame", background=SURFACE)
    style.configure("Header.TFrame", background=CHROME)
    style.configure("TLabel", background=BG, foreground=TEXT)
    style.configure("Panel.TLabel", background=SURFACE, foreground=TEXT)
    style.configure("Muted.TLabel", background=SURFACE, foreground=MUTED, font=(name, 9))
    style.configure("Update.TLabel", background=ACCENT_SOFT, foreground=ACCENT_DARK, font=(name, 9, "bold"), padding=(6, 1))
    style.configure("Warning.TLabel", background=SURFACE, foreground=WARNING, font=(name, 9, "bold"))
    style.configure("PageMuted.TLabel", background=BG, foreground=MUTED, font=(name, 9))
    style.configure("Notice.TLabel", background=ACCENT_SOFT, foreground=ACCENT_DARK, font=(name, 10, "bold"), padding=(10, 6))
    style.configure("Title.TLabel", background=SURFACE, foreground=TEXT, font=(name, 12, "bold"))
    style.configure("Intro.TLabel", background=BG, foreground=TEXT, font=(name, 20, "bold"))
    style.configure("Strong.TLabel", background=SURFACE, foreground=TEXT, font=(name, 10, "bold"))
    style.configure("StepMark.TLabel", background=SURFACE, foreground=ACCENT, font=base)
    style.configure("StepFailed.TLabel", background=SURFACE, foreground=DANGER, font=(name, 10, "bold"))
    style.configure("Wordmark.TLabel", background=CHROME, foreground="#ffffff", font=(name, 12, "bold"))
    style.configure("Mark.TLabel", background=ACCENT, foreground="#ffffff", font=(name, 9, "bold"), padding=(7, 4))
    style.configure("Subtitle.TLabel", background=CHROME, foreground=CHROME_MUTED, font=(name, 9))
    style.configure("TCheckbutton", background=SURFACE, foreground=TEXT, indicatorbackground=SURFACE, focuscolor=SURFACE)
    style.map("TCheckbutton", background=[("active", SURFACE)])
    style.configure("Package.TCheckbutton", background=SURFACE, font=(name, 10, "bold"))
    style.map("Package.TCheckbutton", background=[("active", SURFACE)])
    style.configure("TButton", background=SURFACE, foreground=TEXT, bordercolor=BORDER, lightcolor=SURFACE, darkcolor=SURFACE,
                    padding=(10, 5), font=(name, 10, "bold"), focuscolor=SURFACE)
    style.map("TButton", background=[("disabled", SUNKEN), ("active", SUNKEN)], foreground=[("disabled", IDLE)])
    style.configure("Primary.TButton", background=ACCENT, foreground="#ffffff", bordercolor=ACCENT, lightcolor=ACCENT,
                    darkcolor=ACCENT, focuscolor=ACCENT)
    style.map("Primary.TButton", background=[("disabled", BORDER), ("active", ACCENT_DARK)], foreground=[("disabled", "#ffffff")],
              bordercolor=[("disabled", BORDER)], lightcolor=[("disabled", BORDER), ("active", ACCENT_DARK)],
              darkcolor=[("disabled", BORDER), ("active", ACCENT_DARK)])
    style.configure("Chrome.TButton", background=CHROME, foreground=CHROME_FG, bordercolor=CHROME_BORDER, lightcolor=CHROME,
                    darkcolor=CHROME, focuscolor=CHROME)
    style.map("Chrome.TButton", background=[("active", "#2b3136"), ("disabled", CHROME)], foreground=[("disabled", CHROME_MUTED)])
    style.configure("Link.TButton", background=SURFACE, foreground=TEXT, bordercolor=SURFACE, lightcolor=SURFACE,
                    darkcolor=SURFACE, padding=(0, 4))
    style.map("Link.TButton", background=[("active", SURFACE)])
    style.configure("TCombobox", fieldbackground=SURFACE, background=SURFACE, bordercolor=BORDER, lightcolor=SURFACE,
                    darkcolor=SURFACE, arrowcolor=MUTED)
    style.map("TCombobox", fieldbackground=[("readonly", SURFACE), ("disabled", SUNKEN)],
              selectbackground=[("readonly", SURFACE)], selectforeground=[("readonly", TEXT)])
    # The radio-system tabs: two alike buttons, the open one marked by the accent.
    style.configure("Tab.Toolbutton", background=SURFACE, foreground=TEXT, bordercolor=BORDER, lightcolor=SURFACE,
                    darkcolor=SURFACE, padding=(10, 7), font=(name, 11, "bold"), anchor="center", focuscolor=SURFACE)
    style.map("Tab.Toolbutton", background=[("selected", ACCENT_SOFT), ("active", SUNKEN)],
              foreground=[("selected", ACCENT_DARK), ("disabled", IDLE)], bordercolor=[("selected", ACCENT)])
    style.configure("Horizontal.TProgressbar", background=ACCENT, troughcolor="#dce7e8", bordercolor="#dce7e8")
    return name


def panel(parent, **pack):
    """A white panel with a thin border, like the web page's .panel."""
    outer = tk.Frame(parent, background=LINE, highlightthickness=0)
    outer.pack(**pack) if pack else None
    inner = ttk.Frame(outer, style="Panel.TFrame", padding=(16, 14))
    inner.pack(fill="both", expand=True, padx=1, pady=1)
    return outer, inner


def divider(parent):
    """The line under a panel title, as in the Configurator's cards."""
    line = tk.Frame(parent, background=LINE, height=1)
    line.pack(fill="x", pady=(8, 6))
    return line


def scrollable(parent):
    """A vertically scrolling area for the page content; the status panel stays outside it."""
    outer = ttk.Frame(parent)
    canvas = tk.Canvas(outer, background=BG, highlightthickness=0, borderwidth=0)
    bar = ttk.Scrollbar(outer, orient="vertical", command=canvas.yview)
    inner = ttk.Frame(canvas)
    window = canvas.create_window((0, 0), window=inner, anchor="nw")
    canvas.configure(yscrollcommand=bar.set)

    def fit(_event=None):
        canvas.configure(scrollregion=canvas.bbox("all"))
        needed = inner.winfo_reqheight() > canvas.winfo_height()
        if needed and not bar.winfo_ismapped():
            bar.pack(side="right", fill="y", before=canvas)
        elif not needed and bar.winfo_ismapped():
            bar.pack_forget()
            canvas.yview_moveto(0)

    inner.bind("<Configure>", fit)
    canvas.bind("<Configure>", lambda event: (canvas.itemconfigure(window, width=event.width), fit()))

    def wheel(event):
        if canvas.winfo_exists() and bar.winfo_ismapped():
            canvas.yview_scroll(-1 if (event.delta > 0 or event.num == 4) else 1, "units")

    # Bound only while the pointer is over the page, so the log and dialogs scroll themselves
    # and a rebuilt window leaves no binding behind.
    sequences = ("<MouseWheel>", "<Button-4>", "<Button-5>")
    canvas.bind("<Enter>", lambda _event: [canvas.bind_all(sequence, wheel) for sequence in sequences])
    canvas.bind("<Leave>", lambda _event: [canvas.unbind_all(sequence) for sequence in sequences])
    canvas.bind("<Destroy>", lambda _event: [canvas.unbind_all(sequence) for sequence in sequences])
    canvas.pack(side="left", fill="both", expand=True)
    return outer, inner
