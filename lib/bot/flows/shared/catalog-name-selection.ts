import { matchScore } from '../../fuzzy-match';
import { truncTitle } from '../../utils/truncate';
import { getFlowCopy } from '../flow-localization';
import type { ValidationResult } from '../types';

const ITEM_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_CHOICES = 3;
type NamedItem = { id: string; name: string };

export function isTypedCatalogName(input: string, mediaType?: string, verifiedVoiceTranscript = false): boolean {
  return (!mediaType || mediaType === 'text' || (mediaType === 'audio' && verifiedVoiceTranscript)) && input.length <= 256
    && /[\p{L}\p{N}]/u.test(input) && !ITEM_ID.test(input.trim());
}

function normalizedName(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function mentionsName(request: string, name: string): boolean {
  if (!request.includes(name)) return false;
  const literal = name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const separator = '[^\\p{L}\\p{M}\\p{N}]';
  return new RegExp('(?:^|' + separator + ')' + literal + '(?=$|' + separator + ')', 'u').test(request);
}

export function matchCatalogName<T extends NamedItem>(input: string, items: T[], allowNameInRequest = false) {
  const name = normalizedName(input);
  const candidates = items.map(item => ({ item, name: normalizedName(item.name) }));
  const exact = candidates.filter(candidate => candidate.name === name);
  if (exact.length === 1) return { selected: exact[0].item, choices: [] };
  if (exact.length > 1) return { selected: null, choices: exact.slice(0, MAX_CHOICES).map(candidate => candidate.item) };
  if (allowNameInRequest) {
    const named = candidates.filter(candidate => candidate.name.length >= 3 && mentionsName(name, candidate.name));
    if (named.length === 1) return { selected: named[0].item, choices: [] };
    if (named.length > 1) return { selected: null, choices: named.slice(0, MAX_CHOICES).map(candidate => candidate.item) };
  }
  if (name.length < 3) return { selected: null, choices: [] };

  const ranked = candidates.map(candidate => ({
    ...candidate,
    score: candidate.name.includes(name)
      ? 0
      : Math.abs(candidate.name.length - name.length) <= 3
        ? matchScore(name, candidate.name)
        : Infinity,
  }));
  const choices = ranked.filter(candidate => Number.isFinite(candidate.score))
    .sort((a, b) => a.score - b.score)
    .slice(0, MAX_CHOICES)
    .map(candidate => candidate.item);
  return { selected: null, choices };
}

export function catalogChoicePrompt<T extends NamedItem>(
  choices: T[],
  lang: string,
  describe: (item: T) => string,
  prioritizeDetail?: (item: T) => boolean,
): ValidationResult {
  const body = getFlowCopy(lang, 'directory.did_you_mean_title');
  return {
    valid: false,
    choicePrompt: {
      type: 'list',
      title: getFlowCopy(lang, 'nav.choose'),
      body,
      buttonLabel: getFlowCopy(lang, 'nav.view_options'),
      items: choices.map(item => {
        const title = truncTitle(item.name, 24);
        const nameDetail = title === item.name ? '' : item.name;
        const detail = describe(item);
        const parts = prioritizeDetail?.(item) ? [detail, nameDetail] : [nameDetail, detail];
        const description = parts.filter(Boolean).join(' · ');
        return { title, description: truncTitle(description, 72), postbackText: item.id };
      }),
    },
  };
}
