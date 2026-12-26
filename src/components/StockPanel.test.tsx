import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, test, vi } from "vitest";
import { KIT_GUIDE, KIT_GUIDE_LINK } from "../../shared/kitGuide";
import {
	SITE_LOCALE_ORDER,
	SITE_LOCALES,
	siteGuidePath,
} from "../../shared/siteLocales";
import { I18nProvider } from "../i18n/locale";
import StockPanel from "./StockPanel";

afterEach(() => {
	vi.unstubAllGlobals();
});

test.each(SITE_LOCALE_ORDER)(
	"the %s stock heading links directly to its standalone guide",
	(locale) => {
		vi.stubGlobal("window", {
			location: { pathname: SITE_LOCALES[locale].path },
		});
		const html = renderToStaticMarkup(
			<I18nProvider>
				<StockPanel
					stock={{ blue: 6, purple: 5, yellow: 71 }}
					needsStockEdit={false}
					correction={null}
					isStale={false}
					stockStale={false}
					notice={{ key: "stock.notice" }}
					description={{ key: "stock.certifiedReceivedConvention" }}
					calculateDisabled={false}
					loading={false}
					disabled={false}
					onStockChange={vi.fn()}
					onCalculate={vi.fn()}
					onReset={vi.fn()}
				/>
			</I18nProvider>,
		);
		const anchor = html.match(/<\/h2>(<a\b[^>]*>.*?<\/a>)<\/div>/)?.[1];
		assert.ok(anchor);
		assert.equal(html.match(/<a\b/g)?.length, 1);
		assert.ok(anchor.includes(`href="${siteGuidePath(locale)}"`));
		assert.ok(anchor.includes(KIT_GUIDE_LINK[locale].label));
		assert.ok(
			anchor.includes(
				`<span class="sr-only">${KIT_GUIDE_LINK[locale].newTab}</span>`,
			),
		);
		assert.match(anchor, /target="_blank"/);
		assert.match(anchor, /rel="noopener noreferrer"/);
		assert.doesNotMatch(html, /<summary\b|<details\b/);
		assert.ok(!html.includes(KIT_GUIDE[locale].holds));
	},
);
