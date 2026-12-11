import {
  CSV_COLUMNS_ERROR,
  CSV_SIZE_ERROR,
  isPackageSize,
  parseCsvWeight,
  type PackageSize,
} from '@/lib/products/package';
import type { ItemTaxFieldsValue } from '@/components/dashboard/ItemTaxFields';

export interface OptionGroup {
  name: string;
  values: string[];
}

export interface ProductVariant {
  id?: string;
  label: string;
  price: number;
  stock_quantity: number | null;
  sku: string;
  is_active: boolean;
  sort_order: number;
  image_url?: string | null;
  options?: Record<string, string>;
}

export interface ProductAddon {
  id?: string;
  product_id: string | null;
  name: string;
  description: string | null;
  price: number;
  price_type: 'fixed' | 'per_unit' | 'quote';
  unit_label: string | null;
  min_quantity: number | null;
  max_quantity: number | null;
  is_required: boolean;
  is_negotiable: boolean;
  is_active: boolean;
  sort_order: number;
}

export const EMPTY_ADDON: Omit<ProductAddon, 'sort_order'> = {
  product_id: null,
  name: '',
  description: null,
  price: 0,
  price_type: 'fixed',
  unit_label: null,
  min_quantity: null,
  max_quantity: null,
  is_required: false,
  is_negotiable: false,
  is_active: true,
};

export interface VolumeDiscountRule {
  id?: string;
  product_id: string | null;
  name: string;
  min_quantity: number;
  max_quantity: number | null;
  discount_type: 'percentage' | 'fixed_per_unit' | 'fixed_total';
  discount_value: number;
  is_active: boolean;
  sort_order: number;
}

export const EMPTY_DISCOUNT: Omit<VolumeDiscountRule, 'sort_order'> = {
  product_id: null,
  name: '',
  min_quantity: 10,
  max_quantity: null,
  discount_type: 'percentage',
  discount_value: 0,
  is_active: true,
};

export interface Product extends ItemTaxFieldsValue {
  id: string;
  name: string;
  description: string | null;
  price: number;
  image_url: string | null;
  /** Up to 3 additional image URLs beyond the primary image_url */
  gallery_urls: string[];
  category: string | null;
  stock_quantity: number | null;
  is_active: boolean;
  sort_order: number;
  track_inventory: boolean;
  low_stock_threshold: number;
  refundable: boolean;
  allow_promo: boolean;
  has_variants: boolean;
  shipping_cost: number | null;
  min_order_qty: number;
  variant_options?: OptionGroup[];
  catalog_synced_at?: string | null;
  /** M555: ISO weekdays on sale (1 = Mon ... 7 = Sun); null/empty = every day */
  available_days?: number[] | null;
  /** M555: first / last day on sale (YYYY-MM-DD); null = no limit */
  available_from?: string | null;
  available_until?: string | null;
  /** M614: package size for delivery riders; null = not set */
  package_size?: PackageSize | null;
  /** M614: one item, packed, in grams (100-1,000,000); null = not set */
  weight_grams?: number | null;
  /** Form only, never saved: the text in the weight box once the shop types in it (see PackageFields). */
  weight_input?: string;
}

export interface CatalogSyncLog {
  id: string;
  catalog_id: string;
  synced_count: number;
  failed_count: number;
  error_message: string | null;
  status: 'pending' | 'success' | 'partial' | 'failed';
  created_at: string;
}

export const EMPTY_PRODUCT: Omit<Product, 'id'> = {
  name: '',
  description: null,
  price: 0,
  image_url: null,
  gallery_urls: [],
  category: null,
  stock_quantity: null,
  is_active: true,
  sort_order: 0,
  track_inventory: false,
  low_stock_threshold: 5,
  refundable: false,
  allow_promo: false,
  has_variants: false,
  shipping_cost: null,
  min_order_qty: 1,
  variant_options: [],
  available_days: null,
  available_from: null,
  available_until: null,
  package_size: null,
  weight_grams: null,
};

export const EMPTY_VARIANT: ProductVariant = {
  label: '',
  price: 0,
  stock_quantity: null,
  sku: '',
  is_active: true,
  sort_order: 0,
  image_url: null,
  options: {},
};

export type ViewMode = 'list' | 'add' | 'edit' | 'bulk' | 'weekly';

