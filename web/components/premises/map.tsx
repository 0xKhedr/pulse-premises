'use client';

import dynamic from 'next/dynamic';

/** The OpenLayers map, loaded in the browser only (it needs a DOM and canvas). */
const PremisesMap = dynamic(() => import('./premises-map'), {
  ssr: false,
  loading: () => <div className="canvas-empty">Loading map…</div>,
});

export default PremisesMap;
export type { MapFocusFilter, MapLayersState, PremisesMapProps, SiteViewState } from './premises-map';
