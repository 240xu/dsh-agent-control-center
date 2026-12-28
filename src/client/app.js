/* ---------------------------------------------------------------------------
 * ACC app — the settings-section shell: one first-level entry ("Agent 控制台")
 * with an internal secondary navigation rendered from registered pages.
 * Concatenated last by scripts/build-client.mjs; must end with `apply`.
 * ------------------------------------------------------------------------- */

ACC.CSS = `
/* Every colour, radius, font and easing comes from the host theme; the
 * fallbacks are the host's light values so a missing variable still renders
 * sanely. No dark-mode branch is needed: the host overrides the same
 * --dsw-alias-* names on <body>.
 *
 * Scale: 11 caption / 12 label+table / 13 body / 14 card title / 20 page title.
 * Line height: 20 for 13px body, 22 for 14px titles, 28 for the page title.
 * Spacing rhythm is written in px (4/8/12/16/24): the host has no spacing
 * tokens by design.
 */
/* The palette is also declared on <body>: host dialogs portal their children
 * outside .acc-root, and the shared form/button/table classes must keep their
 * theme values there. The values are identical; .acc-root only wins by
 * specificity. Alias tokens resolve on <body> itself, where the host overrides
 * them, so both the light and the dark theme stay correct. */
body, .acc-root {
  --acc-fg: var(--dsw-alias-label-primary, #0f1115);
  --acc-fg-weak: var(--dsw-alias-label-secondary, #61666b);
  /* Text roles are pulled toward the theme's own text colour so the ratio
   * adapts to light AND dark without a dark-mode branch: on light surfaces
   * the mix darkens, on dark surfaces it lightens. The raw semantic colours
   * below are for borders, icons and fills only. */
  --acc-fg-faint: color-mix(in srgb, var(--dsw-alias-label-tertiary, #81858c) 82%, var(--dsw-alias-label-primary, #0f1115));
  --acc-card: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1, #fff));
  --acc-card-stroke: var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2, rgba(0, 0, 0, .1)));
  --acc-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06));
  --acc-active: var(--dsw-alias-interactive-bg-active, rgba(38, 49, 72, .1));
  --acc-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  --acc-border-strong: var(--dsw-alias-border-l4, rgba(0, 0, 0, .16));
  --acc-selected: var(--dsw-alias-border-selected, #adb2b8);
  /* Raw semantic colours: borders, icons, bars and tinted fills only. */
  --acc-accent: var(--dsw-alias-state-business-primary, #4176e6);
  --acc-danger: var(--dsw-alias-state-error-primary, #ec1313);
  --acc-warn: var(--dsw-alias-state-warn-primary, #f59e0b);
  --acc-success: var(--dsw-alias-state-success-primary, #22c55e);
  /* Readable text variants of the same hues (measured, see DESIGN2.md). */
  --acc-accent-text: color-mix(in srgb, var(--acc-accent) 70%, var(--dsw-alias-label-primary, #0f1115));
  --acc-danger-text: color-mix(in srgb, var(--acc-danger) 70%, var(--dsw-alias-label-primary, #0f1115));
  --acc-warn-text: color-mix(in srgb, var(--acc-warn) 55%, var(--dsw-alias-label-primary, #0f1115));
  --acc-success-text: color-mix(in srgb, var(--acc-success) 56%, var(--dsw-alias-label-primary, #0f1115));
  /* Primary action pair comes from the host's own button tokens, so the
   * foreground flips with the theme (white/black) and the pair stays AA. */
  --acc-primary-fill: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary, #0f1115));
  --acc-primary-fg: var(--dsw-alias-label-primary-foreground, #fff);
  --acc-primary-hover: var(--dsw-alias-button-primary-hover, color-mix(in srgb, var(--acc-primary-fill) 82%, var(--acc-primary-fg)));
  --acc-mask: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .35));
  --acc-elev: var(--dsw-elevation-panel, 0 0 0 .5px rgba(0, 0, 0, .16), 0 3px 8px rgba(0, 0, 0, .03));
  --acc-radius: var(--dsw-radius-md, 12px);
  --acc-radius-sm: var(--dsw-radius-sm, 8px);
  --acc-radius-xs: var(--dsw-radius-xs, 4px);
  --acc-ease: var(--ds-ease-in-out, cubic-bezier(.4, 0, .2, 1));
  --acc-fast: var(--ds-transition-duration-fast, .12s);
  --acc-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  --acc-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
}
.acc-root {
  color: var(--acc-fg);
  font: var(--dsw-font-xs-13, 13px/20px var(--acc-font));
  font-variant-numeric: tabular-nums;
  /* Emphasis stays at the 500 ceiling: a bare <strong> would render at 700 and
     outrank every deliberate title in the page. */
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  /* The host settings panel already scrolls and pads its content column;
   * only vertical rhythm belongs here (no height/overflow takeover). */
  padding: 8px 0;
  /* Safety net: a stray wide child must not create a page-level x-scroll.
   * clip (unlike hidden) does not become a scroll container, so the sticky
   * navigation still resolves against the settings column. */
  overflow-x: clip;
}
.acc-root strong, .acc-root b { font-weight: 500; }
/* The host does not set a global border-box, and portaled dialog content is
 * outside .acc-root — match every element that carries one of our classes. */
.acc-root *, [class^="acc-"], [class*=" acc-"] { box-sizing: border-box; }
/* The colour comes from the host token so the host's pointer-modality rule
 * (it sets --dsw-focus-ring-color: transparent) keeps suppressing mouse rings;
 * the width/style/offset are ours because dense controls need a tight ring. */
.acc-root :focus-visible {
  outline-style: solid;
  outline-width: var(--dsw-focus-ring-width, 2px);
  outline-color: var(--dsw-focus-ring-color, var(--acc-accent));
  outline-offset: 1px;
}

/* ---- header ------------------------------------------------------------- */
.acc-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px 16px; flex-wrap: wrap; }
.acc-header-text { min-width: 0; flex: 1 1 260px; }
/* Plugin identity as a breadcrumb eyebrow; the page name owns the H2. */
.acc-eyebrow { display: flex; align-items: center; gap: 6px; min-width: 0; margin-bottom: 4px; color: var(--acc-fg-faint); font: 500 11px/16px var(--acc-font); letter-spacing: .04em; }
.acc-eyebrow-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acc-title { margin: 0; color: var(--acc-fg); font: 500 20px/28px var(--acc-font); letter-spacing: -.01em; }
.acc-subtitle { margin: 4px 0 0; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); max-width: 60ch; }
.acc-header .acc-btn-ghost { height: 28px; padding: 0 8px; font-size: 12px; color: var(--acc-fg-weak); }
.acc-header .acc-btn-ghost .acc-icon { width: 14px; height: 14px; }

/* ---- single-row page navigation ---------------------------------------- */
.acc-console { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.acc-nav-simple { align-self: flex-start; max-width: 100%; }

/* ---- content ------------------------------------------------------------ */
.acc-content { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.acc-content-inner { display: flex; flex-direction: column; gap: 12px; min-width: 0; }

/* ---- cards -------------------------------------------------------------- */
.acc-card { display: flex; flex-direction: column; min-width: 0; border: .5px solid var(--acc-card-stroke); border-radius: var(--acc-radius); background: var(--acc-card); }
.acc-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap; padding: 10px 14px; border-bottom: .5px solid var(--acc-card-stroke); }
.acc-card-heading { display: flex; flex-direction: column; gap: 2px; flex: 1 1 280px; min-width: 0; }
.acc-card-title { margin: 0; color: var(--acc-fg); font: 500 14px/22px var(--acc-font); letter-spacing: -.005em; }
.acc-card-subtitle { margin: 0; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-card-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 0 1 auto; margin-inline-start: auto; }
.acc-card-body { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; min-width: 0; }
/* Collapsible block: the header is a real button so the state is announced. */
.acc-disclosure { display: flex; flex-direction: column; gap: 8px; }
.acc-disclosure-head {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 2px;
  border: 0; border-radius: var(--acc-radius-sm); background: transparent; color: var(--acc-fg); font: inherit;
  text-align: left; cursor: pointer;
}
.acc-disclosure-head:hover { background: var(--acc-hover); }
.acc-disclosure-head strong { font-weight: 500; }
.acc-disclosure-head:focus-visible { outline-width: var(--dsw-focus-ring-width, 2px); outline-style: solid; outline-color: var(--dsw-focus-ring-color, var(--acc-accent)); outline-offset: 3px; border-radius: var(--acc-radius); }
.acc-disclosure-caret { flex: none; color: var(--acc-fg-weak); font-size: 11px; line-height: 1; }
.acc-disclosure-body { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
/* The switch reads as one control with a state word, never colour alone. */
.acc-switch { min-width: 72px; justify-content: center; font-variant-numeric: tabular-nums; }

/* ---- toolbar & buttons -------------------------------------------------- */
.acc-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.acc-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  min-width: 0;
  padding: 0 10px;
  border: 1px solid var(--acc-border);
  border-radius: var(--acc-radius-sm);
  background: var(--acc-card);
  color: var(--acc-fg);
  font: 500 13px/20px var(--acc-font);
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--acc-fast) var(--acc-ease), border-color var(--acc-fast) var(--acc-ease), color var(--acc-fast) var(--acc-ease);
}
.acc-btn:hover:not(:disabled) { background: var(--acc-hover); border-color: var(--acc-border-strong); }
.acc-btn:active:not(:disabled) { background: var(--acc-active); }
.acc-btn-icon { flex: none; }
.acc-btn-primary { border-color: transparent; background: var(--acc-primary-fill); color: var(--acc-primary-fg); }
.acc-btn-primary:hover:not(:disabled) { background: var(--acc-primary-hover); border-color: transparent; }
.acc-btn-primary:active:not(:disabled) { background: color-mix(in srgb, var(--acc-primary-hover) 65%, var(--acc-primary-fill)); }
.acc-btn-danger { border-color: color-mix(in srgb, var(--acc-danger) 40%, transparent); background: transparent; color: var(--acc-danger-text); }
.acc-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--acc-danger) 8%, transparent); border-color: var(--acc-danger); }
.acc-btn-danger:active:not(:disabled) { background: color-mix(in srgb, var(--acc-danger) 14%, transparent); }
/* Disabled keeps a readable label: a neutral fill instead of fading coloured
 * text below half contrast. */
.acc-btn:disabled { background: var(--acc-hover); border-color: transparent; color: var(--acc-fg-weak); opacity: 1; cursor: not-allowed; }
.acc-btn-ghost { border-color: transparent; background: transparent; color: var(--acc-fg-weak); }
.acc-btn-ghost:hover:not(:disabled) { background: var(--acc-hover); border-color: transparent; color: var(--acc-fg); }

/* ---- badges ------------------------------------------------------------- */
.acc-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 7px;
  border: .5px solid transparent;
  border-radius: 999px;
  background: var(--acc-hover);
  color: var(--acc-fg-weak);
  font: 500 11px/1 var(--acc-font);
  letter-spacing: .02em;
  white-space: nowrap;
}
.acc-badge-neutral { background: var(--acc-hover); color: var(--acc-fg-weak); }
.acc-badge-info { background: color-mix(in srgb, var(--acc-accent) 12%, transparent); border-color: color-mix(in srgb, var(--acc-accent) 28%, transparent); color: var(--acc-accent-text); }
.acc-badge-success { background: color-mix(in srgb, var(--acc-success) 14%, transparent); border-color: color-mix(in srgb, var(--acc-success) 32%, transparent); color: var(--acc-success-text); }
.acc-badge-warn { background: color-mix(in srgb, var(--acc-warn) 16%, transparent); border-color: color-mix(in srgb, var(--acc-warn) 36%, transparent); color: var(--acc-warn-text); }
.acc-badge-danger { background: color-mix(in srgb, var(--acc-danger) 12%, transparent); border-color: color-mix(in srgb, var(--acc-danger) 30%, transparent); color: var(--acc-danger-text); }

/* ---- empty / loading / error states ------------------------------------ */
.acc-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 0;
  padding: 40px 24px;
  border: 1px dashed var(--acc-border);
  border-radius: var(--acc-radius);
  background: color-mix(in srgb, var(--acc-hover) 32%, transparent);
  text-align: center;
}
.acc-state-icon { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; margin-bottom: 2px; border-radius: 50%; background: var(--acc-hover); color: var(--acc-fg-faint); }
.acc-state-title { color: var(--acc-fg); font: 500 14px/22px var(--acc-font); }
.acc-state-hint, .acc-state-message { max-width: 56ch; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-state-message { word-break: break-word; }
.acc-state-code { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border: .5px solid color-mix(in srgb, var(--acc-danger) 30%, transparent); border-radius: 999px; background: color-mix(in srgb, var(--acc-danger) 8%, transparent); color: var(--acc-danger-text); font-family: var(--acc-mono); font-size: 11px; letter-spacing: .02em; }
.acc-state-action { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 8px; }
/* error: solid danger frame, left-aligned so long messages stay readable */
.acc-state-error {
  align-items: flex-start;
  justify-content: flex-start;
  text-align: left;
  border-style: solid;
  border-color: color-mix(in srgb, var(--acc-danger) 42%, transparent);
  background: color-mix(in srgb, var(--acc-danger) 5%, transparent);
}
.acc-state-error .acc-state-icon { width: 32px; height: 32px; background: color-mix(in srgb, var(--acc-danger) 12%, transparent); color: var(--acc-danger); }
.acc-state-error .acc-state-action { justify-content: flex-start; }
/* loading: no frame; a label plus skeleton rows reads as "content is coming" */
.acc-state-loading {
  align-items: stretch;
  justify-content: flex-start;
  gap: 10px;
  padding: 8px 0 16px;
  border: 0;
  background: transparent;
  text-align: left;
}

/* page-level loading: a bare, centered spinner — no frame, no skeletop padding */
.acc-state-center {
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 40px 0;
  text-align: center;
  color: var(--acc-fg-weak);
  font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font));
}
.acc-state-center .acc-loading-label { min-width: 0; }
.acc-loading-head { display: flex; align-items: center; gap: 8px; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-loading-label { min-width: 0; }
.acc-skeleton-stack { display: flex; flex-direction: column; gap: 8px; padding-top: 2px; }
.acc-skeleton {
  display: block;
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(90deg, var(--acc-hover) 25%, color-mix(in srgb, var(--acc-fg) 7%, transparent) 37%, var(--acc-hover) 63%);
  background-size: 220% 100%;
  animation: acc-shimmer 1.4s linear infinite;
}
.acc-spinner { flex: none; width: 14px; height: 14px; border: 2px solid var(--acc-border); border-top-color: var(--acc-accent); border-radius: 50%; animation: acc-spin .8s linear infinite; }
@keyframes acc-spin { to { transform: rotate(360deg); } }
@keyframes acc-shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }

/* ---- notices ------------------------------------------------------------ */
.acc-notice {
  position: relative;
  padding: 8px 12px 8px 14px;
  overflow: hidden;
  border: .5px solid color-mix(in srgb, var(--acc-accent) 22%, transparent);
  border-radius: var(--acc-radius-sm);
  background: color-mix(in srgb, var(--acc-accent) 6%, transparent);
  color: var(--acc-fg);
  font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font));
  overflow-wrap: anywhere;
}
.acc-notice::before { content: ''; position: absolute; inset-block: 0; inset-inline-start: 0; width: 3px; background: var(--acc-accent); }
.acc-notice-info { border-color: color-mix(in srgb, var(--acc-accent) 22%, transparent); background: color-mix(in srgb, var(--acc-accent) 6%, transparent); }
.acc-notice-warn { border-color: color-mix(in srgb, var(--acc-warn) 26%, transparent); background: color-mix(in srgb, var(--acc-warn) 9%, transparent); }
.acc-notice-warn::before { background: var(--acc-warn); }
.acc-notice-danger { border-color: color-mix(in srgb, var(--acc-danger) 30%, transparent); background: color-mix(in srgb, var(--acc-danger) 6%, transparent); }
.acc-notice-danger::before { background: var(--acc-danger); }
.acc-notice-success { border-color: color-mix(in srgb, var(--acc-success) 28%, transparent); background: color-mix(in srgb, var(--acc-success) 8%, transparent); }
.acc-notice-success::before { background: var(--acc-success); }

/* ---- tables ------------------------------------------------------------- */
.acc-table-wrap { max-width: 100%; overflow: auto; border: .5px solid var(--acc-card-stroke); border-radius: var(--acc-radius-sm); background: var(--acc-card); }
/* Long tables get their own scroll frame so the sticky header keeps the
 * column meaning visible; short tables keep flowing with the page. */
.acc-table-wrap.is-tall { max-height: min(60vh, 520px); }
.acc-table-wrap:focus-within { border-color: var(--acc-border-strong); }
.acc-table { width: 100%; border-collapse: separate; border-spacing: 0; font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-table th, .acc-table td { padding: 8px 10px; border-bottom: .5px solid var(--acc-border); text-align: left; vertical-align: top; }
.acc-table th { position: sticky; top: 0; z-index: 2; background: var(--acc-card); box-shadow: inset 0 -1px 0 var(--acc-card-stroke); color: var(--acc-fg-weak); font: 500 12px/18px var(--acc-font); white-space: nowrap; }
.acc-table tbody tr:nth-child(even) { background: color-mix(in srgb, var(--acc-hover) 50%, transparent); }
.acc-table tbody tr:hover { background: var(--acc-hover); }
.acc-table tbody tr:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--acc-accent)); outline-offset: -2px; }
.acc-table tbody tr:last-child td { border-bottom: 0; }
/* Table cells inherit the .acc-table td default alignment, so the helpers
 * are re-stated at cell specificity. */
.acc-align-right, .acc-table th.acc-align-right, .acc-table td.acc-align-right { text-align: right; font-variant-numeric: tabular-nums; }
.acc-cell-text { display: inline; }
.acc-cell-text.is-long { display: inline-block; max-width: min(34ch, 100%); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
.acc-cell-text.is-clip { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acc-cell-empty { color: var(--acc-fg-faint); }

/* ---- key/value list ----------------------------------------------------- */
.acc-kv { display: flex; flex-direction: column; margin: 0; font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-kv-row { display: grid; grid-template-columns: minmax(96px, 40%) minmax(0, 1fr); gap: 4px 16px; padding: 6px 0; border-bottom: .5px solid var(--acc-border); }
.acc-kv-row:first-child { padding-top: 0; }
.acc-kv-row:last-child { padding-bottom: 0; border-bottom: 0; }
.acc-kv-key { color: var(--acc-fg-weak); }
.acc-kv-value { margin: 0; min-width: 0; color: var(--acc-fg); word-break: break-word; }

/* ---- code --------------------------------------------------------------- */
.acc-code {
  margin: 0;
  padding: 10px 12px;
  max-height: 360px;
  overflow: auto;
  border: .5px solid var(--acc-card-stroke);
  border-radius: var(--acc-radius-sm);
  background: color-mix(in srgb, var(--acc-hover) 55%, transparent);
  font-family: var(--acc-mono);
  font-size: 11px;
  line-height: 18px;
  tab-size: 2;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ---- statistics --------------------------------------------------------- */
.acc-stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr)); gap: 12px; min-width: 0; }
.acc-stat-grid.is-compact { grid-template-columns: repeat(auto-fit, minmax(min(100%, 104px), 1fr)); }
.acc-stat-label { color: var(--acc-fg-weak); font: 500 12px/18px var(--acc-font); letter-spacing: .01em; }
.acc-stat-value { color: var(--acc-fg); font: 500 20px/28px var(--acc-font); font-variant-numeric: tabular-nums; letter-spacing: -.01em; }

/* ---- tabs --------------------------------------------------------------- */
.acc-tabs { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; padding: 2px; overflow-x: auto; border: .5px solid var(--acc-border); border-radius: var(--acc-radius-sm); background: var(--acc-hover); }
.acc-tab { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--acc-fg-weak); font: 500 12px/18px var(--acc-font); white-space: nowrap; cursor: pointer; transition: background-color var(--acc-fast) var(--acc-ease), color var(--acc-fast) var(--acc-ease); }
.acc-tab:hover { color: var(--acc-fg); background: color-mix(in srgb, var(--acc-card) 65%, transparent); }
.acc-tab.is-active, .acc-tab[aria-selected="true"], .acc-tab[aria-pressed="true"] { background: var(--acc-card); box-shadow: 0 0 0 .5px var(--acc-card-stroke); color: var(--acc-fg); }
.acc-tab:disabled { opacity: .45; cursor: not-allowed; }

/* Secondary filter row inside a page (More categories): same tokens but a
 * quieter underline treatment so it never reads as a second primary nav. */
.acc-subtabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; width: 100%; max-width: 100%; padding: 0; border: 0; border-bottom: .5px solid var(--acc-border); border-radius: 0; background: transparent; overflow: visible; }
.acc-subtabs .acc-tab { height: 30px; padding: 0 10px; border-radius: var(--acc-radius-sm) var(--acc-radius-sm) 0 0; background: transparent; box-shadow: none; }
.acc-subtabs .acc-tab:hover { background: var(--acc-hover); }
.acc-subtabs .acc-tab.is-active, .acc-subtabs .acc-tab[aria-selected="true"] { background: transparent; box-shadow: none; color: var(--acc-fg); border-bottom: 2px solid var(--acc-accent-text); margin-bottom: -1px; border-radius: 0; }

/* ---- selectable list ---------------------------------------------------- */
.acc-list { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.acc-list-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  min-width: 0;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: var(--acc-radius-sm);
  background: transparent;
  color: var(--acc-fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color var(--acc-fast) var(--acc-ease), border-color var(--acc-fast) var(--acc-ease);
}
.acc-list-item:hover { background: var(--acc-hover); }
.acc-list-item:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--acc-accent)); outline-offset: -2px; }

/* ---- proportion bar ----------------------------------------------------- */
.acc-bar { display: flex; align-items: stretch; width: 100%; height: 6px; overflow: hidden; border-radius: 999px; background: color-mix(in srgb, var(--acc-fg) 8%, transparent); }
.acc-bar-fill { height: 100%; min-width: 2px; border-radius: 999px; background: var(--acc-accent); transition: width var(--ds-transition-duration, .2s) var(--acc-ease); }
.acc-bar-fill.is-warn { background: var(--acc-warn); }
.acc-bar-fill.is-danger { background: var(--acc-danger); }
.acc-bar-fill.is-success { background: var(--acc-success); }

/* ---- form fields -------------------------------------------------------- */
.acc-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.acc-label { color: var(--acc-fg-weak); font: 500 12px/18px var(--acc-font); }
.acc-select, .acc-input, .acc-textarea {
  min-height: 30px;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid var(--acc-border);
  border-radius: var(--acc-radius-sm);
  background: var(--acc-card);
  color: var(--acc-fg);
  font: var(--dsw-font-xs-13, 13px/20px var(--acc-font));
  transition: border-color var(--acc-fast) var(--acc-ease);
}
.acc-select:hover, .acc-input:hover, .acc-textarea:hover { border-color: var(--acc-border-strong); }
.acc-select:focus-visible, .acc-input:focus-visible, .acc-textarea:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--acc-accent)); outline-offset: 0; border-color: var(--acc-border-strong); }
.acc-select:disabled, .acc-input:disabled, .acc-textarea:disabled { opacity: .5; cursor: not-allowed; }
.acc-select[aria-invalid="true"], .acc-input[aria-invalid="true"], .acc-textarea[aria-invalid="true"] { border-color: var(--acc-danger); }
.acc-input { height: 30px; }
.acc-textarea { min-height: 96px; padding: 8px; resize: vertical; font-family: var(--acc-mono); font-size: 12px; line-height: 18px; }
.acc-input::placeholder, .acc-textarea::placeholder { color: var(--acc-fg-faint); }
.acc-select option { background: var(--acc-card); color: var(--acc-fg); }

/* ---- grids & utilities -------------------------------------------------- */
.acc-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 12px; min-width: 0; }
.acc-grid-fit { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr)); gap: 12px; min-width: 0; }
.acc-section-title { margin: 0; color: var(--acc-fg-faint); font: 500 11px/16px var(--acc-font); letter-spacing: .06em; text-transform: uppercase; }
.acc-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
.acc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.acc-muted { color: var(--acc-fg-weak); }
.acc-mono { display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; font-family: var(--acc-mono); font-size: 12px; font-variant-numeric: tabular-nums; }
.acc-grow { flex: 1 1 auto; min-width: 0; }

/* ---- sidebar daily usage chip ------------------------------------------ */
.acc-daily-chip { display: flex; align-items: center; min-width: 0; font-variant-numeric: tabular-nums; color: var(--acc-fg-weak); }
.acc-daily-chip.is-wide { gap: 6px; height: 28px; max-width: 100%; padding: 0 10px; overflow: hidden; font-size: 11px; }
.acc-daily-chip.is-narrow { justify-content: center; width: 100%; padding: 0; font-size: 10px; letter-spacing: -.2px; }
.acc-daily-chip .acc-daily-chip-main { flex: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acc-daily-chip .acc-daily-chip-strong { flex: none; font-weight: 500; white-space: nowrap; }

/* ---- Settings & About integrated hub ---------------------------------- */
.acc-about-hero { display: flex; align-items: center; justify-content: space-between; gap: 10px 14px; flex-wrap: wrap; padding: 10px 14px; border: 0.5px solid var(--acc-card-stroke); border-radius: var(--acc-radius); background: var(--acc-card); }
.acc-about-hero-main { min-width: 0; flex: 1 1 260px; }
.acc-about-logo { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: var(--acc-radius-sm); background: var(--acc-hover); color: var(--acc-fg); flex-shrink: 0; }
.acc-about-pane { min-width: 0; }
.acc-pref-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; min-width: 0; border-top: 0.5px solid var(--acc-border); }
.acc-pref-row:first-child { border-top: 0; }
.acc-pref-label { min-width: 0; flex: 1 1 180px; }
.acc-pref-controls { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; min-width: 0; }
.acc-pref-controls .acc-input { width: 110px; min-width: 0; max-width: 100%; }
.acc-pref-controls .acc-input-wide { width: 220px; }
.acc-pref-row.is-dirty { background: color-mix(in srgb, var(--acc-accent) 5%, transparent); border-radius: 6px; }
.acc-pref-savebar { position: sticky; bottom: 0; z-index: 2; display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding: 10px 14px; border: 0.5px solid var(--acc-card-stroke); border-radius: var(--acc-radius); background: var(--acc-card); box-shadow: 0 -2px 8px color-mix(in srgb, var(--acc-fg) 6%, transparent); }

/* ---- usage calendar heatmap ------------------------------------------- */
.acc-heatmap { display: block; width: 100%; max-width: 560px; height: auto; margin: 2px 0; }
.acc-heatmap rect { fill: color-mix(in srgb, var(--acc-fg) 8%, var(--acc-card)); }
.acc-heatmap rect[data-level="1"] { fill: color-mix(in srgb, var(--acc-accent) 26%, var(--acc-card)); }
.acc-heatmap rect[data-level="2"] { fill: color-mix(in srgb, var(--acc-accent) 46%, var(--acc-card)); }
.acc-heatmap rect[data-level="3"] { fill: color-mix(in srgb, var(--acc-accent) 68%, var(--acc-card)); }
.acc-heatmap rect[data-level="4"] { fill: var(--acc-accent); }
.acc-heatmap rect[data-unknown="true"] { opacity: .28; }
.acc-heatmap rect[data-selected="true"] { stroke: var(--acc-fg); stroke-width: 1.5; }
.acc-heatmap-range { width: 140px; max-width: 100%; height: 16px; margin: 0; accent-color: var(--acc-accent); }

/* ---- usage page responsive grids --------------------------------------- */
.acc-usage-page { container-type: inline-size; }
.acc-metric-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; align-items: stretch; min-width: 0; }
.acc-bucket-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; min-width: 0; }
@container (max-width: 420px) {
  .acc-metric-grid, .acc-bucket-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

/* ---- fallback dialog (only when the host Modal primitive is missing) ---- */
.acc-modal-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 16px; background: var(--acc-mask); animation: acc-fade-in .16s var(--acc-ease); }
.acc-temp-box {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  min-width: 0;
  padding: 8px 12px;
  border: .5px solid var(--acc-card-stroke);
  border-radius: var(--acc-radius-sm);
  background: var(--acc-card);
  color: var(--acc-fg);
}
/* Doubled class: the host Modal CSS module loads later in the document and
 * sets the same single-class width; equal specificity would let it win. */
.acc-host-modal.acc-host-modal { width: min(560px, 100%); max-height: 100%; }
.acc-host-modal > :last-child { flex-shrink: 0; }
.acc-host-modal-content {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.acc-modal { display: flex; flex-direction: column; width: min(560px, 100%); max-height: calc(100vh - 48px); overflow: hidden; border: .5px solid var(--acc-card-stroke); border-radius: var(--dsw-radius-lg, 16px); background: var(--acc-card); color: var(--acc-fg); box-shadow: var(--acc-elev); animation: acc-rise-in .16s var(--acc-ease); }
.acc-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: .5px solid var(--acc-card-stroke); }
.acc-modal-title { margin: 0; font: 500 15px/22px var(--acc-font); }
.acc-modal-body { display: flex; flex-direction: column; gap: 12px; padding: 16px; overflow: auto; }
.acc-modal-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: .5px solid var(--acc-card-stroke); }
@keyframes acc-fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes acc-rise-in { from { opacity: 0; transform: translateY(6px) scale(.99); } to { opacity: 1; transform: none; } }

/* ---- responsive backstops (real media queries; no JS layout measurement) - */
@media (max-width: 720px) {
  .acc-title { font-size: 18px; line-height: 26px; }
  .acc-state { padding: 32px 16px; }
  .acc-table th, .acc-table td { padding: 7px 8px; }
}
/* Narrow: the head stacks and its actions become a full-width row, so long
 * action sets do not squeeze the title into three lines. */
@media (max-width: 560px) {
  .acc-card-heading { flex-basis: 100%; }
  .acc-card-actions { width: 100%; justify-content: flex-start; margin-inline-start: 0; }
  .acc-btn, .acc-select, .acc-input { min-height: 32px; }
  .acc-btn { height: 32px; }
  .acc-input { height: 32px; }
  .acc-disclosure-head { padding: 6px 2px; }
  .acc-tab, .acc-subtabs .acc-tab { height: 32px; }
}
@media (max-width: 520px) {
  .acc-stat-value { font-size: 18px; line-height: 26px; }
  .acc-kv-row { grid-template-columns: minmax(84px, 38%) minmax(0, 1fr); }
  .acc-modal-head, .acc-modal-body, .acc-modal-footer { padding-inline: 12px; }
}
@media (prefers-reduced-motion: reduce) {
  .acc-root *, .acc-root *::before, .acc-root *::after { animation: none !important; transition: none !important; }
  .acc-modal, .acc-modal-backdrop { animation: none; }
}
`

