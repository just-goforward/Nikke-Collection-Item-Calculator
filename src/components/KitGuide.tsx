import { KIT_GUIDE, LANGUAGE_NAMES } from "../../shared/kitGuide";
import { SITE_LOCALE_ORDER, SITE_LOCALES, siteGuidePath } from "../../shared/siteLocales";
import { useI18n } from "../i18n/locale";

export function KitGuide() {
  const { locale, setLocale } = useI18n();
  const guide = KIT_GUIDE[locale];
  return (
    <details className="kit-guide" lang={locale}>
      <summary>{guide.summary}</summary>
      <p>{guide.intro}</p>
      <p>{guide.timing}</p>
      <p>{guide.holds}</p>
      <a href={siteGuidePath(locale)} target="_blank" rel="noopener noreferrer" title={guide.newTab}>
        {guide.link} <span aria-hidden="true">↗</span>
        <span className="sr-only">{guide.newTab}</span>
      </a>
      <nav aria-label={guide.language}>
        {SITE_LOCALE_ORDER.map((language) => (
          <a
            key={language}
            href={SITE_LOCALES[language].path}
            hrefLang={language}
            lang={language}
            aria-current={locale === language ? "page" : undefined}
            onClick={(event) => {
              if (event.button || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
                return;
              // Keep the user's current inputs when changing language in this tab.
              event.preventDefault();
              void setLocale(language);
            }}
          >
            {LANGUAGE_NAMES[language]}
          </a>
        ))}
      </nav>
    </details>
  );
}
