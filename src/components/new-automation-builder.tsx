"use client";

import type { ComponentProps } from "react";
import { useRouter } from "next/navigation";
import { AutomationBuilder } from "./automation-builder";
import { clearAutomationsCache } from "./automation-list";
import { announceTurnedOn } from "./automation-record";

/** The builder on /automations/new. Once the automation is on, its own page opens and says so. */
export function NewAutomationBuilder(props: Omit<ComponentProps<typeof AutomationBuilder>, "onSaved">) {
  const router = useRouter();
  return (
    <AutomationBuilder
      {...props}
      onSaved={(saved, intent) => {
        // The list kept from before does not have it.
        clearAutomationsCache();
        if (intent !== "activate") return;
        announceTurnedOn(saved.id);
        router.push(`/automations/${encodeURIComponent(saved.id)}`);
      }}
    />
  );
}
