import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { llmsText } from './content';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

export async function GET() {
  return new Response(llmsText(await ownNumberOpenToEveryone()), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