const ACC_PAGE_STORAGE_KEY = 'dsh-acc:page'

/**
 * The one settings page. Owns the single-row page navigation only; each page
 * owns its data, loading/error/empty states and confirmations.
 * @param {{ t: (key: string, values?: Record<string, string | number>) => string }} props
 */
function AccSection(props) {
  const t = props.t
  const pages = ACC.consolePages()
  const rootRef = useRef(null)
  const [activeId, setActiveId] = useState(() => {
    try {
      const stored = localStorage.getItem(ACC_PAGE_STORAGE_KEY)
      if (stored !== null && pages.some((page) => page.id === stored)) return stored
    } catch {
      // private mode / storage disabled
    }
    return pages.length > 0 ? pages[0].id : ''
  })

  // Long ids/paths become hoverable: one observer for the whole section beats
  // each page repeating title plumbing (modal content is outside this tree).
  useEffect(() => ACC.annotateTruncation(rootRef.current), [])

  useEffect(() => {
    if (pages.length === 0) return
    if (!pages.some((page) => page.id === activeId)) {
      setActiveId(pages[0].id)
      return
    }
    try {
      localStorage.setItem(ACC_PAGE_STORAGE_KEY, activeId)
    } catch {
      // ignore storage failures
    }
  }, [activeId, pages])

  const active = pages.find((page) => page.id === activeId) || pages[0]
  return h(
    'div',
    { className: 'acc-root', 'data-acc-layout': 'standalone', 'data-acc-page': active ? active.id : '', ref: rootRef },
    null,
    pages.length === 0
      ? h(C.Empty, { title: t('nav.empty'), hint: t('nav.emptyHint') })
      : h(
          'div',
          { className: 'acc-console' },
          h(
            'nav',
            { className: 'acc-tabs acc-nav-simple', 'aria-label': t('nav.ariaLabel') },
            pages.map((page) => {
              const isActive = page.id === activeId
              const label = t(page.titleKey)
              return h(
                'button',
                {
                  key: page.id,
                  type: 'button',
                  'aria-current': isActive ? 'page' : undefined,
                  className: `acc-tab${isActive ? ' is-active' : ''}`,
                  title: label,
                  onClick: () => setActiveId(page.id),
                },
                label,
              )
            }),
          ),
          h(
            'div',
            { className: 'acc-content' },
            h(
              'div',
              { className: 'acc-content-inner' },
              active
                ? active.render({
                    t,
                    navigate: (id) => {
                      if (pages.some((page) => page.id === id)) setActiveId(id)
                    },
                  })
                : null,
            ),
          ),
        ),
  )
}


