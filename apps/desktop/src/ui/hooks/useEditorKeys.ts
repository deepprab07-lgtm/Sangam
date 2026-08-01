/**
 * The Edit-workspace keyboard map (Doc 04 §5), bound on window with focus
 * guards: keys are ignored while typing in inputs/textareas/selects or
 * contenteditable regions. Handlers live in a ref, so callers can pass fresh
 * closures every render without re-binding the listener.
 */

import { useEffect, useRef } from 'react';

export interface EditorKeyHandlers {
  /** Space — toggle preview playback. */
  onTogglePlay?: () => void;
  /** I / O — set in/out marks at the playhead. */
  onSetIn?: () => void;
  onSetOut?: () => void;
  /** M — add a marker at the playhead. */
  onAddMarker?: () => void;
  /** , / . — three-point insert / overwrite from the source clip. */
  onInsertEdit?: () => void;
  onOverwriteEdit?: () => void;
  /** C / V — razor / selection tool. */
  onRazorTool?: () => void;
  onSelectTool?: () => void;
  /** S — snap toggle. */
  onToggleSnap?: () => void;
  /** Cmd/Ctrl+Z. */
  onUndo?: () => void;
  /** Cmd/Ctrl+K — razor the selected clip at the playhead. */
  onRazorAtPlayhead?: () => void;
  /** Delete / Backspace; ripple=true when Shift is held. */
  onDelete?: (ripple: boolean) => void;
  /** = / - / \ zoom controls. */
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onZoomFit?: () => void;
  /** Home / End — playhead to sequence start/end. */
  onHome?: () => void;
  onEnd?: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function useEditorKeys(handlers: EditorKeyHandlers, enabled = true): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      if (isEditableTarget(e.target)) return;
      const h = handlersRef.current;

      if (e.metaKey || e.ctrlKey) {
        const key = e.key.toLowerCase();
        if (key === 'z' && !e.shiftKey && h.onUndo) {
          e.preventDefault();
          h.onUndo();
        } else if (key === 'k' && h.onRazorAtPlayhead) {
          e.preventDefault();
          h.onRazorAtPlayhead();
        }
        return;
      }
      if (e.altKey) return;

      switch (e.key) {
        case ' ':
          e.preventDefault();
          h.onTogglePlay?.();
          return;
        case 'Delete':
        case 'Backspace':
          e.preventDefault();
          h.onDelete?.(e.shiftKey);
          return;
        case 'Home':
          e.preventDefault();
          h.onHome?.();
          return;
        case 'End':
          e.preventDefault();
          h.onEnd?.();
          return;
        case '=':
        case '+':
          h.onZoomIn?.();
          return;
        case '-':
        case '_':
          h.onZoomOut?.();
          return;
        case '\\':
          h.onZoomFit?.();
          return;
        case ',':
          e.preventDefault();
          h.onInsertEdit?.();
          return;
        case '.':
          e.preventDefault();
          h.onOverwriteEdit?.();
          return;
        default:
          break;
      }
      switch (e.key.toLowerCase()) {
        case 'i':
          h.onSetIn?.();
          return;
        case 'o':
          h.onSetOut?.();
          return;
        case 'm':
          h.onAddMarker?.();
          return;
        case 'c':
          h.onRazorTool?.();
          return;
        case 'v':
          h.onSelectTool?.();
          return;
        case 's':
          h.onToggleSnap?.();
          return;
        default:
          return;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
