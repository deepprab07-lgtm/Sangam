/**
 * `.sgt` templates in the app (Doc 01 §6 — "our .mogrt-equivalent: lock a
 * design, expose text/colors/media slots").
 *
 * WHY IT LIVES IN THE MOTION WORKSPACE. A template is a DESIGN, not an asset:
 * the format rule is that it carries no media files at all — every clip in it
 * is either a virtual text/shape/adjustment layer or a media SLOT the
 * instantiator fills from their own bin. `createTemplate` derives its text
 * slots from `text.basic` layers and its colour slots from text/shape/key
 * colours, and instantiating one drops layers, effects and keyframe curves
 * onto new tracks — which is precisely what the Layers bar directly above
 * this does for a single text or shape layer. A template is the multi-layer
 * version of that button, so it belongs beside it.
 *
 * The Media workspace was the alternative and is the wrong room: its whole
 * vocabulary is footage — poster frames, durations, resolutions, proxies, how
 * many clips use this file. A template has none of those properties by
 * construction, and "browse assets" would put the one thing with no media
 * next to the media browser.
 *
 * Both halves drive the ordinary command API: `create_template` /
 * `list_templates` (host commands, like get_waveform and get_media_thumbnail
 * — see src/shared/commands.ts for why they are not MCP tools) and the
 * `instantiate_template` op through `apply_edits`, which is the SAME op an
 * agent calls, resolving the template by name host-side.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { FilePlus2, LayoutTemplate, RefreshCw } from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { describeError, describeIssues } from '../hooks/errors.ts';
import { useMediaList } from '../hooks/useMediaList.ts';
import type { CommandMap } from '../../shared/commands.ts';
import { useT } from '../i18n.ts';

type TemplateSummary = CommandMap['list_templates']['result']['templates'][number];
type SlotSummary = TemplateSummary['slots'][number];

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Clips the user can fold into a template, newest track first, in time order. */
interface ClipChoice {
  id: string;
  label: string;
  trackName: string;
  startSeconds: number;
}