/**
 * Today's usage chip in the sidebar foot: tokens and the estimated spend, with
 * the peak/off-peak state in the tooltip. It polls once a minute, hides itself
 * when the ledger has nothing for today or the host answers an error, and never
 * raises a toast — this seat is ambient information, not a diagnostics surface.
 * @param {{ wide?: boolean, t: Function }} props
 */
function DailyUsageChip(props) {
  const t = props.t
  const [state, setState] = ACC.useState({ status: 'loading' })
  ACC.useEffect(() => {
    let alive = true
    const load = () => {
      if (typeof document !== 'undefined' && document.hidden === true) return
      ACC.api('usage.today', {}, {})
        .then(
          (data) => {
            if (alive) setState({ status: 'ready', data })
          },
          () => {
            if (alive) setState({ status: 'hidden' })
          },
        )
    }
    load()
    const timer = setInterval(load, 60_000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])
  if (state.status !== 'ready') return null
  const data = state.data !== null && typeof state.data === 'object' ? state.data : null
  if (data === null || data.available === false) return null
  const totals = data.totals || {}
  const tokens = Number(totals.totalTokens ?? 0)
  if (tokens <= 0) return null
  const compactTokens = ACC.fmt.tokens ? ACC.fmt.tokens(tokens) : String(tokens)
  const rawCurrency = typeof data.currency === 'string' && data.currency.length > 0 ? data.currency : null
  const currencies = Array.isArray(data.currencies) ? data.currencies : []
  const amount = data.cost === null || data.cost === undefined ? null : Number(data.cost)
  const multiCurrency = currencies.length > 1 || (amount !== null && rawCurrency === null && currencies.length !== 1)
  const costText = amount === null || rawCurrency === null || multiCurrency ? null : ACC.fmt.money(amount, rawCurrency)
  const unpricedCount = Number(data.unpricedCount ?? 0)
  const unpriced = Number.isFinite(unpricedCount) && unpricedCount > 0
  // The rail is 56px wide: a sentence cannot fit there, so it shows the one
  // number that matters. With no price it shows the token count instead — the
  // count is measured, the cost is the part that is unknown.
  const narrow = props.wide === false
  const peak = data.peak?.state === 'peak' ? t('usage.chipPeak') : t('usage.chipOffPeak')
  const sourceKey = data.prices?.source === 'builtin'
    ? 'usage.chipSourceBuiltin'
    : data.prices?.source === 'table'
      ? 'usage.chipSourceTable'
      : data.prices?.source === 'config'
        ? 'usage.chipSourceConfig'
        : data.prices?.source === 'override'
          ? 'usage.chipSourceOverride'
          : data.prices?.source === 'mixed'
            ? 'usage.chipSourceMixed'
            : data.prices?.source === 'none'
              ? 'usage.chipSourceNone'
              : 'usage.chipSourceUnknown'
  const source = t(sourceKey)
  const offPeakPercent = Math.round(Number(data.offPeakShare ?? 0) * 100)
  const classified = Math.round(Number(data.classifiedShare ?? 0) * 100)
  const exact = data.costMethod === 'partial'
    ? t('usage.chipPartialNote', { percent: String(classified) })
    : data.costMethod === 'split' && offPeakPercent > 0
      ? t('usage.chipSplitNote', { percent: String(offPeakPercent) })
      : ''
  const unpricedSuffix = unpriced ? ` · ${t('usage.chipUnpricedSuffix', { count: String(unpricedCount) })}` : ''
  const title = multiCurrency
    ? t('usage.chipTitleMultiCurrency', { tokens: compactTokens, peak }) + unpricedSuffix
    : costText === null
      ? t('usage.chipTitleUnpriced', { tokens: compactTokens, peak })
      : t('usage.chipTitle', { tokens: compactTokens, cost: costText, peak, source })
        + (exact.length > 0 ? ` · ${exact}` : '')
        + unpricedSuffix
  const ariaLabel = title
  if (narrow) {
    // The rail leaves 32px of usable width; cents are dropped once the amount
    // needs the room, and the tooltip keeps the exact figure. Unpriced days fall
    // back to the token count rather than hiding the chip.
    const railText = multiCurrency
      ? t('usage.chipMultiCurrencyShort')
      : costText === null
        ? compactTokens
        : (amount !== null && Math.abs(amount) >= 100 ? ACC.fmt.money(Math.round(amount), rawCurrency) : costText) + (unpriced ? '+' : '')
    return h(
      'div',
      {
        className: 'acc-daily-chip is-narrow',
        role: 'status',
        'aria-label': ariaLabel,
        title,
      },
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, railText),
    )
  }
  const displayText = multiCurrency
    ? t('usage.chipMultiCurrencyShort')
    : costText === null
      ? t('usage.chipUnpricedShort')
      : costText + (unpriced ? '+' : '')
  return h(
    'div',
    {
      className: 'acc-daily-chip is-wide',
      role: 'status',
      'aria-label': ariaLabel,
      title,
    },
    h('span', { className: 'acc-daily-chip-main' }, t('usage.chipTokens', { tokens: compactTokens })),
    h('strong', { className: 'acc-daily-chip-strong' }, displayText),
  )
}

