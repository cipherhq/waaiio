import type { MessageSender } from './message-sender';
import type { MetaCloudService } from './meta-cloud';
import { logger } from '@/lib/logger';

type TemplateCategory = 'utility' | 'marketing' | 'authentication';

// One lookup per channel account and template for the life of that account object (one request).
const categoryCache = new WeakMap<object, Map<string, Promise<TemplateCategory | null>>>();

/**
 * #1710: the template's approved Meta category on the sending account, or null when it is
 * unknown (not approved, not found, no account to ask, or Meta unreachable). The send guard
 * refuses a shop's template with no category, so a caller sends no template when this is null.
 */
export function templateCategory(cloud: MetaCloudService | null | undefined, templateName: string): Promise<TemplateCategory | null> {
  if (!cloud) return Promise.resolve(null);
  let byName = categoryCache.get(cloud);
  if (!byName) { byName = new Map(); categoryCache.set(cloud, byName); }
  let found = byName.get(templateName);
  if (!found) {
    found = import('@/lib/bot/automation/sealed-rule-actions')
      .then(m => m.resolveTemplateCategory(cloud, templateName))
      .catch(err => {
        logger.warn(`[SEND] Template ${templateName} category lookup failed; no template sent:`, err);
        return null;
      });
    byName.set(templateName, found);
  }
  return found;
}

/**
 * Send a business-initiated WhatsApp message with template fallback.
 *
 * Business-initiated messages (outside 24h window) require an approved
 * template to open the conversation. This helper:
 *
 * 1. Tries to send via template first (works outside 24h)
 * 2. If template succeeds, sends the actual content (buttons/text) as follow-up
 * 3. If no template available, sends content directly (only works within 24h)
 *
 * The template opens the conversation window, allowing follow-up messages.
 */

interface SendOptions {
  sender: MessageSender;
  /** The sending channel's account, to look up the template's category (#1710). None → no template. */
  cloud?: MetaCloudService | null;
  to: string;
  /** Template name to use for opening conversation */
  templateName: string;
  /** Template parameters (strings only) */
  templateParams: string[];
  /** The actual content to send after template opens the window */
  followUpFn?: (sender: MessageSender, to: string) => Promise<void>;
  /** If true, only send template (no follow-up) */
  templateOnly?: boolean;
}

export async function sendWithTemplate(opts: SendOptions): Promise<{ sent: boolean; messageId?: string }> {
  const { sender, to, templateName, templateParams, followUpFn, templateOnly } = opts;
  const messageCategory = sender.sendTemplate ? await templateCategory(opts.cloud, templateName) : null;

  // 1. Try template first (only with its category: the send guard refuses a template without one)
  if (sender.sendTemplate && messageCategory) {
    try {
      const result = await sender.sendTemplate({
        to,
        templateName,
        templateParams,
        messageCategory,
      });

      if (result.success !== false) {
        logger.debug(`[SEND] Template ${templateName} sent to ${to}`);

        // 2. Send follow-up content (template opened the 24h window)
        if (!templateOnly && followUpFn) {
          // Small delay to ensure template is delivered first
          await new Promise(resolve => setTimeout(resolve, 500));
          try {
            await followUpFn(sender, to);
          } catch (err) {
            logger.error(`[SEND] Follow-up after template failed for ${to}:`, err);
          }
        }

        return { sent: true, messageId: result.messageId };
      }
    } catch (err) {
      logger.warn(`[SEND] Template ${templateName} failed for ${to}:`, err);
    }
  }

  // 3. Fallback: send content directly (only works within 24h window)
  if (followUpFn) {
    try {
      await followUpFn(sender, to);
      return { sent: true };
    } catch (err) {
      logger.error(`[SEND] Direct send failed for ${to}:`, err);
    }
  }

  return { sent: false };
}
