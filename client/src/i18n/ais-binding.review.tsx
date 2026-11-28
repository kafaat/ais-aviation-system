import { useTranslation } from "react-i18next";
import i18n from "./config";

export function BookingTranslation({
  count,
  name,
}: {
  count: number;
  name: string;
}) {
  const { t } = useTranslation();
  const seats: string = t("search.seatsAvailable", { count });
  const greeting: string = t("splitPayment.payYourShareDescription", { name });
  return (
    <p dir={i18n.dir(i18n.resolvedLanguage)}>
      {seats} {greeting}
    </p>
  );
}