/**
 * Register the settings section, dictionaries, styles and the slot entry.
 * @param {{ locale: any, effect: Function, slots: any }} ctx
 */
/**
 * One page promoted to its own settings section. The console keeps the page too,
 * so in-console links still resolve; this is the entry for the number people
 * check most often and should reach without opening a console first.
 * @param {{ t: Function, pageId: string, titleKey: string, descriptionKey: string }} props
 */
function StandaloneSection(props) {
  const t = props.t
  const page = ACC.pages.find((entry) => entry.id === props.pageId)
  return h(
    'div',
    { className: 'acc-root', 'data-acc-layout': 'standalone', 'data-acc-page': props.pageId },
    h(
      'header',
      { className: 'acc-header' },
      h(
        'div',
        { className: 'acc-header-text' },
        h('div', { className: 'acc-eyebrow' }, h('span', { className: 'acc-eyebrow-name' }, t('nav.title'))),
        h('h2', { className: 'acc-title' }, t(props.titleKey)),
        h('p', { className: 'acc-subtitle' }, t(props.descriptionKey)),
      ),
    ),
    page === undefined
      ? h(C.Empty, { title: t('nav.empty'), hint: t('nav.emptyHint') })
      : h('div', { className: 'acc-content' }, h('div', { className: 'acc-content-inner' }, page.render({ t }))),
  )
}

