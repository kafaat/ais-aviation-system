import React from "react";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import i18n from "./config";
import { LanguageSwitcher } from "../components/LanguageSwitcher";

for (const detected of ["ar-SA", "fr-FR"]) {
  it(
    "announces the language switch in the resolved interface language for " +
      detected,
    async () => {
      await i18n.changeLanguage(detected);
      expect(i18n.resolvedLanguage).toBe("ar");
      render(<LanguageSwitcher />);
      expect(screen.getByRole("button").getAttribute("aria-label")).toBe(
        "تغيير اللغة"
      );
    }
  );
}

it("renders the Arabic seat wording at representative category boundaries", () => {
  const expected = new Map([
    [0, "لا توجد مقاعد متاحة"],
    [1, "مقعد واحد متاح"],
    [2, "مقعدان متاحان"],
    [3, "3 مقاعد متاحة"],
    [10, "10 مقاعد متاحة"],
    [11, "11 مقعدًا متاحًا"],
    [99, "99 مقعدًا متاحًا"],
    [100, "عدد المقاعد المتاحة: 100"],
    [103, "103 مقاعد متاحة"],
  ]);
  for (const [count, text] of expected) {
    expect(
      i18n.t("search.seatsAvailable", { count, lng: "ar" }),
      String(count)
    ).toBe(text);
  }
});

it("renders singular and plural seat labels in English", () => {
  for (const [count, expected] of [
    [0, "0 seats available"],
    [1, "1 seat available"],
    [2, "2 seats available"],
  ] as const) {
    expect(i18n.t("search.seatsAvailable", { count, lng: "en" })).toBe(
      expected
    );
  }
});
