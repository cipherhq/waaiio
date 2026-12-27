## 2026-12-27 — Website: the practice chat's list works like WhatsApp's own

**What changed**
- In the practice chat ("Now you. Try the chat."), tapping a row in a list no longer answers straight away. It puts a green tick on the row, as WhatsApp does. Tapping another row moves the tick.
- A green Send button at the bottom of the list sends the ticked row. Until a row is ticked, the list shows "Tap an item to select it" in its place.
- The list looks like the real one: its title is the words on the button that opened it ("Browse", not "Our Catalog"), the close button is on the right, a line sits under each row, and the empty circles are gone.
- Closing the list sends nothing, and it opens with no tick next time.
- With a keyboard, the arrow keys move the tick, and Tab goes from the rows to Send. Screen readers hear which row is ticked.

**Files**
- `components/marketing/PracticeChat.tsx` and `PracticeChat.module.css`
- `lib/__tests__/practice-chat.test.tsx` and `e2e/marketing.spec.ts`

**Affects**
- The practice chat on the home and Delivery pages. The reply buttons, the messages and the shop's side are unchanged. The real bot is not touched.

**What could break**
- A test that picks a row from this list must now tick it and then press Send.