/**
 * Settings-nav glyphs. The host settings shell paints a row's glyph through
 * `settings.section.icon`, addressed by the section's id; without one every
 * plugin section falls back to the same host gear. Both glyphs live in the
 * kernel's icon table, on the host's 16px grid; `currentColor` inherits the nav
 * row's own ink and the selected row draws slightly heavier, matching the host
 * medium/regular weights.
 * @param {{ size?: number, active?: boolean }} props
 */
function ConsoleSectionIcon(props) {
  const size = Number.isFinite(props && props.size) && props.size > 0 ? props.size : 16
  const strokeWidth = props !== null && props !== undefined && props.active === true ? 1.6 : 1.3
  return h(C.Icon, { name: 'console', size, strokeWidth })
}

/** @param {{ size?: number, active?: boolean }} props */
function UsageSectionIcon(props) {
  const size = Number.isFinite(props && props.size) && props.size > 0 ? props.size : 16
  const strokeWidth = props !== null && props !== undefined && props.active === true ? 1.6 : 1.3
  return h(C.Icon, { name: 'usage', size, strokeWidth })
}

/**
 * Compact temperature box for the official Models settings page
 * (`settings.models.footer`): one switch, quick levels, a numeric value and
 * Save, persisted through `temperature.get` / `temperature.set`. The longer
 * explanation and the model-support warning ride on the label's tooltip so the
 * control stays a small strip in the page footer.
 * @param {{ t: Function }} props
 */