export function TemplatesPanel() {
  const t = useT();
  const { summary, playhead, selectedClipId, mutate, refresh, revision } = useProject();
  const { items: media, byId: mediaById } = useMediaList();

  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [invalid, setInvalid] = useState<Array<{ fileName: string; reason: string }>>([]);
  const [chosen, setChosen] = useState<string>('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [issue, setIssue] = useState<string | null>(null);

  const loadTemplates = useCallback(async (): Promise<void> => {
    if (summary === null) return;
    try {
      const res = await invoke('list_templates', {});
      // Defensive: this panel renders inside every Motion mount, including
      // hosts (and tests) whose command map predates list_templates.
      setTemplates(Array.isArray(res.templates) ? res.templates : []);
      setInvalid(Array.isArray(res.invalid) ? res.invalid : []);
    } catch (err) {
      setIssue(describeError(err));
    }
  }, [summary]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates, revision]);

  const template = templates.find((t) => t.fileName === chosen) ?? null;

  // A new template resets the form to its own defaults — a leftover value from
  // the previous design would silently fill a slot it was never written for.
  useEffect(() => {
    if (template === null) {
      setValues({});
      return;
    }
    const next: Record<string, string> = {};
    for (const slot of template.slots) {
      if (slot.default !== undefined) next[slot.key] = String(slot.default);
    }
    setValues(next);
  }, [template?.fileName]); // eslint-disable-line react-hooks/exhaustive-deps

  const clipChoices = useMemo<ClipChoice[]>(() => {
    const out: ClipChoice[] = [];
    for (const track of summary?.tracks ?? []) {
      for (const clip of track.clips) {
        const item = mediaById.get(clip.media);
        const label =
          item === undefined
            ? clip.id
            : item.kind === 'text'
              ? t('templates.textLayer')
              : item.kind === 'shape'
                ? t('templates.shapeLayer')
                : item.kind === 'adjustment'
                  ? t('templates.adjustmentLayer')
                  : item.name;
        out.push({ id: clip.id, label, trackName: track.name, startSeconds: clip.startSeconds });
      }
    }
    out.sort((a, b) => a.startSeconds - b.startSeconds);
    return out;
  }, [summary, mediaById, t]);

  // The current selection is the starting point — that is what "save this as a
  // template" means — but a design is usually more than one clip, so the list
  // stays editable rather than being taken silently.
  useEffect(() => {
    if (selectedClipId !== null) setPicked([selectedClipId]);
  }, [selectedClipId]);

  const missing = useMemo(() => {
    if (template === null) return [];
    return template.slots.filter((s) => s.required && (values[s.key] ?? '').trim() === '');
  }, [template, values]);

  const mediaFor = (slot: SlotSummary): typeof media => {
    const kinds = slot.mediaKinds;
    return media.filter(
      (m) =>
        m.kind !== 'text' &&
        m.kind !== 'shape' &&
        m.kind !== 'adjustment' &&
        (kinds === undefined || kinds.length === 0 || kinds.includes(m.kind)),
    );
  };

  const instantiate = async (): Promise<void> => {
    if (template === null || busy) return;
    setBusy(true);
    setIssue(null);
    setNote(null);
    try {
      const filled: Record<string, string | number> = {};
      for (const slot of template.slots) {
        const raw = (values[slot.key] ?? '').trim();
        if (raw === '') continue;
        filled[slot.key] = slot.kind === 'number' ? Number(raw) : raw;
      }
      const res = await mutate(() =>
        invoke('apply_edits', {
          ops: [
            {
              op: 'instantiate_template',
              // A REFERENCE, not the design: the host loads the .sgt. Exactly
              // what an agent sends through the same op.
              template: template.fileName,
              at: round3(Math.max(0, playhead)),
              ...(Object.keys(filled).length > 0 ? { values: filled } : {}),
            },
          ],
          description: `instantiate template ${template.name}`,
        }),
      );
      if (!res.ok) {
        setIssue(describeIssues(res.issues));
        return;
      }
      const warnings = res.results?.flatMap((r) => r.warnings) ?? [];
      const placed = t('templates.placed', {
        name: template.name,
        time: round3(Math.max(0, playhead)),
      });
      setNote(placed + (warnings.length > 0 ? ` ${warnings.join(' ')}` : ''));
    } catch (err) {
      setIssue(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const save = async (): Promise<void> => {
    if (busy || picked.length === 0 || name.trim() === '') return;
    setBusy(true);
    setIssue(null);
    setNote(null);
    try {
      const res = await invoke('create_template', { clips: picked, name: name.trim() });
      const saved = t(res.slots.length === 1 ? 'templates.savedOne' : 'templates.savedMany', {
        file: res.fileName,
        count: res.slots.length,
      });
      setNote(saved + (res.warnings.length > 0 ? `. ${res.warnings.join(' ')}` : '.'));
      setName('');
      await loadTemplates();
      setChosen(res.fileName);
      await refresh();
    } catch (err) {
      setIssue(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  if (summary === null) return null;

  return (
    <div className="motion-section motion-templates" data-testid="templates-panel">
      <div className="motion-section-title">
        <LayoutTemplate size={13} />
        <span>{t('templates.title')}</span>
        <button
          className="ghost motion-section-remove"
          aria-label={t('templates.reload')}
          title={t('templates.reload.title')}
          onClick={() => void loadTemplates()}
        >
          <RefreshCw size={12} />
        </button>
      </div>

      <div className="motion-template-block">
        <label className="motion-template-field">
          <span>{t('templates.use')}</span>
          <select
            aria-label={t('templates.select')}
            value={chosen}
            disabled={busy || templates.length === 0}
            onChange={(e) => setChosen(e.target.value)}
          >
            <option value="">
              {templates.length === 0 ? t('templates.none') : t('templates.choose')}
            </option>
            {templates.map((item) => (
              <option key={item.fileName} value={item.fileName}>
                {t('templates.optionLabel', {
                  name: item.name,
                  slots: t(item.slots.length === 1 ? 'templates.slots.one' : 'templates.slots.many', {
                    count: item.slots.length,
                  }),
                })}
              </option>
            ))}
          </select>
        </label>

        {template !== null && (
          <>
            <p className="muted motion-hint">
              {t('templates.design', {
                width: template.design.width,
                height: template.design.height,
                duration: template.durationSeconds.toFixed(2),
              })}
              {(template.design.width !== summary.settings.width ||
                template.design.height !== summary.settings.height) &&
                ` ${t('templates.rescale')}`}
            </p>
            {template.slots.map((slot) => (
              <label key={slot.key} className="motion-template-field">
                <span>
                  {slot.label}
                  {slot.required && <span className="motion-template-required"> *</span>}
                </span>
                {slot.kind === 'media' ? (
                  <select
                    aria-label={slot.label}
                    value={values[slot.key] ?? ''}
                    disabled={busy}
                    onChange={(e) => setValues((v) => ({ ...v, [slot.key]: e.target.value }))}
                  >
                    <option value="">{t('templates.chooseMedia')}</option>
                    {mediaFor(slot).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type={slot.kind === 'number' ? 'number' : 'text'}
                    aria-label={slot.label}
                    value={values[slot.key] ?? ''}
                    disabled={busy}
                    placeholder={slot.default === undefined ? t('templates.required') : String(slot.default)}
                    onChange={(e) => setValues((v) => ({ ...v, [slot.key]: e.target.value }))}
                  />
                )}
              </label>
            ))}
            <button
              className="primary motion-template-btn"
              disabled={busy || missing.length > 0}
              title={
                missing.length > 0
                  ? t('templates.fillIn', { fields: missing.map((slot) => slot.label).join(', ') })
                  : t('templates.addTitle')
              }
              onClick={() => void instantiate()}
            >
              <LayoutTemplate size={13} />
              {t('templates.add')}
            </button>
          </>
        )}
      </div>

      <div className="motion-template-block">
        <span className="motion-template-heading">{t('templates.saveHeading')}</span>
        <label className="motion-template-field">
          <span>{t('templates.name')}</span>
          <input
            type="text"
            aria-label={t('templates.nameLabel')}
            value={name}
            disabled={busy}
            placeholder={t('templates.namePlaceholder')}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="motion-template-clips" role="group" aria-label={t('templates.clipsGroup')}>
          {clipChoices.length === 0 ? (
            <span className="muted">{t('templates.emptyTimeline')}</span>
          ) : (
            clipChoices.map((c) => (
              <label key={c.id} className="motion-template-clip">
                <input
                  type="checkbox"
                  checked={picked.includes(c.id)}
                  disabled={busy}
                  onChange={(e) =>
                    setPicked((p) => (e.target.checked ? [...new Set([...p, c.id])] : p.filter((id) => id !== c.id)))
                  }
                />
                <span>{c.label}</span>
                <span className="muted timecode">
                  {c.trackName} · {c.startSeconds.toFixed(2)}s
                </span>
              </label>
            ))
          )}
        </div>
        <button
          className="ghost motion-template-btn"
          disabled={busy || picked.length === 0 || name.trim() === ''}
          title={t('templates.saveTitle')}
          onClick={() => void save()}
        >
          <FilePlus2 size={13} />
          {t(picked.length === 1 ? 'templates.saveOne' : 'templates.saveMany', { count: picked.length })}
        </button>
        <p className="muted motion-hint">{t('templates.note')}</p>
      </div>

      {invalid.length > 0 && (
        <p className="muted motion-hint">
          {t(invalid.length === 1 ? 'templates.invalidOne' : 'templates.invalidMany', {
            count: invalid.length,
            names: invalid.map((entry) => entry.fileName).join(', '),
          })}
        </p>
      )}
      {note !== null && <p className="muted motion-hint">{note}</p>}
      {issue !== null && <p className="motion-issue">{issue}</p>}
    </div>
  );
}
