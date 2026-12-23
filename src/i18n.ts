// Translations of the updater's own text, shared with the desktop app (standalone/i18n.py):
// i18n/<code>.json holds one flat key -> text map per language, English is the base and
// the fallback for a missing key. {name} in a text is replaced by a value.
type Strings = Record<string, string>;
let base: Strings = {};
let strings: Strings = {};
let current = "en";
export let languages: Record<string, string> = { en: "English" };
const STORE = "gripora-updater-language";

async function fetchJson(url: URL): Promise<Strings> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(url.pathname + ": HTTP " + response.status);
  return response.json();
}

/** The stored choice, else the first browser language there is a translation for, else English. */
export function pickLanguage(available: string[], stored: string | null, preferred: readonly string[]): string {
  if (stored && available.includes(stored)) return stored;
  for (const tag of preferred) {
    const code = tag.toLowerCase().split("-")[0];
    if (available.includes(code)) return code;
  }
  return "en";
}

export async function loadLanguage(root: URL, code?: string) {
  languages = await fetchJson(new URL("i18n/languages.json", root)).catch(() => ({ en: "English" }));
  base = await fetchJson(new URL("i18n/en.json", root));
  let stored: string | null = null;
  try { stored = localStorage.getItem(STORE); } catch { /* storage may be blocked */ }
  const chosen = code ?? pickLanguage(Object.keys(languages), stored, navigator.languages ?? [navigator.language]);
  const loaded = chosen === "en" ? base : await fetchJson(new URL("i18n/" + chosen + ".json", root)).catch(() => base);
  current = chosen; strings = loaded;
  document.documentElement.lang = current;
  if (code) { try { localStorage.setItem(STORE, code); } catch { /* not kept */ } }
}

export function language() { return current; }

export function t(key: string, values: Record<string, string | number> = {}): string {
  const text = strings[key] ?? base[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (match, name) => name in values ? String(values[name]) : match);
}

/** A progress step from the install code, translated where a text exists for it. */
export function phase(text: string): string {
  const key = "phase." + text, translated = t(key);
  return translated === key ? text : translated;
}

/** Elements carry data-i18n (text) or data-i18n-placeholder (input placeholder). */
export function translatePage() {
  for (const element of document.querySelectorAll<HTMLElement>("[data-i18n]")) element.textContent = t(element.dataset.i18n!);
  for (const element of document.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]")) element.placeholder = t(element.dataset.i18nPlaceholder!);
  document.title = t("app.title");
}
