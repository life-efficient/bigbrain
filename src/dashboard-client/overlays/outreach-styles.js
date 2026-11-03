export const outreachStyles = `
.outreach-page { width:100%; max-width:none; margin:0 auto; padding:12px 4px 32px; gap:16px; display:flex; flex-direction:column; overflow:hidden; box-sizing:border-box; }
.outreach-page > .outreach-heading,.outreach-page > .outreach-toolbar,.outreach-page > .outreach-error { flex-shrink:0; }
.outreach-heading { display:flex; align-items:center; justify-content:space-between; gap:16px; }
.outreach-heading h1 { margin:0; font-size:26px; line-height:1.25; letter-spacing:-.035em; font-weight:600; }
.outreach-toolbar { display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
.outreach-toolbar h1 { margin:0 6px 0 0; font-size:22px; letter-spacing:-.035em; flex-shrink:0; }
.outreach-header-filters { flex:1; min-width:0; }
.outreach-header-filters:has(.outreach-stage-organization) { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
.outreach-header-filters:empty { min-width:0; }
.outreach-header-filters:has(> *) { min-width:340px; }
.outreach-header-filters .outreach-filters { flex-wrap:nowrap; gap:6px; }
.outreach-header-filters .outreach-search { flex:1 1 100px; min-width:90px; }
.outreach-header-filters .outreach-filters .shadcn-select-trigger { width:150px; min-width:140px; max-width:180px; white-space:nowrap; }
.outreach-toolbar > .graph-button { flex-shrink:0; margin-left:auto; }
.outreach-tabs { display:flex; min-width:0; overflow-x:auto; gap:4px; background:var(--surface); padding:4px; border-radius:9px; }
.outreach-tabs button { display:inline-flex; flex-shrink:0; align-items:center; gap:8px; padding:8px 9px; border:0; border-radius:6px; background:transparent; color:var(--muted); font:inherit; font-size:13px; cursor:pointer; }
.outreach-tabs button[aria-selected="true"] { background:var(--card); color:var(--ink); }
.outreach-tabs button:hover, .outreach-tabs button:focus-visible { color:var(--ink); background:var(--card); }
.outreach-tab-count { font-size:11px; font-variant-numeric:tabular-nums; background:var(--surface); border-radius:5px; padding:2px 5px; min-width:18px; text-align:center; }
.outreach-view { display:flex; flex-direction:column; flex:1; gap:14px; min-width:0; min-height:0; overflow:hidden; }
.outreach-view > .outreach-section-meta,.outreach-view > .outreach-filters { flex-shrink:0; }
.outreach-audiences,.outreach-prospects,.outreach-message-list,.outreach-directory { flex:1; min-height:0; overflow:auto; align-content:start; grid-auto-rows:max-content; }
.outreach-directory { display:grid; gap:12px; }
.outreach-entity { display:grid; gap:12px; padding:18px; border:1px solid var(--line); border-radius:10px; background:var(--card); min-width:0; }
.outreach-entity-compact { position:relative; display:flex; align-items:center; justify-content:space-between; gap:16px; padding:14px 16px; }
.outreach-entity-compact:hover,.outreach-entity-compact.selected { background:var(--surface); }
.outreach-entity-compact-copy { min-width:0; display:grid; gap:6px; }
.outreach-entity-compact-copy p { margin:0; font-size:12px; }
.outreach-contact-channels { display:flex; flex-wrap:wrap; align-items:center; gap:12px; position:relative; z-index:1; }
.outreach-contact-channels a { display:inline-flex; align-items:center; gap:4px; color:var(--muted); font-size:12px; text-decoration:none; }
.outreach-contact-channels a:hover { color:var(--ink); }
.outreach-contact-missing { font-size:12px; }
.outreach-entity-open { font-size:15px; font-weight:600; }
.outreach-entity-open::after { content:""; position:absolute; inset:0; }
.outreach-entity-open:hover { text-decoration:none; }
.outreach-entity-compact-review { position:relative; z-index:1; display:grid; gap:6px; flex-shrink:0; }
.outreach-entity-compact-review .outreach-card-heading,.outreach-entity-review-row { display:flex; align-items:center; justify-content:flex-end; gap:12px; }
.outreach-entity-detail { display:grid; gap:16px; }
.outreach-entity-detail h2 { margin:0; font-size:15px; }
@media(max-width:600px) { .outreach-entity-compact { flex-wrap:wrap; } .outreach-entity-compact-review { margin-left:auto; } }
.outreach-entity h2 { margin:0; font-size:16px; font-weight:600; }
.outreach-entity-relations,.outreach-affiliation-choices { display:grid; gap:8px; }
.outreach-entity-relation { display:flex; gap:10px; flex-wrap:wrap; align-items:baseline; font-size:13px; }
.outreach-entity-footer { display:flex; flex-wrap:wrap; gap:8px 18px; font-size:11px; color:var(--muted); border-top:1px solid var(--line); padding-top:12px; }
.outreach-section-meta { display:flex; justify-content:space-between; font-size:12px; color:var(--muted); font-variant-numeric:tabular-nums; }
.outreach-audiences { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; }
.outreach-audience-row { position:relative; min-width:0; }
.outreach-star { position:absolute; top:16px; right:14px; color:var(--muted); }
.outreach-star[aria-pressed="true"] { color:var(--ink); }
.outreach-audience { background:var(--card); border:1px solid var(--line); border-radius:10px; min-width:0; overflow:hidden; }
 .outreach-audience-browser { display:grid; grid-template-columns:minmax(0,1fr); flex:1; min-height:0; gap:16px; overflow:hidden; }
.outreach-audience-browser.has-selection { grid-template-columns:minmax(260px,1fr) minmax(340px,440px); }
.outreach-audience-card { position:relative; padding:14px 16px; display:grid; gap:6px; }
.outreach-audience-card:hover,.outreach-audience-card.selected { background:var(--surface); }
.outreach-audience-title-row { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.outreach-audience-card-meta { display:flex; align-items:center; justify-content:flex-end; gap:10px; margin-left:auto; flex-shrink:0; }
.outreach-audience-open { min-width:0; font-size:15px; font-weight:600; }
.outreach-audience-open::after { content:""; position:absolute; inset:0; }
.outreach-audience-star { position:relative; z-index:1; flex-shrink:0; width:24px; height:24px; padding:4px; color:var(--muted); }
.outreach-audience-star[aria-pressed="true"] { color:var(--ink); }
.outreach-audience-panel { min-width:0; padding:0; }
.outreach-audience-card-status { position:relative; z-index:1; }
.shadcn-select-trigger.outreach-audience-status-select { min-width:0; width:auto; min-height:24px; height:24px; gap:5px; font-size:11px; font-weight:500; line-height:16px; padding:2px 6px; border-radius:5px; }
.outreach-audience-status-select .shadcn-select-icon svg { width:12px; height:12px; }
.outreach-audience-panel h2 { margin:0; font-size:17px; }
.outreach-audience-panel > .outreach-description { margin-top:12px; }
.outreach-audience-panel .outreach-audience-details { margin:0; margin-top:16px; }

.outreach-audience-summary { display:flex; align-items:center; justify-content:space-between; gap:20px; padding:16px 60px 16px 18px; cursor:pointer; list-style:none; }
.outreach-audience-summary::-webkit-details-marker { display:none; }
.outreach-audience-summary:hover,.outreach-audience-summary:focus-visible { background:var(--surface); }
.outreach-audience-copy { display:grid; gap:4px; min-width:0; }
.outreach-audience-name { font-size:15px; line-height:1.4; font-weight:600; overflow-wrap:anywhere; }
.outreach-audience-count { flex-shrink:0; font-size:12px; color:var(--muted); font-variant-numeric:tabular-nums; }
.outreach-audience-details { display:grid; gap:14px; margin:0 18px; padding:16px 0; border-top:1px solid var(--line); }
.outreach-card-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.outreach-audience h2,.outreach-prospect h2 { font-size:17px; font-weight:600; line-height:1.4; margin:0; overflow-wrap:anywhere; letter-spacing:-.015em; }
.outreach-description,.outreach-fit { font-size:13px; line-height:1.65; color:var(--ink); margin:0; white-space:pre-wrap; overflow-wrap:anywhere; }
.outreach-description { color:var(--muted); }
.outreach-status { display:inline-flex; align-items:center; white-space:nowrap; font-size:11px; font-weight:500; line-height:1.5; padding:3px 8px; border-radius:5px; background:var(--surface); color:var(--muted); }
.outreach-status.active,.outreach-status.qualified { color:#9bceb4; background:rgba(95,157,124,.12); }
.outreach-status.priority { color:#e2c582; background:rgba(190,151,67,.14); }
.outreach-selection-comment.icon-button-ghost { background:var(--surface) !important; box-shadow:0 3px 12px #0005 !important; border-radius:6px; color:var(--ink); }
.outreach-status.pending { color:var(--ink); }
.outreach-criteria { margin:0; display:grid; gap:6px; }
.outreach-criteria dt { font-size:11px; font-weight:600; color:var(--muted); margin-top:6px; }
.outreach-criteria dd { margin:0; font-size:12px; line-height:1.65; white-space:pre-wrap; overflow-wrap:anywhere; }
.outreach-card-footer { margin-top:auto; padding-top:14px; border-top:1px solid var(--line); display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; }
.outreach-card-actions { display:flex; gap:5px; }
.outreach-icon-button { width:32px; height:32px; padding:0 !important; }
.outreach-text-button,.outreach-person-link { background:none; border:0; padding:0; color:var(--ink); font:inherit; text-align:left; cursor:pointer; }
.outreach-text-button { font-size:12px; }
.outreach-text-button span { color:var(--muted); }
.outreach-text-button:hover,.outreach-person-link:hover { text-decoration:underline; text-underline-offset:3px; }
.outreach-audience-card .outreach-audience-open:hover { text-decoration:none; }
.outreach-text-button:focus-visible,.outreach-person-link:focus-visible { color:var(--muted); }
.outreach-filters { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.outreach-filters .shadcn-select-trigger { max-width:300px; }
.outreach-search { display:flex; align-items:center; gap:8px; flex:1 1 200px; color:var(--muted); border:1px solid var(--line); border-radius:7px; padding:0 10px; background:var(--surface); min-width:180px; }
.outreach-search input { width:100%; min-width:0; background:none; color:var(--ink); border:0; height:36px; font:inherit; font-size:13px; }
.outreach-prospects { display:grid; gap:12px; }
.outreach-prospect { display:block; padding:20px; border:1px solid var(--line); border-radius:11px; background:var(--card); min-width:0; }
.outreach-prospect-main { flex:1; min-width:0; display:grid; gap:10px; }
.outreach-prospect-meta { display:flex; align-items:center; flex-wrap:wrap; gap:16px; color:var(--muted); font-size:11px; }
.outreach-prospect-meta a { display:inline-flex; align-items:center; gap:4px; color:var(--muted); }
.outreach-prospect-title { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.outreach-prospect-title h2 { min-width:0; }
.outreach-review-actions { display:flex; align-items:center; gap:5px; flex-shrink:0; }
.outreach-review-note { margin:0; background:var(--surface); padding:10px 12px; border-radius:6px; font-size:12px; line-height:1.6; white-space:pre-wrap; overflow-wrap:anywhere; }
.outreach-review-note span { display:block; font-size:10px; margin-bottom:4px; color:var(--muted); }
.outreach-empty { display:grid; justify-items:center; text-align:center; padding:56px 20px; color:var(--muted); border:1px solid var(--line); border-radius:12px; gap:12px; }
.outreach-empty h2 { margin:4px 0 0; font-size:17px; font-weight:500; color:var(--ink); }
.outreach-empty p { max-width:370px; font-size:13px; line-height:1.6; margin:0 0 6px; }
.outreach-error { display:flex; align-items:center; justify-content:space-between; gap:16px; padding:12px 14px; border-radius:8px; background:var(--surface); color:var(--danger,#ff9b9b); font-size:13px; }
.outreach-conflict { padding:12px; border:1px solid var(--line); border-radius:7px; background:var(--surface); }
.outreach-conflict p { margin:0 0 10px; font-size:12px; line-height:1.6; color:var(--muted); }
.outreach-inline-error { color:var(--danger,#ff9b9b); font-size:12px; line-height:1.6; margin:0; }
.outreach-loading { display:grid; grid-template-columns:minmax(0,1fr); gap:16px; }
.outreach-loading > div { height:88px; background:var(--surface); border:1px solid var(--line); border-radius:10px; opacity:.65; }
.outreach-modal-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.6); z-index:110; }
.outreach-modal { position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); width:min(560px,calc(100vw - 32px)); max-height:calc(100dvh - 48px); overflow-y:auto; box-sizing:border-box; padding:24px; border:1px solid var(--line); border-radius:14px; background:var(--panel,#181818); color:var(--ink,#ededed); z-index:111; box-shadow:0 24px 80px rgba(0,0,0,.35); }
.outreach-modal-head { display:flex; align-items:center; justify-content:space-between; gap:16px; }
.outreach-modal-head h2 { margin:0; font-size:19px; font-weight:600; letter-spacing:-.02em; }
.outreach-modal-description { font-size:12px; line-height:1.6; margin:8px 0 20px; color:var(--muted); }
.outreach-segments { display:grid; gap:10px; }
.outreach-segments strong { font-size:13px; }
.outreach-segment-definition { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:8px; align-items:end; }
.outreach-segment-definition > :last-child { grid-column:1/-1; }
.outreach-segment-options { min-width:0; border:0; margin:0; padding:0; }
.outreach-segment-options legend { padding:0; margin-bottom:5px; color:var(--muted); font-size:12px; }
.outreach-segment-options > div { display:flex; flex-wrap:wrap; gap:6px; }
.outreach-segment-options .graph-button { max-width:100%; overflow-wrap:anywhere; white-space:normal; }
.outreach-segment-options .graph-button[aria-pressed="true"] { background:var(--ink); color:var(--surface); }
.outreach-segment-summary { margin:0; }
.outreach-segment-filters { flex-shrink:0; padding:8px 0; }
.outreach-segment-filters summary { cursor:pointer; font-size:12px; }
.outreach-segment-filters .outreach-segments { padding-top:10px; max-height:25vh; overflow:auto; }
.outreach-archive-toggle { display:inline-flex; align-items:center; gap:6px; }
.outreach-editor-form { display:grid; gap:16px; }
.outreach-field { display:grid; gap:7px; min-width:0; font-size:12px; }
.outreach-field > span,.outreach-channel > span { color:var(--muted); font-size:12px; }
.outreach-field input,.outreach-field textarea { box-sizing:border-box; width:100%; min-width:0; border:1px solid var(--line); border-radius:7px; padding:10px 11px; background:var(--surface); color:var(--ink); font:inherit; font-size:13px; line-height:1.5; }
.outreach-field textarea { resize:none; min-height:64px; }
.outreach-field input:focus,.outreach-field textarea:focus { background:var(--card); }
.outreach-form-row { display:grid; grid-template-columns:1fr 1fr; gap:18px; }
.outreach-channel { display:grid; gap:9px; align-content:start; }
.outreach-channel strong { padding:8px 0; font-size:13px; font-weight:400; }
.outreach-modal-footer { display:flex; gap:8px; justify-content:flex-end; margin-top:6px; padding-top:16px; border-top:1px solid var(--line); }
.outreach-selected-person { display:flex; justify-content:space-between; align-items:center; gap:12px; background:var(--surface); padding:10px 12px; border-radius:7px; }
.outreach-selected-person strong { font-weight:500; font-size:13px; }
.outreach-person-results { border:1px solid var(--line); border-radius:7px; max-height:220px; overflow:auto; padding:4px; }
.outreach-person-results > button { display:grid; text-align:left; gap:4px; width:100%; border:0; background:none; color:var(--ink); padding:9px 10px; border-radius:5px; cursor:pointer; font:inherit; }
.outreach-person-results > button:hover,.outreach-person-results > button:focus-visible { background:var(--surface); }
.outreach-person-results strong { font-weight:500; font-size:13px; }
.outreach-person-results span { color:var(--muted); font-size:11px; line-height:1.5; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.outreach-person-results p { padding:7px 10px; margin:0; font-size:12px; }
.outreach-page :focus,.outreach-modal :focus,.outreach-modal:focus { outline:none; }
.outreach-page button:disabled,.outreach-modal button:disabled { opacity:.5; cursor:not-allowed; }
.outreach-page .graph-button,.outreach-modal .graph-button { display:inline-flex; align-items:center; justify-content:center; gap:6px; }
.outreach-page .graph-button svg,.outreach-modal .graph-button svg { flex-shrink:0; }

.outreach-templates { display:grid; gap:10px; padding-top:14px; border-top:1px solid var(--line); min-width:0; }
.outreach-template-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.outreach-template-heading h3 { margin:0; font-size:13px; font-weight:600; }
.outreach-template { border:1px solid var(--line); border-radius:8px; background:var(--surface); min-width:0; }
.outreach-template > summary { display:flex; align-items:center; justify-content:space-between; gap:12px; cursor:pointer; padding:12px 14px; list-style:none; }
.outreach-template > summary::-webkit-details-marker { display:none; }
.outreach-template > summary > span:first-child { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
.outreach-template > summary strong { font-size:13px; font-weight:500; }
.outreach-template > summary:focus-visible { background:var(--card); border-radius:8px; }
.outreach-template-content { display:grid; gap:12px; padding:0 14px 14px; }
.outreach-template-actions,.outreach-message-actions { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; }
.outreach-stats-wrap { overflow:auto; }
.outreach-template-stats { width:100%; border-collapse:collapse; font-size:11px; font-variant-numeric:tabular-nums; white-space:nowrap; }
.outreach-template-stats caption { text-align:left; font-size:12px; padding:4px 0 10px; color:var(--muted); }
.outreach-template-stats th,.outreach-template-stats td { padding:8px 12px; text-align:right; border-bottom:1px solid var(--line); }
.outreach-template-stats th { font-weight:500; color:var(--muted); }
.outreach-template-stats th:first-child,.outreach-template-stats td:first-child { padding-left:0; text-align:left; }
.outreach-template-stats th:last-child,.outreach-template-stats td:last-child { padding-right:0; }
.outreach-stats-note { font-size:11px; line-height:1.5; margin:0; color:var(--muted); }
.outreach-message-list { display:grid; gap:14px; }
.outreach-message-card { display:grid; gap:14px; padding:20px; border:1px solid var(--line); border-radius:10px; background:var(--card); min-width:0; }
.outreach-message-card.outreach-message-compact { padding:14px 16px; gap:10px; }
.outreach-message-detail { display:grid; gap:16px; }
.outreach-message-summary-actions { flex-wrap:wrap; justify-content:flex-end; }
.outreach-message-person { display:grid; gap:5px; min-width:0; }
.outreach-message-person button { font-size:15px; font-weight:600; }
.outreach-exact-message { margin:0; padding:14px; border-radius:7px; background:var(--surface); white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.65; font-size:13px; color:var(--ink); }
.outreach-template .outreach-exact-message { background:var(--card); }
.outreach-message-evidence { display:grid; gap:8px; }
.outreach-message-evidence p { margin:0; }
.outreach-evidence-link { display:inline-flex; align-items:center; gap:5px; font-size:11px; color:var(--muted); }
.outreach-review-history { border-top:1px solid var(--line); padding-top:12px; }
.outreach-review-history > summary { font-size:12px; color:var(--muted); cursor:pointer; }
.outreach-review-history > div { display:grid; gap:8px; padding:14px 0; }
.outreach-review-history > div + div { border-top:1px solid var(--line); }
.outreach-review-history strong { font-size:12px; font-weight:500; }
.outreach-review-history p { margin:0; }
.outreach-message-details h4 { font-size:11px; font-weight:500; color:var(--muted); margin:0; }
.outreach-workspace { width:100%; flex:1; min-height:0; overflow:hidden; display:grid; grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,1fr); gap:24px; align-items:stretch; }
.outreach-workspace.has-feedback { grid-template-columns:minmax(0,1fr) 310px; }
.outreach-workspace-main { min-width:0; min-height:0; display:flex; overflow:hidden; }
.outreach-feedback-panel { position:sticky; top:20px; max-height:calc(100dvh - 100px); overflow:auto; padding:18px; background:var(--card); border:1px solid var(--line); border-radius:10px; display:grid; gap:18px; }
.outreach-feedback-panel h2 { margin:0; font-size:16px; }
.outreach-feedback-panel p { margin:0; font-size:12px; line-height:1.6; white-space:pre-wrap; overflow-wrap:anywhere; }
.outreach-feedback-panel blockquote,.outreach-review-history blockquote { margin:0; border-left:2px solid var(--line); padding:6px 10px; font-size:12px; line-height:1.6; color:var(--muted); white-space:pre-wrap; overflow-wrap:anywhere; max-height:150px; overflow:auto; }
.outreach-feedback-list { display:grid; gap:14px; }
.outreach-feedback-item { display:grid; gap:10px; border-top:1px solid var(--line); padding-top:14px; }
.outreach-feedback-item strong { font-size:12px; font-weight:500; }
.outreach-annotatable { display:grid; gap:7px; min-width:0; }
.outreach-annotatable > p { user-select:text; cursor:text; }
.outreach-annotation-actions { display:flex; gap:14px; }
.outreach-annotation-actions button { display:inline-flex; align-items:center; gap:5px; color:var(--muted); font-size:11px; }
.outreach-template-reuse { display:grid; gap:12px; padding-bottom:16px; border-bottom:1px solid var(--line); }
.outreach-template-reuse p { margin:0; }
@media(max-width:1000px) { .outreach-workspace.has-feedback { grid-template-columns:minmax(0,1fr); } .outreach-feedback-panel { position:fixed; right:16px; top:90px; width:min(310px,calc(100vw - 64px)); z-index:100; box-shadow:0 12px 40px rgba(0,0,0,.3); } }
@media(max-width:640px) {
  .outreach-header-filters:has(> *) { flex-basis:100%; min-width:0; }
  .outreach-header-filters .outreach-filters { flex-wrap:wrap; }
  .outreach-page { padding:8px 0 24px; gap:18px; }
  .outreach-heading h1 { font-size:22px; }
  .outreach-template-heading { flex-wrap:wrap; }
  .outreach-message-card { padding:16px; }
  .outreach-tabs button { padding:8px 10px; }
  .outreach-toolbar { flex-wrap:wrap; gap:12px; }
  .outreach-toolbar > .graph-button { margin-left:auto; }
  .outreach-prospect { flex-direction:column; align-items:stretch; gap:16px; padding:16px; }
  .outreach-review-actions { flex-direction:row; justify-content:flex-end; }
  .outreach-filters .shadcn-select-trigger { flex:1; max-width:100%; min-width:140px; }
  .outreach-search { flex-basis:100%; }
  .outreach-audience-summary { padding:14px 54px 14px 14px; gap:12px; }
  .outreach-star { top:12px; right:10px; }
  .outreach-audience-details { margin:0 14px; }
  .outreach-modal { padding:20px; }
}
`;
