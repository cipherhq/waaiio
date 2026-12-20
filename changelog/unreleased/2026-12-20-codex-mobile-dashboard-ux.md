## 2026-12-20 — Mobile dashboard navigation and feature discovery

- Promoted the existing Add Features catalog link above collapsible navigation sections and labeled the existing disabled-capability shortcut list Available features. Preserved eligibility, managed Verify gating, rail navigation and catalog activation. The mobile drawer returns keyboard focus to its launcher.
- Added a native mobile Settings tab selector using the same selection and section-reset logic as the desktop tabs; existing Settings deep links remain supported.
- Moved the normal merchant dashboard's mobile Help and Ace AI launchers to the header, sized their panels to the mobile viewport, and supported explicit close and keyboard focus restoration. The impersonating dashboard still omits both controls.
- Updated only overview, order and product sales summary layouts, the catalog's unsaved-changes bar, and narrow order-reference wrapping. The existing metric values, capability save and transaction actions remain unchanged.
- Affected files: dashboard layout, Sidebar, FloatingHelp, Copilot, Settings page, capability catalog, overview and Orders pages, Product SalesAnalytics and scoped dashboard CSS. Regression risk includes navigation eligibility, tour anchors, small-screen input/panel reachability and sticky catalog actions; focused component tests cover navigation, Settings and support-panel behavior.
