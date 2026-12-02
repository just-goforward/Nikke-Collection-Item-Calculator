import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "../i18n/locale";
import PreviewSupply from "./PreviewSupply";

const supply = { asOf: "2026-12-01T00:00:00.000Z", conditional: false,
  arrivals: [{ at: "2026-12-02T00:00:00.000Z", pieces: [1, 2, 3], cumulative: [1, 2, 3] }] } as const;
const render = (props: Parameters<typeof PreviewSupply>[0]) =>
  renderToString(createElement(I18nProvider, null, createElement(PreviewSupply, props)));

describe("PreviewSupply", () => {
  it("distinguishes a result's adopted table from the live table", () => {
    const adopted = render({ supply });
    const live = render({ live: { status: "current", value: supply } });
    expect(adopted).toContain('data-supply-role="adopted"');
    expect(live).toContain('data-supply-role="live"');
    const role = (html: string) => /data-testid="supply-role">([^<]+)</.exec(html)?.[1];
    expect(role(adopted)).toBeTruthy();
    expect(role(live)).toBeTruthy();
    expect(role(adopted)).not.toBe(role(live));
  });
});
