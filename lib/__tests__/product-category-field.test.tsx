// @vitest-environment jsdom
/**
 * Product form category: pick an existing category, or "+ Add new category"
 * to type one. A typed name matching an existing one uses that spelling.
 */
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import CategoryField from '@/app/dashboard/products/components/CategoryField';

let latest = '';

function Harness({ initial, categories }: { initial: string; categories: (string | null)[] }) {
  const [v, setV] = useState(initial);
  latest = v;
  return <CategoryField value={v} categories={categories} onChange={setV} />;
}

afterEach(cleanup);

const select = () => screen.getByLabelText('Category') as HTMLSelectElement;
const optionLabels = () => Array.from(select().options).map(o => o.textContent);

describe('CategoryField', () => {
  it('lists existing categories (sorted, no blanks or repeats) with No category and Add new', () => {
    render(<Harness initial="" categories={['Signature Oils', null, 'Body Butter', 'Signature Oils', ' ']} />);
    expect(select().tagName).toBe('SELECT');
    expect(optionLabels()).toEqual(['No category', 'Body Butter', 'Signature Oils', '+ Add new category']);
  });

  it('picking an existing category sets it', () => {
    render(<Harness initial="" categories={['Signature Oils', 'Body Butter']} />);
    fireEvent.change(select(), { target: { value: 'Signature Oils' } });
    expect(latest).toBe('Signature Oils');
    expect(select().value).toBe('Signature Oils');
  });

  it('Add new opens a box; a new name is kept, trimmed', () => {
    render(<Harness initial="Body Butter" categories={['Body Butter']} />);
    fireEvent.change(select(), { target: { value: '__add_new_category__' } });
    const input = screen.getByLabelText('Category') as HTMLInputElement;
    expect(input.tagName).toBe('INPUT');
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: '  Gift Sets ' } });
    fireEvent.blur(input);
    expect(latest).toBe('Gift Sets');
  });

  it('a typed name matching an existing category uses the existing spelling and returns to the list', () => {
    render(<Harness initial="" categories={['Signature Oils']} />);
    fireEvent.change(select(), { target: { value: '__add_new_category__' } });
    const input = screen.getByLabelText('Category');
    fireEvent.change(input, { target: { value: 'signature oils ' } });
    fireEvent.blur(input);
    expect(latest).toBe('Signature Oils');
    expect(select().value).toBe('Signature Oils');
  });

  it('inner spaces count as the same name', () => {
    render(<Harness initial="" categories={['Signature Oils']} />);
    fireEvent.change(select(), { target: { value: '__add_new_category__' } });
    const input = screen.getByLabelText('Category');
    fireEvent.change(input, { target: { value: 'Signature   oils' } });
    fireEvent.blur(input);
    expect(latest).toBe('Signature Oils');
  });

  it('backing out of Add new puts the product\'s category back', () => {
    render(<Harness initial="Body Butter" categories={['Body Butter', 'Signature Oils']} />);
    fireEvent.change(select(), { target: { value: '__add_new_category__' } });
    expect(latest).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Choose an existing category instead' }));
    expect(latest).toBe('Body Butter');
    expect(select().value).toBe('Body Butter');
  });

  it('"Choose an existing category instead" goes back to the list', () => {
    render(<Harness initial="" categories={['Signature Oils']} />);
    fireEvent.change(select(), { target: { value: '__add_new_category__' } });
    fireEvent.click(screen.getByRole('button', { name: 'Choose an existing category instead' }));
    expect(select().tagName).toBe('SELECT');
    expect(latest).toBe('');
  });

  it('a business with no categories yet types the first one', () => {
    render(<Harness initial="" categories={[]} />);
    const input = screen.getByLabelText('Category') as HTMLInputElement;
    expect(input.tagName).toBe('INPUT');
    expect(screen.queryByRole('button', { name: 'Choose an existing category instead' })).toBeNull();
    fireEvent.change(input, { target: { value: 'Oils' } });
    expect(latest).toBe('Oils');
  });

  it('keeps a saved category that is not in the list selectable', () => {
    render(<Harness initial="Old Range" categories={['Signature Oils']} />);
    expect(select().value).toBe('Old Range');
    expect(optionLabels()).toContain('Old Range');
  });

  it('restores the previous product category even when the typed text matches another category', () => {
    render(<Harness initial="Body Butter" categories={['Body Butter', 'Signature Oils']} />);
    fireEvent.change(select(), { target: { value: '__add_new_category__' } });
    const input = screen.getByLabelText('Category');
    fireEvent.change(input, { target: { value: 'signature oils' } });
    const cancel = screen.getByRole('button', { name: 'Choose an existing category instead' });
    fireEvent.blur(input, { relatedTarget: cancel });
    fireEvent.click(cancel);
    expect(select().value).toBe('Body Butter');
  });

  it('keeps the product category input ID and examples and allows a name resembling the add action', () => {
    render(<Harness initial="" categories={['__add_new_category__']} />);
    expect(select().id).toBe('product-category');
    fireEvent.change(select(), { target: { value: '__add_new_category__' } });
    expect(latest).toBe('__add_new_category__');
    const addOption = screen.getByRole('option', { name: '+ Add new category' }) as HTMLOptionElement;
    fireEvent.change(select(), { target: { value: addOption.value } });
    const input = screen.getByLabelText('Category') as HTMLInputElement;
    expect(input.tagName).toBe('INPUT');
    expect(input.placeholder).toContain('Food, Drinks, Accessories');
    expect(input.getAttribute('maxlength')).toBeNull();
  });
});
