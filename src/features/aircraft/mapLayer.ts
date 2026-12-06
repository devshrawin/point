import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
import type { Aircraft } from './types';

export interface AircraftMapLayer {
  update(list: Aircraft[]): void;
  setVisible(v: boolean): void;
  remove(): void;
}

const SRC = 'pt-aircraft';
const LYR = 'pt-aircraft-symbols';
const ICON = 'pt-aircraft-icon';

export interface AircraftFeatureProps {
  id: string;
  callsign: string;
  track: number;
  altM: number;
  type: string;
}

/** Pure helper (testable without a map). Grounded aircraft are skipped. */
export function toFeatureCollection(list: Aircraft[]): GeoJSON.FeatureCollection<GeoJSON.Point, AircraftFeatureProps> {
  return {
    type: 'FeatureCollection',
    features: list
      .filter((a) => !a.onGround)
      .map((a) => ({
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: [a.lon, a.lat] },
        properties: {
          id: a.id,
          callsign: a.callsign ?? '',
          track: a.trackDeg ?? 0,
          altM: Math.round(a.altM),
          type: a.type ?? '',
        },
      })),
  };
}

function makeIcon(): ImageData | null {
  if (typeof document === 'undefined') return null;
  const size = 48;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (!g) return null;
  g.translate(size / 2, size / 2);
  g.fillStyle = '#7fd0ff';
  g.strokeStyle = '#06203a';
  g.lineWidth = 2;
  g.beginPath(); // plane pointing up (north)
  g.moveTo(0, -20);
  g.lineTo(4, -6);
  g.lineTo(20, 4);
  g.lineTo(20, 8);
  g.lineTo(4, 3);
  g.lineTo(3, 14);
  g.lineTo(9, 18);
  g.lineTo(9, 21);
  g.lineTo(0, 19);
  g.lineTo(-9, 21);
  g.lineTo(-9, 18);
  g.lineTo(-3, 14);
  g.lineTo(-4, 3);
  g.lineTo(-20, 8);
  g.lineTo(-20, 4);
  g.lineTo(-4, -6);
  g.closePath();
  g.fill();
  g.stroke();
  return g.getImageData(0, 0, size, size);
}

/** Adds (or re-adds after a style reload via update) the aircraft source+layer. Call after map 'load'. */
export function addAircraftLayer(map: MapLibreMap, onSelect?: (id: string) => void): AircraftMapLayer {
  let last: Aircraft[] = [];

  function ensure(): void {
    if (!map.getStyle()) return;
    if (!map.getSource(SRC)) map.addSource(SRC, { type: 'geojson', data: toFeatureCollection(last) });
    if (!map.hasImage(ICON)) {
      const img = makeIcon();
      if (img) map.addImage(ICON, img, { pixelRatio: 2 });
    }
    if (!map.getLayer(LYR)) {
      map.addLayer({
        id: LYR,
        type: 'symbol',
        source: SRC,
        layout: {
          'icon-image': ICON,
          'icon-size': 0.6,
          'icon-rotate': ['get', 'track'],
          'icon-rotation-alignment': 'map',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'text-field': ['get', 'callsign'],
          'text-size': 10,
          'text-offset': [0, 1.6],
          'text-optional': true,
        },
        paint: { 'text-color': '#ffffff', 'text-halo-color': '#000000', 'text-halo-width': 1 },
      });
    }
  }

  const clickHandler = (e: { features?: { properties?: Record<string, unknown> }[] }) => {
    const id = e.features?.[0]?.properties?.id;
    if (typeof id === 'string') onSelect?.(id);
  };
  ensure();
  if (onSelect) map.on('click', LYR, clickHandler);

  return {
    update(list) {
      last = list;
      ensure();
      (map.getSource(SRC) as GeoJSONSource | undefined)?.setData(toFeatureCollection(list));
    },
    setVisible(v) {
      if (map.getLayer(LYR)) map.setLayoutProperty(LYR, 'visibility', v ? 'visible' : 'none');
    },
    remove() {
      if (onSelect) map.off('click', LYR, clickHandler);
      if (map.getLayer(LYR)) map.removeLayer(LYR);
      if (map.getSource(SRC)) map.removeSource(SRC);
      if (map.hasImage(ICON)) map.removeImage(ICON);
    },
  };
}