function ModelsTemperatureCard(props) {
  const t = props.t
  const presets = [0, 0.2, 0.5, 0.7, 1.0]
  const [status, setStatus] = React.useState('loading')
  const [loadError, setLoadError] = React.useState(null)
  const [enabled, setEnabled] = React.useState(false)
  const [value, setValue] = React.useState(0.7)
  const [valueText, setValueText] = React.useState('0.70')
  const [saved, setSaved] = React.useState({ enabled: false, value: 0.7 })
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState(null)
  const [notice, setNotice] = React.useState('')
  const [reloadNonce, setReloadNonce] = React.useState(0)

  React.useEffect(() => {
    let alive = true
    const controller = new AbortController()
    setStatus('loading')
    setLoadError(null)
    ACC.api('temperature.get', {}, { signal: controller.signal }).then((view) => {
      if (!alive) return
      const nextValue = Number(view && view.value)
      if (!Number.isFinite(nextValue)) {
        setStatus('error')
        setLoadError(new ACC.ApiError('protocol', t('temp.loadFailed')))
        return
      }
      const next = { enabled: view && view.enabled === true, value: nextValue }
      setEnabled(next.enabled)
      setValue(next.value)
      setValueText(next.value.toFixed(2))
      setSaved(next)
      setNotice('')
      setStatus('ready')
    }).catch((error) => {
      if (!alive || (error && error.name === 'AbortError')) return
      setStatus('error')
      setLoadError(error)
    })
    return () => { alive = false; controller.abort() }
  }, [reloadNonce])

  function parseValue(text) {
    const trimmed = String(text).trim()
    if (!/^(?:0|1|2)(?:\.\d{1,2})?$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) return null
    if (Math.abs(parsed * 20 - Math.round(parsed * 20)) > 1e-9) return null
    return parsed
  }

  const parsed = parseValue(valueText)
  const dirty = enabled !== saved.enabled || parsed !== saved.value

  function markChanged() {
    setNotice('')
    setSaveError(null)
  }
  function choose(next) {
    setValue(next)
    setValueText(next.toFixed(2))
    markChanged()
  }

  async function save() {
    if (parsed === null) return
    setSaving(true)
    setSaveError(null)
    setNotice('')
    try {
      const result = await ACC.api('temperature.set', { enabled, value: parsed })
      const next = { enabled: result && result.enabled === true, value: Number(result && result.value) }
      setSaved(next)
      setEnabled(next.enabled)
      setValue(next.value)
      setValueText(next.value.toFixed(2))
      setNotice('saved')
    } catch (error) {
      setSaveError(error)
    } finally {
      setSaving(false)
    }
  }

  if (status === 'loading') {
    return h('div', { className: 'acc-temp-box' }, h(C.Loading, { label: t('temp.loading') }))
  }
  if (status === 'error') {
    return h(
      'div',
      { className: 'acc-temp-box' },
      h('span', { role: 'alert', style: { fontSize: '12px', color: 'var(--acc-danger-text)' } }, t('temp.loadFailed')),
      h(C.Btn, { tone: 'ghost', onClick: () => setReloadNonce((nonce) => nonce + 1) }, t('common.retry')),
    )
  }

  const helpText = `${t('temp.subtitle')} ${t('temp.warning')}`
  return h(
    'div',
    { className: 'acc-temp-box', role: 'group', 'aria-label': t('temp.title') },
    h(
      'div',
      { className: 'acc-row', style: { gap: '8px', alignItems: 'center', flex: '1 1 auto', minWidth: 0 } },
      h(
        'span',
        { style: { fontSize: '13px', fontWeight: 500, color: 'var(--acc-fg)', whiteSpace: 'nowrap' }, title: helpText },
        t('temp.title'),
      ),
      h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': enabled,
          'aria-label': `${t('temp.switch')}: ${enabled ? t('temp.on') : t('temp.off')}`,
          className: `acc-btn${enabled ? ' acc-btn-primary' : ''}`,
          disabled: saving,
          onClick: () => { setEnabled(!enabled); markChanged() },
        },
        enabled ? t('temp.on') : t('temp.off'),
      ),
      h(
        'div',
        { className: 'acc-tabs', role: 'group', 'aria-label': t('temp.levelLabel'), style: { maxWidth: '100%' } },
        presets.map((preset) => h(
          'button',
          {
            key: preset,
            type: 'button',
            className: 'acc-tab',
            'aria-pressed': parsed === preset,
            'aria-label': t('temp.presetAria', { value: preset.toFixed(2) }),
            disabled: !enabled || saving,
            onClick: () => choose(preset),
          },
          preset.toFixed(2),
        )),
      ),
      h('input', {
        type: 'number',
        className: 'acc-input',
        min: 0,
        max: 2,
        step: 0.05,
        value: valueText,
        'aria-label': t('temp.customLabel'),
        'aria-invalid': parsed === null,
        'aria-describedby': parsed === null ? 'acc-temperature-invalid' : undefined,
        disabled: !enabled || saving,
        title: t('temp.valueHint'),
        style: { width: '80px' },
        onChange: (event) => {
          setValueText(event.target.value)
          const next = parseValue(event.target.value)
          if (next !== null) setValue(next)
          markChanged()
        },
        onBlur: () => {
          if (parsed === null) return
          setValue(parsed)
          setValueText(parsed.toFixed(2))
        },
      }),
      h(
        C.Btn,
        { tone: 'primary', disabled: saving || parsed === null || !dirty, onClick: save },
        saving ? t('common.loading') : t('temp.save'),
      ),
      notice === 'saved' && !dirty
        ? h('span', { style: { fontSize: '12px', color: 'var(--acc-fg-weak)' } }, t('temp.saved'))
        : dirty
          ? h('span', { style: { fontSize: '12px', color: 'var(--acc-fg-weak)' } }, t('temp.unsaved'))
          : null,
    ),
    parsed === null
      ? h('p', { id: 'acc-temperature-invalid', role: 'alert', style: { margin: 0, fontSize: '12px', color: 'var(--acc-danger-text)' } }, t('temp.invalid'))
      : null,
    h('p', { style: { width: '100%', margin: 0, fontSize: '11px', lineHeight: '16px', color: 'var(--acc-fg-weak)' } }, t('temp.warning')),
    saveError
      ? h(C.Notice, { tone: 'danger' }, t('temp.saveFailed'))
      : null,
  )
}

