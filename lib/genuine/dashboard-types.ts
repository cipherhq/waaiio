export interface VerifyDashboardCounts {
  permissions: { can_export_data: boolean; can_reveal_contact: boolean; can_flag_action: boolean };
  business: { not_found_checks: number; not_found_reports: number; billable_checks: number };
  line: null | { line_id: string; codes_loaded: number; checks: number; genuine_first_checks: number; warnings: number; reports: number; flag_events: number; distinct_checkers: number; flagged_codes: number };
}
export interface VerifyFlagRow {
  id: string; product_line_id: string; batch_id: string; product_name: string; masked_code: string;
  distinct_checkers: number; first_checked_at: string; flagged_at: string; review_state: string;
  reviewed_at: string | null; dismissed_at: string | null; state_changed_at: string; status: string; reports: number;
}
export interface VerifyReportRow {
  id: string; item_code_id: string | null; product_line_id: string | null; product_name: string | null;
  masked_code: string | null; masked_phone: string | null; created_at: string; cleared_at: string | null;
  shop_text: string | null; location_lat: number | null; location_lng: number | null; contact_available: boolean;
}
export interface VerifyReportContact { report_id: string; phone: string; name: string | null }
