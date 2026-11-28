import React from "react";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { createInstance } from "i18next";
import { useTranslation } from "react-i18next";
import i18n from "./config";
import ar from "./locales/ar.json";
import en from "./locales/en.json";
import { FlightCard, type FlightData } from "../components/FlightCard";
import { TooltipProvider } from "../components/ui/tooltip";

function flatten(
  node: Record<string, unknown>,
  prefix = ""
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [segment, value] of Object.entries(node)) {
    const key = prefix ? prefix + "." + segment : segment;
    if (typeof value === "string") result[key] = value;
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(result, flatten(value as Record<string, unknown>, key));
    } else throw new Error("Unexpected non-text translation at " + key);
  }
  return result;
}
const catalogues = { ar: flatten(ar), en: flatten(en) };
const codes = ["ar", "en"] as const;
const suffix = /_(zero|one|two|few|many|other)$/;
const tokens = (s: string) =>
  [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map(m => m[1]).sort();
const cases = [
  [0, "zero"],
  [1, "one"],
  [2, "two"],
  [3, "few"],
  [11, "many"],
  [100, "other"],
] as const;

it("matches key families and interpolation variables across the two catalogues", () => {
  const families = (dict: Record<string, string>) =>
    [...new Set(Object.keys(dict).map(k => k.replace(suffix, "")))].sort();
  expect(families(catalogues.ar)).toEqual(families(catalogues.en));
  for (const [key, value] of Object.entries(catalogues.ar)) {
    if (!suffix.test(key) && Object.hasOwn(catalogues.en, key)) {
      expect(tokens(value), key).toEqual(tokens(catalogues.en[key]));
    }
  }
});

for (const lang of codes) {
  it("resolves and interpolates every " + lang + " catalogue leaf", () => {
    const dict = catalogues[lang];
    for (const [key, template] of Object.entries(dict)) {
      const variables = Object.fromEntries(
        tokens(template).map(k => [k, k === "count" ? 7 : "sample-" + k])
      );
      const result = i18n.t(key, {
        ...variables,
        lng: lang,
        returnDetails: true,
      });
      expect(result.usedLng, key).toBe(lang);
      expect(result.exactUsedKey.replace(suffix, ""), key).toBe(
        key.replace(suffix, "")
      );
      const selected = dict[result.exactUsedKey];
      expect(selected, key).toBeDefined();
      const expected = selected.replace(
        /\{\{\s*(\w+)\s*\}\}/g,
        (_, variable: string) => String(variables[variable])
      );
      expect(result.res, key).toBe(expected);
    }
  });
}

it("selects all six Arabic categories when forms are supplied", async () => {
  const engine = createInstance();
  const resources = Object.fromEntries(
    cases.map(([, category]) => ["seats_" + category, category])
  );
  await engine.init({
    resources: { ar: { translation: resources } },
    lng: "ar",
  });
  for (const [count, category] of cases)
    expect(engine.t("seats", { count })).toBe(category);
});

it("resolves an unconfigured language to the Arabic resource", async () => {
  await i18n.changeLanguage("fr-FR");
  expect(i18n.resolvedLanguage).toBe("ar");
  expect(i18n.t("home.hero.title")).toBe(ar.home.hero.title);
  expect(i18n.dir(i18n.resolvedLanguage)).toBe("rtl");
});

function Greeting({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <p data-testid="greeting">
      {t("splitPayment.payYourShareDescription", { name })}
    </p>
  );
}

for (const lang of codes) {
  it(
    "keeps the interpolated passenger name as React text in " + lang,
    async () => {
      const name = "Sam <Guest> & 'Omar' {{reference}}";
      await i18n.changeLanguage(lang);
      render(<Greeting name={name} />);
      const text = screen.getByTestId("greeting");
      expect(text.textContent).toBe(
        catalogues[lang]["splitPayment.payYourShareDescription"].replace(
          "{{name}}",
          name
        )
      );
      expect(text.childElementCount).toBe(0);
    }
  );
}

const flight: FlightData = {
  id: 1,
  flightNumber: "SV123",
  status: "scheduled",
  airline: { id: 1, code: "SV", name: "Test Airline", logo: null },
  origin: {
    id: 1,
    code: "RUH",
    name: "Riyadh",
    city: "Riyadh",
    timezone: "Asia/Riyadh",
  },
  destination: {
    id: 2,
    code: "DXB",
    name: "Dubai",
    city: "Dubai",
    timezone: "Asia/Dubai",
  },
  departureTime: new Date("2026-11-15T20:30:00Z"),
  arrivalTime: new Date("2026-11-15T22:15:00Z"),
  economyPrice: 123456,
  businessPrice: 300000,
  economyAvailable: 3,
  businessAvailable: 5,
};
async function showFlight(language: string) {
  await i18n.changeLanguage(language);
  render(
    <TooltipProvider>
      <FlightCard flight={flight} />
    </TooltipProvider>
  );
}

for (const lang of codes) {
  it(
    "formats the price, duration, airport-local times and next-day arrival in " +
      lang,
    async () => {
      await showFlight(lang);
      const locale = lang === "ar" ? "ar-SA" : "en-US";
      expect(screen.getByTestId("economy-price").textContent).toContain(
        new Intl.NumberFormat(locale).format(1234.56)
      );
      expect(screen.getByTestId("departure-time").textContent).toBe("23:30");
      expect(screen.getByTestId("arrival-time").textContent).toBe("02:15+1");
      expect(screen.getByTestId("arrival-day-offset").textContent).toBe("+1");
      expect(screen.getByTestId("flight-duration").textContent).toBe(
        lang === "ar" ? "1س 45د" : "1h 45m"
      );
    }
  );
}

it.each(cases)(
  "uses the shipped Arabic seat form for %i (%s)",
  (count, category) => {
    const result = i18n.t("search.seatsAvailable", {
      lng: "ar",
      count,
      returnDetails: true,
    });
    expect(result.usedLng).toBe("ar");
    expect(result.exactUsedKey).toBe("search.seatsAvailable_" + category);
  }
);

for (const detected of ["ar-SA", "fr-FR"]) {
  it(
    "uses Arabic units for the resolved Arabic flight card with " + detected,
    async () => {
      await showFlight(detected);
      expect(i18n.resolvedLanguage).toBe("ar");
      expect(screen.getByTestId("flight-duration").textContent).toBe("1س 45د");
    }
  );
}
