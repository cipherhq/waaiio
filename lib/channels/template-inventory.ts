import type { MessageTemplate, MetaCloudService } from '@/lib/channels/meta-cloud';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
import { REQUIRED_TEMPLATES } from '@/lib/channels/capability-template-definitions';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '@/lib/channels/shared-approved-template-reference';

const MAX_TEMPLATE_PAGES = 20;
const INVENTORY_FIELDS = 'id,name,status,category,language,components,quality_score,parameter_format';

/** A complete account inventory or an error. Never infer absence from a partial page. */
export async function readCompleteTemplateInventory(
  cloud: Pick<MetaCloudService, 'getTemplates'>,
  signal: AbortSignal,
): Promise<MessageTemplate[]> {
  const templates: MessageTemplate[] = [];
  const ids = new Set<string>();
  const identities = new Set<string>();
  const cursors = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < MAX_TEMPLATE_PAGES; page++) {
    signal.throwIfAborted();
    const result = await cloud.getTemplates({ fields: INVENTORY_FIELDS, limit: 100, after, signal });
    signal.throwIfAborted();
    if (!Array.isArray(result?.data)) throw new Error('Invalid template inventory');
    for (const template of result.data) {
      if (typeof template?.id !== 'string' || !template.id || typeof template.name !== 'string' || !template.name
        || typeof template.language !== 'string' || !template.language || typeof template.status !== 'string'
        || typeof template.category !== 'string' || !Array.isArray(template.components)
        || template.components.some(component => !component || typeof component.type !== 'string'
          || (component.buttons !== undefined && (!Array.isArray(component.buttons)
            || component.buttons.some(button => !button || typeof button.type !== 'string'))))) {
        throw new Error('Invalid template record');
      }
      const identity = JSON.stringify([template.name, template.language]);
      if (ids.has(template.id) || identities.has(identity)) throw new Error('Ambiguous template inventory');
      ids.add(template.id);
      identities.add(identity);
      templates.push(template);
    }
    if (result.paging != null && (typeof result.paging !== 'object' || Array.isArray(result.paging))) {
      throw new Error('Invalid template pagination');
    }
    if (result.paging?.next != null && typeof result.paging.next !== 'string') throw new Error('Invalid template pagination');
    if (!result.paging?.next) return templates;
    after = result.paging.cursors?.after;
    if (typeof after !== 'string' || !after || cursors.has(after) || !result.data.length) throw new Error('Invalid template pagination');
    cursors.add(after);
  }
  throw new Error('Template inventory page limit reached');
}

interface ContractComponent {
  type: string;
  format?: string;
  text?: string;
  buttons?: readonly { type: string; text: string; url?: string; phone_number?: string }[];
}
interface ContractShape {
  name: string;
  language: string;
  category: string;
  parameter_format?: string;
  components: readonly ContractComponent[];
}

type ContractOrigin = 'legacy_definition' | 'capability_definition' | 'shared_approved_reference';
interface ExpectedContract {
  definition: ContractShape;
  origin: ContractOrigin;
}

/** Compare observed shape only; neither matching nor provider approval authorizes a send. */
function templateShape(template: ContractShape): string {
  return JSON.stringify({
    category: template.category,
    parameterFormat: template.parameter_format ?? 'POSITIONAL',
    components: template.components.map(component => ({
      type: component.type,
      format: component.format ?? null,
      text: component.text ?? null,
      buttons: (component.buttons ?? []).map(button => ({
        type: button.type,
        text: button.text,
        url: button.url ?? null,
        phoneNumber: button.phone_number ?? null,
      })),
    })).sort((a, b) => a.type.localeCompare(b.type)),
  });
}

export function matchesTemplateDefinition(template: ContractShape, definition: ContractShape): boolean {
  return template.name === definition.name && template.language === definition.language
    && templateShape(template) === templateShape(definition);
}

function expectedContracts(): ExpectedContract[] {
  return [
    ...WAAIIO_TEMPLATES.map(definition => ({ definition, origin: 'legacy_definition' as const })),
    ...Object.values(REQUIRED_TEMPLATES).flat().map(definition => ({ definition, origin: 'capability_definition' as const })),
    ...SHARED_APPROVED_TEMPLATE_REFERENCE.map(definition => ({ definition, origin: 'shared_approved_reference' as const })),
  ];
}

export function observeTemplateReadiness(templates: readonly MessageTemplate[]) {
  const expected = expectedContracts();
  const rows = templates.map(template => {
    const candidates = expected.filter(({ definition }) => definition.name === template.name && definition.language === template.language);
    const matching = candidates.filter(({ definition }) => matchesTemplateDefinition(template, definition));
    return {
      id: template.id,
      name: template.name,
      language: template.language,
      category: template.category,
      providerStatus: template.status,
      contractMatch: candidates.length === 0 ? 'custom_or_untracked' : matching.length === 0 ? 'different_definition' : 'matching_definition',
      matches: [...new Set(matching.map(({ origin }) => origin))],
    };
  });
  const present = new Set(templates.map(template => JSON.stringify([template.name, template.language])));
  const missing = new Map<string, { name: string; language: string; expectedFrom: ContractOrigin[] }>();
  for (const { definition, origin } of expected) {
    const key = JSON.stringify([definition.name, definition.language]);
    if (present.has(key)) continue;
    const prior = missing.get(key);
    if (prior) {
      if (!prior.expectedFrom.includes(origin)) prior.expectedFrom.push(origin);
    } else {
      missing.set(key, { name: definition.name, language: definition.language, expectedFrom: [origin] });
    }
  }
  return { rows, missing: [...missing.values()] };
}
