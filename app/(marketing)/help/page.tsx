import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import HelpClient from './HelpClient';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

export default async function HelpPage() {
  return <HelpClient ownNumberOpen={await ownNumberOpenToEveryone()} />;
}