/**
 * Model-context time-zone box (`settings.models.footer` next to Temperature):
 * shows the zone currently injected into model `<time-context>` reminders, lets
 * the user switch it on/off, pick or type any IANA zone (with autocomplete and a
 * live formatted preview), or reset to the profile's `timeContextTimeZone`.
 * Changes take effect on the next model turn via `state.json`, no restart.
 * @param {{ t: Function }} props
 */
function ModelsTimezoneCard(props) {
  const t = props.t
  const [status, setStatus] = React.useState('loading')
  const [loadError, setLoadError] = React.useState(null)
  const [enabled, setEnabled] = React.useState(false)
  const [valueText, setValueText] = React.useState('')
  const [saved, setSaved] = React.useState({ enabled: false, value: '', source: 'config' })
  const [configValue, setConfigValue] = React.useState('')
  const [systemZone, setSystemZone] = React.useState('')
  const [presets, setPresets] = React.useState(['Asia/Shanghai', 'America/Los_Angeles', 'UTC', 'Asia/Tokyo', 'Europe/London'])
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState(null)
  const [notice, setNotice] = React.useState('')
  const [reloadNonce, setReloadNonce] = React.useState(0)

  React.useEffect(() => {
    let alive = true
    const controller = new AbortController()
    setStatus('loading')
    setLoadError(null)
    ACC.api('timezone.get', {}, { signal: controller.signal }).then((view) => {
      if (!alive) return
      if (!view || view.available !== true) {
        setStatus('error')
        setLoadError(new ACC.ApiError('protocol', t('tz.loadFailed')))
        return
      }
      const next = { enabled: view.enabled === true, value: String(view.value || ''), source: view.source || 'config' }
      setEnabled(next.enabled)
      setValueText(next.value)
      setSaved(next)
      setConfigValue(String(view.configValue || ''))
      setSystemZone(String(view.systemZone || ''))
      if (Array.isArray(view.presets) && view.presets.length > 0) setPresets(view.presets)
      setNotice('')
      setStatus('ready')
    }).catch((error) => {
      if (!alive || (error && error.name === 'AbortError')) return
      setStatus('error')
      setLoadError(error)
    })
    return () => { alive = false; controller.abort() }
  }, [reloadNonce])

  function normalizeZoneText(raw) {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) return null
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone
    } catch {
      return null
    }
  }

  const canonical = normalizeZoneText(valueText)
  const trimmedText = String(valueText).trim()
  const invalid = trimmedText.length > 0 && canonical === null
  const dirty = enabled !== saved.enabled || (canonical !== null && canonical !== saved.value)

  const allZones = React.useMemo(() => {
    const base = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
    const merged = new Set([...base, ...presets, saved.value, configValue, systemZone].filter(Boolean))
    return [...merged].sort()
  }, [presets.join('|'), saved.value, configValue, systemZone])

  function previewClock(zone) {
    if (zone === null) return ''
    try {
      return new Intl.DateTimeFormat(undefined, {
        timeZone: zone,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: 'shortOffset',
      }).format(new Date())
    } catch {
      return ''
    }
  }

  function markChanged() {
    setNotice('')
    setSaveError(null)
  }

  async function save() {
    if (saving || canonical === null) return
    setSaving(true)
    setSaveError(null)
    setNotice('')
    try {
      const result = await ACC.api('timezone.set', { enabled, value: canonical })
      const next = { enabled: result && result.enabled === true, value: String(result && result.value || canonical), source: result?.source || 'state' }
      setSaved(next)
      setEnabled(next.enabled)
      setValueText(next.value)
      setNotice('saved')
    } catch (error) {
      setSaveError(error)
    } finally {
      setSaving(false)
    }
  }

  async function resetToConfig() {
    if (saving) return
    setSaving(true)
    setSaveError(null)
    setNotice('')
    try {
      const result = await ACC.api('timezone.set', { reset: true })
      const next = { enabled: result && result.enabled === true, value: String(result && result.value || ''), source: 'config' }
      setSaved(next)
      setEnabled(next.enabled)
      setValueText(next.value)
      setNotice('reset')
    } catch (error) {
      setSaveError(error)
    } finally {
      setSaving(false)
    }
  }

  if (status === 'loading') {
    return h('div', { className: 'acc-temp-box' }, h(C.Loading, { label: t('tz.loading') }))
  }
  if (status === 'error') {
    return h(
      'div',
      { className: 'acc-temp-box' },
      h('span', { role: 'alert', style: { fontSize: '12px', color: 'var(--acc-danger-text)' } }, t('tz.loadFailed')),
      h(C.Btn, { tone: 'ghost', onClick: () => setReloadNonce((nonce) => nonce + 1) }, t('common.retry')),
    )
  }

  const listId = 'acc-timezone-options'
  const sourceLabel = saved.source === 'config' ? t('tz.sourceConfig') : t('tz.sourceState')
  return h(
    'div',
    { className: 'acc-temp-box', role: 'group', 'aria-label': t('tz.title') },
    h(
      'div',
      { className: 'acc-row', style: { gap: '8px', alignItems: 'center', flex: '1 1 auto', minWidth: 0 } },
      h('span', { style: { fontSize: '13px', fontWeight: 500, color: 'var(--acc-fg)', whiteSpace: 'nowrap' }, title: t('tz.subtitle') }, t('tz.title')),
      h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': enabled,
          'aria-label': `${t('tz.switch')}: ${enabled ? t('tz.on') : t('tz.off')}`,
          className: `acc-btn${enabled ? ' acc-btn-primary' : ''}`,
          disabled: saving,
          onClick: () => { setEnabled(!enabled); markChanged() },
        },
        enabled ? t('tz.on') : t('tz.off'),
      ),
      h(
        'div',
        { className: 'acc-tabs', role: 'group', 'aria-label': t('tz.presetsLabel'), style: { maxWidth: '100%' } },
        presets.slice(0, 4).map((preset) => h(
          'button',
          {
            key: preset,
            type: 'button',
            className: 'acc-tab',
            'aria-pressed': canonical === preset,
            'aria-label': t('tz.presetAria', { zone: preset }),
            disabled: !enabled || saving,
            onClick: () => { setValueText(preset); markChanged() },
          },
          preset.split('/').pop().replace(/_/g, ' '),
        )),
      ),
      h('input', {
        type: 'text',
        list: listId,
        className: 'acc-input',
        value: valueText,
        'aria-label': t('tz.customLabel'),
        'aria-invalid': invalid,
        disabled: !enabled || saving,
        spellCheck: 'false',
        placeholder: 'Asia/Shanghai',
        style: { width: '200px' },
        onChange: (event) => { setValueText(event.target.value); markChanged() },
        onBlur: () => { if (canonical !== null) setValueText(canonical) },
      }),
      h('datalist', { id: listId }, allZones.map((zone) => h('option', { key: zone, value: zone }))),
      h(C.Btn, { tone: 'primary', disabled: saving || canonical === null || !dirty, onClick: save }, saving ? t('common.loading') : t('tz.save')),
      saved.source === 'state' && configValue
        ? h(C.Btn, { tone: 'ghost', disabled: saving, onClick: resetToConfig, title: configValue }, t('tz.resetConfig'))
        : null,
      notice === 'saved' && !dirty
        ? h('span', { style: { fontSize: '12px', color: 'var(--acc-fg-weak)' } }, t('tz.saved'))
        : notice === 'reset' && !dirty
          ? h('span', { style: { fontSize: '12px', color: 'var(--acc-fg-weak)' } }, t('tz.resetDone'))
          : dirty
            ? h('span', { style: { fontSize: '12px', color: 'var(--acc-fg-weak)' } }, t('tz.unsaved'))
            : null,
    ),
    invalid
      ? h('p', { role: 'alert', style: { margin: 0, fontSize: '12px', color: 'var(--acc-danger-text)' } }, t('tz.invalid'))
      : null,
    h(
      'p',
      { style: { width: '100%', margin: 0, fontSize: '11px', lineHeight: '16px', color: 'var(--acc-fg-weak)' } },
      t('tz.statusLine', { source: sourceLabel, system: systemZone || '—', zone: enabled && canonical !== null ? canonical : t('tz.off'), preview: enabled && canonical !== null ? previewClock(canonical) : t('tz.offPreview') }),
    ),
    saveError ? h(C.Notice, { tone: 'danger' }, t('tz.saveFailed')) : null,
  )
}

