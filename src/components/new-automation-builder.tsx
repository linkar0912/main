"use client";

import { useState, type ComponentProps } from "react";
import { useRouter } from "next/navigation";
import { AutomationBuilder } from "./automation-builder";
import { isSavedForm } from "./automation-builder/step-history";
import { clearAutomationsCache, useAutomations } from "./automation-list";
import { announceTurnedOn } from "./automation-record";
import { PlanNotice, usePlanRefusal } from "./plan-notice";
import { useHasUnsavedChanges } from "./unsaved-changes";

/** The builder on /automations/new. Once the automation is on, its own page opens and says so. */
export function NewAutomationBuilder(props: Omit<ComponentProps<typeof AutomationBuilder>, "onSaved">) {
  const router = useRouter();
  const { automations } = useAutomations();
  const refusal = usePlanRefusal("automations", automations.length);
  // What is already being written, or was saved from here, stays: the count
  // can arrive later than the first words, and it includes this one once saved.
  const [saved, setSaved] = useState(isSavedForm);
  const writing = useHasUnsavedChanges();
  if (refusal && !saved && !writing) return <section className="builder-card"><PlanNotice refusal={refusal} /></section>;
  return (
    <AutomationBuilder
      {...props}
      onSaved={(automation, intent) => {
        setSaved(true);
        // The list kept from before does not have it.
        clearAutomationsCache();
        if (intent !== "activate") return;
        announceTurnedOn(automation.id);
        router.push(`/automations/${encodeURIComponent(automation.id)}`);
      }}
    />
  );
}
