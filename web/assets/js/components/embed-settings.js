// Account → "Link embeds": templates for how share-page links unfurl (Discord etc.), with
// placeholder chips, color, image-only toggle and a live Discord-style preview rendered by the server.
import { h, mount as setChildren, debounce } from '../dom.js';
import { icon } from '../icons.js';
import { get, put, post, del, errorMessage, superseded } from '../api.js';
import { store } from '../state.js';
import { button, field, input, formError, showError, switchControl, skeletonRows, errorState, withBusy } from './ui.js';
import { confirmDialog } from './dialog.js';
import { toast } from './toast.js';

const HEX = /^#[0-9a-f]{6}$/i;
const TEMPLATE_KEYS = ['site_name', 'author', 'title', 'description'];

/** Discord-like embed preview for a render result. */
function renderPreview(r) {
  const color = HEX.test(r.color || '') ? r.color : '#5865f2';
  const media =
    r.media === 'image'
      ? h('div', { class: 'embed-prev__image', 'aria-hidden': 'true' }, icon('file-image', { size: 28 }), h('span', null, 'screenshot.png'))
      : r.media === 'video'
        ? h('div', { class: 'embed-prev__image embed-prev__image--video', 'aria-hidden': 'true' }, h('span', { class: 'embed-prev__play' }, icon('play', { size: 20 })))
        : null;
  if (r.media_only && (r.media === 'image' || r.media === 'video')) {
    return h('div', { class: 'embed-prev embed-prev--bare' }, media);
  }
  // Discord's video layout drops the description; the server moves it into the provider line.
  const video = r.media === 'video';
  const descLine = (r.description || '').split('\n').map((l) => l.trim()).filter(Boolean).join(' · ');
  const provider = video && descLine ? [r.site_name, descLine].filter(Boolean).join(' · ') : r.site_name;
  const textCol = h(
    'div',
    { class: 'embed-prev__text' },
    provider ? h('p', { class: 'embed-prev__provider' }, provider) : null,
    r.author ? h('p', { class: 'embed-prev__author' }, r.author) : null,
    r.title ? h('p', { class: 'embed-prev__title' }, r.title) : null,
    !video && r.description ? h('p', { class: 'embed-prev__desc' }, r.description) : null,
  );
  const thumb = r.media === 'none' ? h('div', { class: 'embed-prev__thumb', 'aria-hidden': 'true' }, icon('logo', { size: 26 })) : null;
  return h('div', { class: 'embed-prev', style: { '--embed-color': color } }, h('div', { class: 'embed-prev__row' }, textCol, thumb), media);
}