// ── Helpers ──

export function generateCombinations(groups: OptionGroup[]): Record<string, string>[] {
  const validGroups = groups.filter(g => g.name.trim() && g.values.length > 0);
  if (validGroups.length === 0) return [];
  return validGroups.reduce<Record<string, string>[]>(
    (combos, group) => {
      if (combos.length === 0) return group.values.map(v => ({ [group.name]: v }));
      const result: Record<string, string>[] = [];
      for (const combo of combos) {
        for (const value of group.values) {
          result.push({ ...combo, [group.name]: value });
        }
      }
      return result;
    }, []
  );
}

export function optionsKey(options: Record<string, string>): string {
  return Object.entries(options).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join('|');
}

export function labelFromOptions(options: Record<string, string>): string {
  return Object.values(options).join(' / ');
}

// ── CSV helpers ──
/** Set on a parsed row (a key no header can have) when its fields may not line up with the header (M614, W14). */
export const CSV_EXTRA_FIELDS = '#extra_fields';

export function parseCSV(text: string): Record<string, string>[] {
  const lines = text.trim().split('\n').filter(l => l.trim());
  if (lines.length < 2) return [];
  // M614: a "Weight (kg)" heading (as in the preview) cleans to "weightkg" and is read as weight_kg.
  const headers = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/[^a-z_]/g, '')).map(h => (h === 'weightkg' ? 'weight_kg' : h));
  // M614: this reader splits on every comma, even inside quotes, so a comma inside a value shifts the columns.
  // When the file has the size or weight_kg column, a row is flagged (W14) unless it has exactly the header's
  // number of fields and no double quote. A comma inside a value either adds a field or, when trailing columns
  // are left off, keeps the count equal; quotes are the only way to mean a comma inside a value and this reader
  // cannot honour them. So in such a file a row is read only when every column lines up, and a shifted value is
  // never saved as a size or weight. Files without the new columns are read exactly as before.
  const hasPackageColumns = headers.includes('size') || headers.includes('weight_kg');
  return lines.slice(1).map(line => {
    const values = line.split(',').map(v => v.trim().replace(/^"|"$/g, ''));
    const row: Record<string, string> = {};
    headers.forEach((h, i) => { row[h] = values[i] || ''; });
    if (hasPackageColumns && (values.length !== headers.length || line.includes('"'))) row[CSV_EXTRA_FIELDS] = '1';
    return row;
  });
}

export interface CSVProductRow {
  name: string;
  price: number;
  description?: string;
  category?: string;
  stock_quantity?: number;
  /** M614: only present when the file's size column has a value */
  package_size?: PackageSize;
  /** M614: only present when the file's weight_kg column has a value (kg → grams) */
  weight_grams?: number;
  /** M614: why this row is refused (W11, W12, W14); a refused row is shown in the preview and never sent */
  error?: string;
}

export function mapCSVRow(row: Record<string, string>): CSVProductRow {
  const mapped: CSVProductRow = {
    name: (row.name || row.product || row.item || '').trim(),
    price: parseFloat(row.price || row.amount || '0') || 0,
    description: (row.description || row.desc || '').trim() || undefined,
    category: (row.category || row.type || '').trim() || undefined,
    stock_quantity: (row.stock || row.quantity || row.qty) ? parseInt(row.stock || row.quantity || row.qty) : undefined,
  };
  if (row[CSV_EXTRA_FIELDS]) return { ...mapped, error: CSV_COLUMNS_ERROR };
  const size = (row.size || '').trim().toLowerCase();
  if (size) {
    if (!isPackageSize(size)) return { ...mapped, error: CSV_SIZE_ERROR };
    mapped.package_size = size;
  }
  const weight = parseCsvWeight(row.weight_kg || '');
  if (!weight.ok) return { ...mapped, error: weight.error };
  if (weight.grams !== null) mapped.weight_grams = weight.grams;
  return mapped;
}

/** The rows sent to /api/products/bulk: refused rows stay out, and the error field is never sent. */
export function importableRows(rows: CSVProductRow[]): Omit<CSVProductRow, 'error'>[] {
  return rows.filter(r => !r.error).map(r => {
    const rest = { ...r };
    delete rest.error;
    return rest;
  });
}
