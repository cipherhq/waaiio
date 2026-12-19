export interface VerifyAccess {
  active_contract: boolean;
  has_history: boolean;
  owner: boolean;
  can_create_line: boolean;
  can_generate: boolean;
  can_manage_existing: boolean;
  can_export: boolean;
}

export interface ProductLine {
  id: string;
  product_name: string;
  batch_label: string | null;
  made_on: string | null;
  made_at: string | null;
  best_before: string | null;
  best_before_precision: 'day' | 'month' | null;
  note: string | null;
  code_placement: 'hidden' | 'visible';
  flag_threshold: number;
  age_check: boolean;
  status: 'active' | 'archived';
  admission_generation: number;
}

export interface VerifyBatch {
  id: string;
  source: 'generated' | 'uploaded';
  status: 'pending' | 'validating' | 'inserting' | 'completed' | 'failed';
  total_rows: number;
  inserted_rows: number;
  error_count: number;
  error_rows: Array<{ row: number; reason: string }> | null;
  failure_reason: string | null;
  phase: string;
  validation_cursor: number;
  scan_cursor: number;
  scan_error_count: number;
  insertion_cursor: number;
  logical_void: boolean;
}

export interface MaskedItem {
  id: string;
  display_suffix: string;
  distinct_checkers: number;
  status: 'active' | 'void';
  review_state: string;
  flagged_at: string | null;
}

export interface ExportStatus {
  id: string;
  line_id?: string;
  batch_id: string | null;
  state: 'queued' | 'complete' | 'failed' | 'cleaned';
  expected_rows: number;
  exported_rows: number;
  expires_at: string;
  link_available: boolean;
}
