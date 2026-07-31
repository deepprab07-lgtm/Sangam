/**
 * 9:16 platform safe-zone guides for the program monitor: action-safe and
 * title-safe drawn as outlined rects (Doc 04 §3.1). White hairlines, never
 * red — red is reserved for playhead/primary/Claude.
 */

export function SafeZoneOverlay() {
  return (
    <div className="safezone" aria-hidden="true">
      <div className="safezone-rect action">
        <span className="safezone-label">ACTION SAFE</span>
      </div>
      <div className="safezone-rect title">
        <span className="safezone-label">TITLE SAFE</span>
      </div>
    </div>
  );
}
