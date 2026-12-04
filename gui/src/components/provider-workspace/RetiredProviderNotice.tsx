import { useT } from "../../i18n/shared";
import { Notice } from "../../ui";
import { RETIRED_PROVIDER_GUIDE_URL } from "../../provider-workspace/retired-provider";

/** Translated reason a leftover removed-provider row cannot be used, with the replacement guide. */
export function RetiredProviderNotice() {
  const t = useT();
  return (
    <Notice tone="warn">
      {t("pws.retired.googleAntigravity")}{" "}
      <a href={RETIRED_PROVIDER_GUIDE_URL} target="_blank" rel="noopener noreferrer">{t("pws.retired.guideLink")}</a>
    </Notice>
  );
}