/** The account card body. Returns {el, dispose}. */
export function embedSettingsPanel() {
  const body = h('div', { class: 'stack' }, skeletonRows(3));
  const el = h('div', { class: 'embeds' }, body);
  const ctl = new AbortController();
  let renderCtl = null;
  let cancelRefresh = null;

  async function load() {
    try {
      const data = await get('/api/embed-settings', { signal: ctl.signal });
      build(data);
    } catch (err) {
      if (ctl.signal.aborted || err.name === 'AbortError') return;
      setChildren(body, errorState(err, load));
    }
  }

  function build({ settings, defaults, placeholders }) {
    const inputs = {
      site_name: input({ maxlength: '256', autocomplete: 'off', spellcheck: 'false', placeholder: defaults.site_name }),
      author: input({ maxlength: '256', autocomplete: 'off', spellcheck: 'false', placeholder: 'No author line' }),
      title: input({ maxlength: '256', autocomplete: 'off', spellcheck: 'false', placeholder: defaults.title }),
      description: h('textarea', { class: 'input', rows: '3', maxlength: '1024', spellcheck: 'false', placeholder: defaults.description }),
    };
    const colorPick = h('input', { type: 'color', class: 'embeds__color', 'aria-label': 'Embed color' });
    const colorHex = input({ class: 'input mono embeds__hex', maxlength: '7', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Embed color (hex)' });
    const mediaOnly = switchControl({ label: 'Show images and videos without the text card', description: 'Image and video shares unfurl as the media alone, with no title or description.' });
    const mediaOnlyInput = mediaOnly.querySelector('.switch__input');
    const err = formError();
    const previewSlot = h('div', { class: 'embeds__preview', 'aria-live': 'polite' });

    // Placeholder chips insert at the caret of the template field that was focused last.
    let target = inputs.title;
    for (const key of TEMPLATE_KEYS) inputs[key].addEventListener('focus', () => (target = inputs[key]));
    const chips = h(
      'div',
      { class: 'embeds__chips', role: 'group', 'aria-label': 'Insert placeholder' },
      placeholders.map((p) =>
        h(
          'button',
          {
            type: 'button',
            class: 'embeds__chip',
            title: p.description,
            onClick: () => {
              const token = `{${p.key}}`;
              const start = target.selectionStart ?? target.value.length;
              const end = target.selectionEnd ?? start;
              target.setRangeText(token, start, end, 'end');
              target.focus();
              target.dispatchEvent(new Event('input', { bubbles: true }));
            },
          },
          `{${p.key}}`,
        ),
      ),
    );

    function fill(s) {
      for (const key of TEMPLATE_KEYS) inputs[key].value = s[key] ?? '';
      colorPick.value = HEX.test(s.color) ? s.color.toLowerCase() : '#5865f2';
      colorHex.value = s.color ?? '';
      colorHex.removeAttribute('aria-invalid');
      mediaOnlyInput.checked = !!s.media_only;
    }

    function current() {
      const out = {};
      for (const key of TEMPLATE_KEYS) out[key] = inputs[key].value;
      out.color = colorHex.value.trim();
      out.media_only = mediaOnlyInput.checked;
      return out;
    }

    function validate(s) {
      if (!HEX.test(s.color)) {
        colorHex.setAttribute('aria-invalid', 'true');
        return 'Color must be a hex value like #5865F2.';
      }
      colorHex.removeAttribute('aria-invalid');
      return null;
    }

    const refresh = debounce(async () => {
      const s = current();
      const problem = validate(s);
      if (problem) {
        setChildren(previewSlot, h('p', { class: 'embeds__preview-error' }, problem));
        return;
      }
      renderCtl?.abort(superseded('Preview superseded'));
      renderCtl = new AbortController();
      const signal = renderCtl.signal;
      try {
        const r = await post('/api/embed-settings/render', { settings: s }, { signal });
        if (!signal.aborted) setChildren(previewSlot, renderPreview(r));
      } catch (error) {
        if (signal.aborted || error.name === 'AbortError') return;
        setChildren(previewSlot, h('p', { class: 'embeds__preview-error' }, errorMessage(error)));
      }
    }, 300);
    cancelRefresh = refresh.cancel;

    colorPick.addEventListener('input', () => {
      colorHex.value = colorPick.value;
      refresh();
    });
    colorHex.addEventListener('input', () => {
      const v = colorHex.value.trim();
      if (HEX.test(v)) colorPick.value = v.toLowerCase();
      refresh();
    });
    for (const key of TEMPLATE_KEYS) inputs[key].addEventListener('input', refresh);
    mediaOnlyInput.addEventListener('change', refresh);

    const saveBtn = button({ label: 'Save embed', icon: 'check', variant: 'primary', type: 'submit' });
    const resetBtn = button({
      label: 'Reset to defaults',
      icon: 'refresh',
      variant: 'ghost',
      onClick: async () => {
        const ok = await confirmDialog({ title: 'Reset link embeds?', message: 'Your templates and color go back to the defaults.', confirmLabel: 'Reset' });
        if (!ok) return;
        try {
          await withBusy(resetBtn, () => del('/api/embed-settings'));
          fill(defaults);
          showError(err, null);
          refresh();
          toast.success('Link embeds reset to the defaults');
        } catch (error) {
          showError(err, errorMessage(error));
        }
      },
    });

    const form = h(
      'form',
      { class: 'stack', novalidate: true },
      h('p', { class: 'muted adm-note' }, 'Applies to your share page links (/s/…). Direct file links show the file itself and cannot carry text.'),
      err,
      h(
        'div',
        { class: 'embeds__grid' },
        h(
          'div',
          { class: 'stack embeds__fields' },
          field({ label: 'Site name', control: inputs.site_name }),
          field({ label: 'Author', control: inputs.author, hint: 'Shown above the title (Discord shows it through oEmbed).' }),
          field({ label: 'Title', control: inputs.title }),
          field({ label: 'Description', control: inputs.description }),
          h('div', { class: 'field' }, h('span', { class: 'field__label' }, 'Placeholders'), chips),
          h('div', { class: 'field' }, h('span', { class: 'field__label' }, 'Color'), h('div', { class: 'embeds__color-row' }, colorPick, colorHex)),
          mediaOnly,
        ),
        h('div', { class: 'embeds__preview-col' }, h('span', { class: 'field__label' }, 'Preview'), previewSlot, h('p', { class: 'field__hint' }, `Sample: a 1.4 MiB screenshot shared on ${store.config?.site_name || 'Kioku'}.`)),
      ),
      h('div', { class: 'form-actions' }, resetBtn, saveBtn),
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      showError(err, null);
      const s = current();
      const problem = validate(s);
      if (problem) {
        showError(err, problem);
        colorHex.focus();
        return;
      }
      try {
        const res = await withBusy(saveBtn, () => put('/api/embed-settings', s));
        fill(res.settings);
        toast.success('Link embeds saved');
      } catch (error) {
        showError(err, errorMessage(error));
      }
    });

    fill(settings);
    setChildren(body, form);
    refresh();
  }

  load();
  return {
    el,
    dispose() {
      ctl.abort(superseded('Account closed'));
      renderCtl?.abort(superseded('Account closed'));
      cancelRefresh?.();
    },
  };
}