function apply(ctx) {
  const t = ctx.locale.bind(ACC.NS)
  ctx.effect(() => ctx.locale.register(ACC.NS, { zh: ACC.i18n.zh, en: ACC.i18n.en }), 'acc: dictionaries')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.setAttribute('data-plugin', 'dsh-agent-control-center')
    style.textContent = ACC.CSS
    document.head.appendChild(style)
    return () => style.remove()
  }, 'acc: styles')
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register(
      { name: 'sidebar.footer.action', id: 'acc-daily-usage', order: 1, label: () => t('usage.chipLabel') },
      (slotProps) => h(DailyUsageChip, { ...slotProps, t }),
    ),
  )
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'agent-control-center',
        order: 200,
        label: () => t('nav.title'),
        locale: ACC.NS,
      },
      (slotProps) => h(AccSection, { ...slotProps, t }),
    ),
  )
  // Usage earns a first-level entry: it is the one number people check without
  // wanting to open a console, and the console keeps its page for deep links.
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'agent-control-usage',
        order: 210,
        label: () => t('usage.sectionLabel'),
        locale: ACC.NS,
      },
      (slotProps) => h(StandaloneSection, {
        ...slotProps,
        t,
        pageId: 'usage',
        titleKey: 'usage.sectionLabel',
        descriptionKey: 'usage.sectionDescription',
      }),
    ),
  )
  // The settings shell paints a nav row's glyph from `settings.section.icon`,
  // addressed by the section's id; without a matching registration every plugin
  // section falls back to the same host gear. The ids must equal the
  // `settings.section` ids above or the contribution never renders.
  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      { name: 'settings.section.icon', id: 'agent-control-center', order: 200 },
      (slotProps) => h(ConsoleSectionIcon, slotProps),
    ),
  )
  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      { name: 'settings.section.icon', id: 'agent-control-usage', order: 210 },
      (slotProps) => h(UsageSectionIcon, slotProps),
    ),
  )
  // Temperature and model time-zone settings live in Settings & About (single location,
  // not duplicated in the official Models page footer).
}

ACC.settingsCards = { ModelsTemperatureCard, ModelsTimezoneCard }
return { inject: ['slots', 'locale'], apply }
