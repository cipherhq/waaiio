-- Keep the merchant support-message policies aligned with the existing UI.
-- The admin policy, service role access, table grants and rows are unchanged.
BEGIN;

ALTER POLICY "Business owners can view messages on own tickets"
  ON public.support_ticket_messages
  TO authenticated
  USING (
    is_internal IS FALSE
    AND ticket_id IN (SELECT id FROM public.support_tickets WHERE requester_id = auth.uid())
  );

ALTER POLICY "Business owners can add messages to own tickets"
  ON public.support_ticket_messages
  TO authenticated
  WITH CHECK (
    is_internal IS FALSE
    AND sender_id = auth.uid()
    AND ticket_id IN (SELECT id FROM public.support_tickets WHERE requester_id = auth.uid())
  );

COMMIT;
