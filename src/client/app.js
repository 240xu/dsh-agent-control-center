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
  --acc-fg-caption: var(--dsw-alias-label-caption, #adb2b8);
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
  gap: 16px;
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
.acc-eyebrow .acc-version { height: 16px; padding: 0 5px; font-size: 10px; }
.acc-title { margin: 0; color: var(--acc-fg); font: 500 20px/28px var(--acc-font); letter-spacing: -.01em; }
.acc-subtitle { margin: 4px 0 0; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); max-width: 60ch; }
.acc-header-meta { display: flex; align-items: center; gap: 8px; flex: none; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-version { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border: .5px solid var(--acc-card-stroke); border-radius: 999px; background: var(--acc-card); color: var(--acc-fg-faint); font: 500 11px/1 var(--acc-font); letter-spacing: .02em; }
.acc-header .acc-btn-ghost { height: 24px; padding: 0 8px; font-size: 12px; color: var(--acc-fg-weak); }
.acc-header .acc-btn-ghost .acc-icon { width: 14px; height: 14px; }

/* ---- layout ------------------------------------------------------------- */
.acc-body { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.acc-body-narrow { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.acc-root[data-acc-layout="wide"] .acc-body { display: grid; grid-template-columns: 176px minmax(0, 1fr); gap: 20px; align-items: start; }

/* ---- navigation: rail (wide) ------------------------------------------- */
.acc-nav { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.acc-root[data-acc-layout="wide"] .acc-nav {
  position: sticky;
  top: 0;
  align-self: start;
  max-height: min(560px, calc(100vh - 200px));
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 2px 4px 2px 0;
}
/* Section label above each rail group: 11px uppercase micro-heading. The rail
 * is 176px, so a long English label truncates instead of wrapping; the full
 * text stays in the DOM (accessible name) and in the title attribute. */
.acc-nav-group {
  padding: 8px 8px 2px;
  color: var(--acc-fg-faint);
  font: 500 11px/16px var(--acc-font);
  letter-spacing: .08em;
  text-transform: uppercase;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.acc-nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  min-width: 0;
  padding: 6px 8px 6px 10px;
  border: 0;
  border-radius: var(--acc-radius-sm);
  background: transparent;
  color: var(--acc-fg-weak);
  font: 500 13px/20px var(--acc-font);
  text-align: left;
  cursor: pointer;
  transition: background-color var(--acc-fast) var(--acc-ease), color var(--acc-fast) var(--acc-ease);
}
.acc-nav-item:hover { background: var(--acc-hover); color: var(--acc-fg); }
.acc-nav-item:active { background: var(--acc-active); }
.acc-nav-item.is-active { background: color-mix(in srgb, var(--acc-accent) 9%, transparent); color: var(--acc-accent-text); font-weight: 500; }
.acc-root[data-acc-layout="wide"] .acc-nav-item.is-active::before { content: ''; position: absolute; inset-block: 7px; inset-inline-start: 0; width: 2px; border-radius: 2px; background: var(--acc-accent); }
.acc-nav-icon { flex: none; color: var(--acc-fg-faint); transition: color var(--acc-fast) var(--acc-ease); }
.acc-nav-item:hover .acc-nav-icon { color: var(--acc-fg-weak); }
.acc-nav-item.is-active .acc-nav-icon { color: var(--acc-accent-text); }
.acc-nav-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Module health is a short TEXT pill (WCAG 1.4.1: never colour alone): the
 * state name is visible, the detail string is the tooltip, the tint/ink pair
 * is the measured badge pairing. Geometry only here — the tint, border and ink
 * come from the shared badge tones so the nav cannot drift from them. */
.acc-nav .acc-nav-state {
  flex: none;
  min-width: 0;
  max-width: 84px;
  height: 16px;
  padding: 0 5px;
  gap: 0;
  font: 500 10px/16px var(--acc-font);
  letter-spacing: .02em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---- navigation: wrapped bar (mid) ------------------------------------- */
.acc-nav-horizontal {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border: .5px solid var(--acc-card-stroke);
  border-radius: var(--acc-radius);
  background: var(--acc-card);
}
.acc-nav-horizontal .acc-nav-item { width: auto; min-height: 28px; padding: 3px 9px; font: 500 12px/18px var(--acc-font); }
.acc-nav-horizontal .acc-nav-item.is-active { font-weight: 500; }
.acc-nav-horizontal .acc-nav-icon { width: 14px; height: 14px; }
.acc-nav-horizontal .acc-nav-label { flex: 0 1 auto; }
.acc-nav-horizontal .acc-nav-state { position: static; margin-inline-start: 2px; max-width: 72px; }
/* Mid width: the group is a tab row above the page row. Tabs are a segmented
 * control; the page row still wraps if a group holds many pages. */
.acc-nav-stack { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.acc-nav-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 2px;
  border: .5px solid var(--acc-card-stroke);
  border-radius: var(--acc-radius);
  background: var(--acc-hover);
}
.acc-nav-tab {
  min-width: 0;
  min-height: 26px;
  padding: 3px 10px;
  border: 0;
  border-radius: var(--acc-radius-sm);
  background: transparent;
  color: var(--acc-fg-weak);
  font: 500 12px/18px var(--acc-font);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.acc-nav-tab:hover { background: var(--acc-hover); color: var(--acc-fg); }
.acc-nav-tab.is-active { background: var(--acc-card); color: var(--acc-fg); font-weight: 500; box-shadow: 0 0 0 .5px var(--acc-card-stroke); }
/* A hairline marks the group boundary in the wrapped bar; the rail uses its
 * label and the narrow select its optgroup, so this appears mid-only. */
.acc-nav-sep {
  flex: none;
  align-self: center;
  width: 2px;
  height: 8px;
  margin: 0 4px;
  border-radius: 1px;
  background: var(--acc-border);
}

/* ---- navigation: dropdown (narrow) ------------------------------------- */
.acc-narrowbar { position: relative; display: flex; align-items: center; min-width: 0; }
.acc-narrowbar-icon { position: absolute; inset-inline-start: 10px; color: var(--acc-fg-faint); pointer-events: none; }
.acc-narrowbar .acc-select { width: 100%; padding-inline-start: 32px; }

/* ---- content ------------------------------------------------------------ */
.acc-content { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.acc-content-inner { display: flex; flex-direction: column; gap: 16px; min-width: 0; }

/* ---- cards -------------------------------------------------------------- */
.acc-card { display: flex; flex-direction: column; min-width: 0; border: .5px solid var(--acc-card-stroke); border-radius: var(--acc-radius); background: var(--acc-card); }
.acc-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap; padding: 12px 16px; border-bottom: .5px solid var(--acc-card-stroke); }
.acc-card-heading { display: flex; flex-direction: column; gap: 2px; flex: 1 1 280px; min-width: 0; }
.acc-card-title { margin: 0; color: var(--acc-fg); font: 500 14px/22px var(--acc-font); letter-spacing: -.005em; }
.acc-card-subtitle { margin: 0; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-card-actions { display: flex; align-items: center; gap: 8px; flex: 0 1 auto; margin-inline-start: auto; }
.acc-card-body { display: flex; flex-direction: column; gap: 12px; padding: 16px; min-width: 0; }
/* Collapsible block: the header is a real button so the state is announced. */
.acc-disclosure { display: flex; flex-direction: column; gap: 8px; }
.acc-disclosure-head {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 0;
  border: 0; background: transparent; color: var(--acc-fg); font: inherit;
  text-align: left; cursor: pointer;
}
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
  height: 28px;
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
.acc-align-center, .acc-table th.acc-align-center, .acc-table td.acc-align-center { text-align: center; }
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
.acc-stat-grid.is-dense { grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); }
.acc-stat { align-items: flex-start; gap: 4px; padding: 12px 14px; text-align: left; font: inherit; color: inherit; cursor: pointer; transition: border-color var(--acc-fast) var(--acc-ease), background-color var(--acc-fast) var(--acc-ease); }
.acc-stat:hover { border-color: color-mix(in srgb, var(--acc-accent) 42%, transparent); background: color-mix(in srgb, var(--acc-accent) 4%, transparent); }
.acc-stat:active { background: var(--acc-hover); }
.acc-stat-label { color: var(--acc-fg-weak); font: 500 12px/18px var(--acc-font); letter-spacing: .01em; }
.acc-stat-value { color: var(--acc-fg); font: 500 20px/28px var(--acc-font); font-variant-numeric: tabular-nums; letter-spacing: -.01em; }
.acc-stat-reason { display: -webkit-box; max-width: 100%; overflow: hidden; color: var(--acc-danger-text); font: 11px/16px var(--acc-font); -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.acc-stat-unavailable .acc-stat-value { color: var(--acc-fg-faint); font-size: 14px; font-weight: 500; line-height: 22px; }

/* ---- tabs --------------------------------------------------------------- */
.acc-tabs { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; padding: 2px; overflow-x: auto; border: .5px solid var(--acc-border); border-radius: var(--acc-radius-sm); background: var(--acc-hover); }
.acc-tab { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--acc-fg-weak); font: 500 12px/18px var(--acc-font); white-space: nowrap; cursor: pointer; transition: background-color var(--acc-fast) var(--acc-ease), color var(--acc-fast) var(--acc-ease); }
.acc-tab:hover { color: var(--acc-fg); background: color-mix(in srgb, var(--acc-card) 65%, transparent); }
.acc-tab.is-active, .acc-tab[aria-selected="true"], .acc-tab[aria-pressed="true"] { background: var(--acc-card); box-shadow: 0 0 0 .5px var(--acc-card-stroke); color: var(--acc-fg); }
.acc-tab:disabled { opacity: .45; cursor: not-allowed; }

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
.acc-list-item.is-selected, .acc-list-item[aria-selected="true"], .acc-list-item[data-selected="true"] {
  border-color: var(--acc-selected);
  background: color-mix(in srgb, var(--acc-accent) 8%, transparent);
}

/* ---- proportion bar ----------------------------------------------------- */
.acc-bar { display: flex; align-items: stretch; width: 100%; height: 6px; overflow: hidden; border-radius: 999px; background: color-mix(in srgb, var(--acc-fg) 8%, transparent); }
.acc-bar-fill { height: 100%; min-width: 2px; border-radius: 999px; background: var(--acc-accent); transition: width var(--ds-transition-duration, .2s) var(--acc-ease); }
.acc-bar-fill.is-warn { background: var(--acc-warn); }
.acc-bar-fill.is-danger { background: var(--acc-danger); }
.acc-bar-fill.is-success { background: var(--acc-success); }
.acc-bar-fill.is-muted { background: var(--acc-fg-caption); }

/* ---- form fields -------------------------------------------------------- */
.acc-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.acc-label { color: var(--acc-fg-weak); font: 500 12px/18px var(--acc-font); }
.acc-select, .acc-input, .acc-textarea {
  min-height: 32px;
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
.acc-input { height: 32px; }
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
.acc-hidden { display: none; }

/* ---- fallback dialog (only when the host Modal primitive is missing) ---- */
.acc-modal-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 16px; background: var(--acc-mask); animation: acc-fade-in .16s var(--acc-ease); }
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

/* ---- responsive backstops (the layout attribute is measured in JS; these
 *      keep the section usable if a host build never fires a resize) ------ */
@media (max-width: 720px) {
  .acc-title { font-size: 18px; line-height: 26px; }
  .acc-state { padding: 32px 16px; }
  .acc-table th, .acc-table td { padding: 7px 8px; }
}
/* Narrow: the head stacks and its actions become a full-width row, so long
 * action sets do not squeeze the title into three lines. */
[data-acc-layout="narrow"] .acc-card-heading { flex-basis: 100%; }
[data-acc-layout="narrow"] .acc-card-actions { width: 100%; justify-content: flex-start; margin-inline-start: 0; }
@media (max-width: 520px) {
  .acc-header-meta { width: 100%; }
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

/** Page id → icon name for hosts that registered pages without `icon`. */
const ACC_PAGE_ICONS = {
  overview: 'overview',
  agents: 'agents',
  tools: 'tools',
  meta: 'meta',
  usage: 'usage',
  diagnostics: 'diagnostics',
  templates: 'templates',
  remote: 'remote',
  workspace: 'package',
}

/** Fallback one-line descriptions when a page registers no `descriptionKey`. */
const ACC_PAGE_DESCRIPTIONS = {
  overview: 'nav.desc.overview',
  agents: 'nav.desc.agents',
  tools: 'nav.desc.tools',
  sessions: 'nav.desc.sessions',
  meta: 'nav.desc.meta',
  usage: 'nav.desc.usage',
  diagnostics: 'nav.desc.diagnostics',
  templates: 'nav.desc.templates',
}

/** Module state → shared i18n key for the visible navigation pill. */
const ACC_STATE_KEYS = {
  FULL: 'common.stateFull',
  PARTIAL: 'common.statePartial',
  ALTERNATIVE: 'common.stateAlternative',
  BLOCKED: 'common.stateBlocked',
  DEFERRED: 'common.stateDeferred',
  UNKNOWN: 'common.stateUnknown',
}

/** Rail needs room for a 176px column; below that the navigation becomes a bar. */
const ACC_LAYOUT_RAIL_MIN = 640
/** Below this the navigation becomes a dropdown. */
const ACC_LAYOUT_BAR_MIN = 460

/**
 * Fixed navigation group order, shared by the rail, the wrapped bar and the
 * narrow select. The landing page (Overview) lives in `insight`, so that group
 * leads and the active tab sits at the start of every surface.
 */
const ACC_NAV_GROUPS = ['insight', 'edit', 'maintain']
/**
 * Fallback split for pages that register no `group`: ≤20 edit, ≤60 insight,
 * everything later maintain. Explicit `group` always wins, so pages stay
 * correctly placed when their order changes to fit a different section.
 */
const ACC_NAV_INSIGHT_MAX_ORDER = 60

/** @param {{ id: string, icon?: string, state?: string }} page @returns {string} */
function pageIcon(page) {
  if (page && typeof page.icon === 'string' && ACC.icons[page.icon]) return page.icon
  if (page && ACC_PAGE_ICONS[page.id]) return ACC_PAGE_ICONS[page.id]
  return 'dot'
}

/** @param {string} state @returns {string} badge tone for a module state */
function stateTone(state) {
  if (state === 'FULL') return 'success'
  if (state === 'PARTIAL' || state === 'ALTERNATIVE') return 'warn'
  if (state === 'BLOCKED') return 'danger'
  return 'neutral'
}

/** @param {number} width @returns {'wide' | 'mid' | 'narrow'} */
function layoutForWidth(width) {
  if (width >= ACC_LAYOUT_RAIL_MIN) return 'wide'
  if (width >= ACC_LAYOUT_BAR_MIN) return 'mid'
  return 'narrow'
}

/**
 * Resolve one page's navigation group. An explicit `group` wins; otherwise
 * `order` keeps pages written before the groups existed in a sensible slot.
 * @param {{ group?: string, order?: number }} page
 * @returns {'edit' | 'insight' | 'maintain'}
 */
function groupOf(page) {
  if (page && ACC_NAV_GROUPS.includes(page.group)) return page.group
  const order = page && typeof page.order === 'number' ? page.order : 100
  if (order <= 20) return 'edit'
  return order <= ACC_NAV_INSIGHT_MAX_ORDER ? 'insight' : 'maintain'
}

/**
 * Bucket already-sorted pages into the fixed group order. Empty groups are
 * dropped so a label never appears without pages under it.
 * @param {readonly object[]} pages
 * @returns {Array<{ id: 'edit' | 'insight' | 'maintain', pages: object[] }>}
 */
function groupedPages(pages) {
  const buckets = { edit: [], insight: [], maintain: [] }
  for (const page of pages) buckets[groupOf(page)].push(page)
  return ACC_NAV_GROUPS.filter((id) => buckets[id].length > 0).map((id) => ({ id, pages: buckets[id] }))
}

/**
 * The one settings page. Owns internal navigation only; each page owns its
 * data, loading/error/empty states and destructive confirmations.
 * @param {{ t: (key: string, values?: Record<string, string | number>) => string }} props
 */
function AccSection(props) {
  const t = props.t
  const pages = ACC.consolePages()
  const navGroups = groupedPages(pages)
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
  // The settings panel is ~560px wide even on a 1440px viewport, so the
  // navigation mode follows the measured section width, not the viewport.
  const [layout, setLayout] = useState(() => {
    if (typeof window === 'undefined') return 'mid'
    return window.innerWidth >= 720 ? 'mid' : 'narrow'
  })

  useEffect(() => {
    const node = rootRef.current
    if (!node) return undefined
    const apply = (width) => setLayout(layoutForWidth(width))
    apply(node.getBoundingClientRect().width)
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry) apply(entry.contentRect.width)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // Long ids/paths become hoverable: one observer for the whole section beats
  // nine pages repeating title plumbing (modal content is outside this tree).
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

  const health = ACC.useAsync((context) => ACC.health(context), [])
  const moduleStates = useMemo(() => {
    const out = {}
    const modules = health.status === 'ready' && health.data && Array.isArray(health.data.modules) ? health.data.modules : []
    for (const entry of modules) out[entry.id] = entry
    return out
  }, [health.status, health.data])

  const active = pages.find((page) => page.id === activeId) || pages[0]
  const wide = layout === 'wide'
  const pageTitle = active ? t(active.titleKey) : t('nav.title')
  const pageDescription = active ? t(active.descriptionKey || ACC_PAGE_DESCRIPTIONS[active.id] || 'nav.description') : t('nav.description')

  /** @param {object} page @returns {unknown} */
  function renderNavItem(page) {
    const isActive = page.id === activeId
    const label = t(page.titleKey)
    const moduleState = moduleStates[page.id]
    const showState = moduleState !== undefined && moduleState.state !== 'FULL'
    return h(
      'button',
      {
        key: page.id,
        type: 'button',
        className: `acc-nav-item${isActive ? ' is-active' : ''}`,
        'aria-current': isActive ? 'page' : undefined,
        title: label,
        onClick: () => setActiveId(page.id),
      },
      h(C.Icon, { name: pageIcon(page), className: 'acc-nav-icon' }),
      h('span', { className: 'acc-nav-label' }, label),
      showState
        ? h(
            'span',
            {
              className: `acc-nav-state acc-badge acc-badge-${stateTone(moduleState.state)}`,
              title: String(moduleState.detail || moduleState.state),
            },
            t(ACC_STATE_KEYS[moduleState.state] || 'common.stateUnknown'),
          )
        : null,
    )
  }

  return h(
    'div',
    { className: 'acc-root', 'data-acc-layout': layout, 'data-acc-page': active ? active.id : '', ref: rootRef },
    h(
      'header',
      { className: 'acc-header' },
      h(
        'div',
        { className: 'acc-header-text' },
        h(
          'div',
          { className: 'acc-eyebrow' },
          h('span', { className: 'acc-eyebrow-name' }, t('nav.title')),
          health.status === 'ready' && health.data
            ? h('span', { className: 'acc-version', title: String(health.data.storageRoot || '') }, `v${health.data.version}`)
            : null,
        ),
        h('h2', { className: 'acc-title' }, pageTitle),
        h('p', { className: 'acc-subtitle' }, pageDescription),
      ),
      h(
        'div',
        { className: 'acc-header-meta' },
        health.status === 'error' ? h(C.Badge, { tone: 'danger', title: String(health.error && health.error.message) }, t('common.hostUnavailable')) : null,
        h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: health.reload, title: t('nav.refreshStatusHint'), ariaLabel: t('nav.refreshStatus') }, t('nav.refreshStatus')),
      ),
    ),
    pages.length === 0
      ? h(C.Empty, { title: t('nav.empty'), hint: t('nav.emptyHint') })
      : h(
          'div',
          { className: wide ? 'acc-body' : 'acc-body acc-body-narrow' },
          wide
            ? h(
                'nav',
                { className: 'acc-nav', 'aria-label': t('nav.ariaLabel') },
                navGroups.flatMap((group) => {
                  const label = t(`nav.group.${group.id}`)
                  return [
                    h('div', { key: `group-${group.id}`, className: 'acc-nav-group', title: label }, label),
                    ...group.pages.map(renderNavItem),
                  ]
                }),
              )
            : layout === 'mid'
              ? h(
                  'div',
                  { className: 'acc-nav-stack' },
                  // Twelve pages in one wrapped bar read as a jumble at the
                  // settings panel width, so the group becomes the first tier and
                  // only its pages are shown below it.
                  h(
                    'nav',
                    { className: 'acc-nav-tabs', role: 'tablist', 'aria-label': t('nav.groupAriaLabel') },
                    navGroups.map((group) => {
                      const label = t(`nav.group.${group.id}`)
                      const selected = group.pages.some((page) => page.id === activeId)
                      return h(
                        'button',
                        {
                          key: `tab-${group.id}`,
                          type: 'button',
                          role: 'tab',
                          'aria-selected': selected ? 'true' : 'false',
                          className: `acc-nav-tab${selected ? ' is-active' : ''}`,
                          title: label,
                          onClick: () => setActiveId(group.pages[0].id),
                        },
                        label,
                      )
                    }),
                  ),
                  h(
                    'nav',
                    { className: 'acc-nav acc-nav-horizontal', 'aria-label': t('nav.ariaLabel') },
                    (navGroups.find((group) => group.pages.some((page) => page.id === activeId)) || navGroups[0] || { pages: [] }).pages.map(renderNavItem),
                  ),
                )
              : h(
                  'div',
                  { className: 'acc-narrowbar' },
                  h(C.Icon, { name: pageIcon(active), className: 'acc-narrowbar-icon' }),
                  h(
                    'select',
                    {
                      className: 'acc-select',
                      value: active ? active.id : '',
                      'aria-label': t('nav.ariaLabel'),
                      onChange: (event) => setActiveId(event.target.value),
                    },
                    navGroups.map((group) =>
                      h(
                        'optgroup',
                        { key: `group-${group.id}`, label: t(`nav.group.${group.id}`) },
                        group.pages.map((page) => h('option', { key: page.id, value: page.id }, t(page.titleKey))),
                      ),
                    ),
                  ),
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
  const currency = String(data.currency || 'USD')
  const amount = data.cost === null || data.cost === undefined ? null : Number(data.cost)
  const costText = amount === null ? null : ACC.fmt.money(amount, currency)
  // The rail is 56px wide: a sentence cannot fit there, so it shows the one
  // number that matters. With no price it shows the token count instead — the
  // count is measured, the cost is the part that is unknown.
  const narrow = props.wide === false
  const peak = data.peak?.state === 'peak' ? t('usage.chipPeak') : t('usage.chipOffPeak')
  const source = data.prices?.source === 'builtin'
    ? t('usage.chipSourceBuiltin')
    : data.prices?.source === 'table'
      ? t('usage.chipSourceTable')
      : data.prices?.source === 'config'
        ? t('usage.chipSourceConfig')
        : t('usage.chipSourceNone')
  const offPeakPercent = Math.round(Number(data.offPeakShare ?? 0) * 100)
  const classified = Math.round(Number(data.classifiedShare ?? 0) * 100)
  const exact = data.costMethod === 'partial'
    ? t('usage.chipPartialNote', { percent: String(classified) })
    : data.costMethod === 'split' && offPeakPercent > 0
      ? t('usage.chipSplitNote', { percent: String(offPeakPercent) })
      : ''
  const title = costText === null
    ? t('usage.chipTitleUnpriced', { tokens: compactTokens, peak })
    : t('usage.chipTitle', { tokens: compactTokens, cost: costText, peak, source }) + (exact.length > 0 ? ` · ${exact}` : '')
  if (narrow) {
    // The rail leaves 32px of usable width; cents are dropped once the amount
    // needs the room, and the tooltip keeps the exact figure. Unpriced days fall
    // back to the token count rather than hiding the chip.
    const railText = costText === null
      ? compactTokens
      : amount !== null && Math.abs(amount) >= 100 ? ACC.fmt.money(Math.round(amount), currency) : costText
    return h(
      'div',
      {
        className: 'acc-daily-chip',
        role: 'status',
        'aria-label': t('usage.chipLabel'),
        title,
        style: { display: 'flex', alignItems: 'center', justifyContent: 'center', minWidth: 0, width: '100%', padding: 0, fontSize: '10px', letterSpacing: '-0.2px', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary, inherit)' },
      },
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, railText),
    )
  }
  return h(
    'div',
    {
      className: 'acc-daily-chip',
      role: 'status',
      'aria-label': t('usage.chipLabel'),
      title,
      style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 10px', height: '28px', minWidth: 0, maxWidth: '100%', overflow: 'hidden', fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)' },
    },
    h('span', { style: { flex: 'none', whiteSpace: 'nowrap' } }, t('usage.chipTokens', { tokens: compactTokens })),
    h(
      'strong',
      { style: { flex: 'none', fontWeight: 500, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } },
      costText === null ? t('usage.chipUnpricedShort') : costText,
    ),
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
  const health = ACC.useAsync((context) => ACC.health(context), [])
  const version = health.status === 'ready' && health.data ? String(health.data.version || '') : ''
  return h(
    'div',
    { className: 'acc-root', 'data-acc-layout': 'standalone', 'data-acc-page': props.pageId },
    h(
      'header',
      { className: 'acc-header' },
      h(
        'div',
        { className: 'acc-header-text' },
        h(
          'div',
          { className: 'acc-eyebrow' },
          h('span', { className: 'acc-eyebrow-name' }, t('nav.title')),
          version === '' ? null : h('span', { className: 'acc-version' }, `v${version}`),
        ),
        h('h2', { className: 'acc-title' }, t(props.titleKey)),
        h('p', { className: 'acc-subtitle' }, t(props.descriptionKey)),
      ),
      h(
        'div',
        { className: 'acc-header-meta' },
        health.status === 'error' ? h(C.Badge, { tone: 'danger' }, t('common.hostUnavailable')) : null,
        h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: health.reload, title: t('nav.refreshStatusHint'), ariaLabel: t('nav.refreshStatus') }, t('nav.refreshStatus')),
      ),
    ),
    page === undefined
      ? h(C.Empty, { title: t('nav.empty'), hint: t('nav.emptyHint') })
      : h('div', { className: 'acc-body acc-body-narrow' }, page.render({ t })),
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
 * Temperature card for the official Models settings page (`settings.models.footer`).
 * One switch plus a stepped level control, persisted through the plugin's own
 * `temperature.get` / `temperature.set` methods.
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

  const header = { title: t('temp.title'), subtitle: t('temp.subtitle') }
  if (status === 'loading') {
    return h(C.Card, header, h(C.Loading, { label: t('temp.loading') }))
  }
  if (status === 'error') {
    return h(
      C.Card,
      header,
      h(C.ErrorBox, {
        error: loadError,
        label: t('temp.loadFailed'),
        onRetry: () => setReloadNonce((nonce) => nonce + 1),
      }),
    )
  }

  return h(
    C.Card,
    header,
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'center', gap: '12px' } },
        h('span', { style: { fontSize: '13px', color: 'var(--acc-fg)' } }, t('temp.switch')),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': enabled,
            'aria-label': `${t('temp.switch')}: ${enabled ? t('temp.on') : t('temp.off')}`,
            className: `acc-btn${enabled ? ' acc-btn-primary' : ' acc-btn-default'}`,
            disabled: saving,
            onClick: () => { setEnabled(!enabled); markChanged() },
          },
          enabled ? t('temp.on') : t('temp.off'),
        ),
      ),
      h(
        'div',
        { className: 'acc-field' },
        h('span', { className: 'acc-label' }, t('temp.levelLabel')),
        h(
          'div',
          { className: 'acc-tabs', role: 'group', 'aria-label': t('temp.levelLabel'), style: { alignSelf: 'flex-start' } },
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
      ),
      h(
        'div',
        { className: 'acc-field' },
        h('span', { className: 'acc-label' }, t('temp.customLabel')),
        h(
          'div',
          { className: 'acc-row' },
          h('input', {
            type: 'range',
            min: 0,
            max: 2,
            step: 0.05,
            value: parsed === null ? value : parsed,
            'aria-label': t('temp.sliderAria'),
            'aria-describedby': parsed === null ? 'acc-temperature-hint acc-temperature-invalid' : 'acc-temperature-hint',
            disabled: !enabled || saving,
            style: { flex: '1 1 160px', minWidth: '120px', accentColor: 'var(--acc-accent)' },
            onChange: (event) => choose(Number(event.target.value)),
          }),
          h('input', {
            type: 'number',
            className: 'acc-input',
            min: 0,
            max: 2,
            step: 0.05,
            value: valueText,
            'aria-label': t('temp.customLabel'),
            'aria-invalid': parsed === null,
            'aria-describedby': parsed === null ? 'acc-temperature-hint acc-temperature-invalid' : 'acc-temperature-hint',
            disabled: !enabled || saving,
            style: { width: '84px' },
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
          h('span', { id: 'acc-temperature-hint', style: { fontSize: '12px', color: 'var(--acc-fg-weak)' } }, t('temp.valueHint')),
        ),
      ),
      parsed === null
        ? h('p', { id: 'acc-temperature-invalid', role: 'alert', style: { margin: 0, fontSize: '12px', color: 'var(--acc-danger-text)' } }, t('temp.invalid'))
        : null,
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'center' } },
        h(
          'span',
          { style: { fontSize: '12px', color: 'var(--acc-fg-weak)' } },
          notice === 'saved' && !dirty ? t('temp.saved') : dirty ? t('temp.unsaved') : '',
        ),
        h(
          C.Btn,
          { tone: 'primary', disabled: saving || parsed === null || !dirty, onClick: save },
          saving ? t('common.loading') : t('common.save'),
        ),
      ),
      saveError
        ? h(C.Notice, { tone: 'danger' }, `${t('temp.saveFailed')}: ${saveError.code || 'error'} · ${saveError.message || saveError}`)
        : null,
      h('p', { style: { margin: 0, fontSize: '12px', color: 'var(--acc-fg-weak)' } }, t('temp.warning')),
    ),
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
  // Official Models settings page footer: one temperature switch + level card.
  ctx.slots.inject('settings.models.footer', () =>
    ctx.slots.register(
      { name: 'settings.models.footer', id: 'acc-temperature', order: 50, label: () => t('temp.title') },
      (slotProps) => h(ModelsTemperatureCard, { ...slotProps, t }),
    ),
  )
}

return { inject: ['slots', 'locale'], apply }
