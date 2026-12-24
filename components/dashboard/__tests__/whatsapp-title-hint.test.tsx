// @vitest-environment jsdom
/**
 * WhatsApp title hint (Owner 2026-11-29): a soft counter under the name fields
 * the bot shows as WhatsApp list titles. Renders the hint itself and the small
 * forms that carry it (product name, product category, ticket type edit) and
 * checks under / at / over the 24-character limit, that the preview equals the
 * bot's own shortening, and that saving is never blocked.
 */
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { WhatsAppTitleHint, previewTitle } from '@/components/dashboard/WhatsAppTitleHint';
import { truncTitle } from '@/lib/bot/utils/truncate';
import CategoryField from '@/app/dashboard/products/components/CategoryField';
import { TicketTypeEditForm } from '@/app/dashboard/events/TicketTypeEditForm';
import { AT, FITS, LONG, SHORT, expectHintFollows } from './title-hint-helpers';

vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: () => ({}) }) }));
vi.mock('@/components/dashboard/ItemTaxFields', () => ({ ItemTaxFields: () => null }));

const { default: ProductForm } = await import('@/app/dashboard/products/components/ProductForm');
const { EMPTY_PRODUCT } = await import('@/app/dashboard/products/components/types');

afterEach(cleanup);

describe('WhatsAppTitleHint', () => {
  it('shows nothing for an empty or blank name', () => {
    render(<WhatsAppTitleHint value="   " />);
    expect(screen.getByTestId('whatsapp-title-hint').textContent).toBe('');
  });

  it('under, at and over the limit; preview equals the bot truncTitle', () => {
    const { rerender } = render(<WhatsAppTitleHint value={SHORT} />);
    const hint = screen.getByTestId('whatsapp-title-hint');
    expect(hint.textContent).toBe(FITS(11));
    expect(hint.className).toContain('dark:text-gray-400');
    rerender(<WhatsAppTitleHint value={AT} />);
    expect(hint.textContent).toBe(FITS(24));
    rerender(<WhatsAppTitleHint value={LONG} />);
    expect(hint.textContent).toBe('37 / 24 — WhatsApp will show "Sunday Special: Jollof…". Shorten to fit.');
    expect(previewTitle(LONG, 24, 'word')).toBe(truncTitle(LONG, 24));
  });

  it('counts the trimmed name, the way it is saved', () => {
    render(<WhatsAppTitleHint value={`  ${AT}  `} />);
    expect(screen.getByTestId('whatsapp-title-hint').textContent).toBe(FITS(24));
  });

  it('counts UTF-16 length like the bot, and never splits an emoji in the word cut', () => {
    const name = 'Party Jollof 🎉🎉🎉🎉🎉🎉🎉';
    expect(name.length).toBe(27);
    render(<WhatsAppTitleHint value={name} />);
    const shown = truncTitle(name, 24);
    expect(screen.getByTestId('whatsapp-title-hint').textContent)
      .toBe(`27 / 24 — WhatsApp will show "${shown}". Shorten to fit.`);
    expect(/[\uD800-\uDBFF]…$/.test(shown)).toBe(false);
  });

  it('hard cut previews name.slice(0, 23) + "…"', () => {
    render(<WhatsAppTitleHint value={LONG} cut="hard" />);
    expect(screen.getByTestId('whatsapp-title-hint').textContent)
      .toBe('37 / 24 — WhatsApp will show "Sunday Special: Jollof …". Shorten to fit.');
  });
});

describe('product category field', () => {
  it('typing a new category shows the hint', () => {
    function Harness() {
      const [v, setV] = useState('');
      return <CategoryField value={v} categories={[]} onChange={setV} />;
    }
    render(<Harness />);
    expectHintFollows(screen.getByLabelText('Category'));
  });
});

describe('ticket type edit form', () => {
  it('editing the name shows the hint and Save stays enabled when over', () => {
    function Harness() {
      const [draft, setDraft] = useState<React.ComponentProps<typeof TicketTypeEditForm>['draft']>({ id: 't1', name: 'VIP', price: 0, total_tickets: 10, sort_order: 0, is_active: true } as never);
      return <TicketTypeEditForm draft={draft} onChange={setDraft} onSave={() => {}} onCancel={() => {}} saved={false} minCapacity={0} busy={false} error={null} />;
    }
    render(<Harness />);
    expectHintFollows(screen.getByLabelText('Name'));
    expect((screen.getByRole('button', { name: /save/i }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('product form', () => {
  it('product name shows the hint and Save stays enabled when over', () => {
    const noop = () => {};
    function Harness() {
      const [form, setForm] = useState({ ...EMPTY_PRODUCT });
      const props = {
        view: 'add' as const, form, setForm, saving: false, uploadingImage: false, imagePreview: null,
        imageInputRef: { current: null }, handleImageSelect: noop, handleSave: noop, handleDelete: noop, setView: noop,
        curr: '₦', labels: { personLabelPlural: 'Customers' }, business: { id: 'b1' }, country: 'NG' as const, categories: [],
        galleryUploading: false, galleryError: null, handleGalleryUpload: noop, handleGalleryRemove: noop,
        handleGalleryReorder: noop, handlePromoteToGallery: noop, handleSetPrimary: noop,
        variants: [], setVariants: noop, deletedVariantIds: [], setDeletedVariantIds: noop, optionGroups: [], setOptionGroups: noop,
        bulkPrice: '', setBulkPrice: noop, variantImageFiles: {}, setVariantImageFiles: noop, variantImageRefs: { current: {} },
        isMultiAxis: false, handleGenerateVariants: noop, applyBulkPrice: noop, handleVariantImageSelect: noop,
        addons: [], setAddons: noop, deletedAddonIds: [], setDeletedAddonIds: noop, hasAddons: false, setHasAddons: noop,
        volumeDiscounts: [], setVolumeDiscounts: noop, deletedDiscountIds: [], setDeletedDiscountIds: noop,
        hasVolumeDiscounts: false, setHasVolumeDiscounts: noop,
        promoCodes: [], setPromoCodes: noop, promoCodesLoaded: true, setPromoCodesLoaded: noop,
      };
      return <ProductForm {...(props as unknown as React.ComponentProps<typeof ProductForm>)} />;
    }
    render(<Harness />);
    const input = screen.getByPlaceholderText("e.g. Jollof Rice, Men's T-Shirt, Movie Ticket");
    expectHintFollows(input);
    const save = screen.getAllByRole('button').find(b => /add product|save/i.test(b.textContent || '')) as HTMLButtonElement;
    expect(save).toBeTruthy();
    expect(save.disabled).toBe(false);
  });
});
