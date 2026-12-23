import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { NewAutomationBuilder } from "@/src/components/new-automation-builder";
import { parseNewAutomationTarget } from "@/src/lib/automation/new-automation-target";
import { getTemplateById } from "@/src/lib/automation/templates";

export const metadata = { title: "New automation · Linkar" };

type NewAutomationPageProps = {
  searchParams: Promise<{
    type?: string;
    template?: string;
    provider?: string;
    surface?: string;
    connection?: string;
    media?: string;
    account?: string;
  }>;
};

// The template picker modal (opened from every "New automation" button) is the
// only place that chooses a type or template now - landing here bare defaults
// straight to a blank classic builder instead of a second chooser page.
export default async function NewAutomationPage({ searchParams }: NewAutomationPageProps) {
  const params = await searchParams;
  const { type, template: templateId } = params;
  const classic = type !== "campaign";
  const template = templateId ? getTemplateById(templateId) : undefined;
  const setup = template?.setup;
  const target = parseNewAutomationTarget(params);
  return (
    <>
      <div className="page-wrap builder-wrap">
        <Link className="back-link" href="/automations">
          <ArrowLeft size={16} /> Back to automations
        </Link>
        <NewAutomationBuilder
          // Picking another template from here starts that one, not the open form.
          key={JSON.stringify(params)}
          variant={classic ? "classic" : "campaign"}
          templateTitle={setup ? template?.title : undefined}
          initialName={setup?.name}
          initialDefinition={setup?.definition}
          initialFacebookPageId={target.initialFacebookPageId}
          initialInstagramAccountId={target.initialInstagramAccountId}
          initialMediaIds={target.initialMediaIds}
        />
      </div>
    </>
  );
}
