import de from "#assets/lang/de.json";
import en from "#assets/lang/en.json";
import es from "#assets/lang/es.json";
import ja from "#assets/lang/ja.json";
import ko from "#assets/lang/ko.json";

export const FALLBACK_LANG = "en";

export type TranslationKey = keyof typeof en;

const translations: Record<string, Record<string, string>> = { de, en, es, ja, ko };

export const SUPPORTED_LANGS = Object.keys(translations);

export function normalizeLang(lang: string): string {
  return lang.split("-")[0] || FALLBACK_LANG;
}

export function browserLang(): string {
  const documentLang =
    typeof document !== "undefined" ? document.documentElement.lang : "";
  const navigatorLang = typeof navigator !== "undefined" ? navigator.language : "";
  return normalizeLang(documentLang || navigatorLang || FALLBACK_LANG);
}

export function t(key: TranslationKey | string, lang: string): string {
  const code = normalizeLang(lang);
  return translations[code]?.[key] ?? translations[FALLBACK_LANG]?.[key] ?? key;
}

export function createTranslator(lang: string) {
  return (key: TranslationKey | string) => t(key, lang);
}
