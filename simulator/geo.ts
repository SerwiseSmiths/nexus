import type { Scenario, SimLocation } from './scenario';

// ---------------------------------------------------------------------------
// Where things are in a scenario. Shared by the engine (to create addresses)
// and the GUI (to draw the map).
// ---------------------------------------------------------------------------

const KM_PER_DEG_LAT = 111.32;

export interface ResolvedPoint {
  lat?:  number;
  lng?:  number;
  city?: string;
}

// km east/north of the scenario centre, for drawing. Null = no map pin.
export interface MapPoint {
  name:   string;
  city:   string | null;
  xKm:    number | null;
  yKm:    number | null;
}

export interface World {
  center:     { lat: number; lng: number; city: string };
  providers:  (MapPoint & { skills: string[]; onDuty: boolean; online: boolean; active: boolean })[];
  complaints: (MapPoint & { device: string; preexisting: boolean })[];
  maxDistanceKm: number;
}

export function resolveLocation(location: SimLocation, center: Scenario['center']): ResolvedPoint | null {
  if (location === 'none') return null;
  if ('lat' in location) return { lat: location.lat, lng: location.lng, city: location.city ?? center.city };
  const off = location as { north?: number; south?: number; east?: number; west?: number; city?: string };
  const hasOffset = ['north', 'south', 'east', 'west'].some((k) => k in off);
  if (!hasOffset && off.city) return { city: off.city }; // city only, no pin
  const northKm = (off.north ?? 0) - (off.south ?? 0);
  const eastKm = (off.east ?? 0) - (off.west ?? 0);
  return {
    lat:  center.lat + northKm / KM_PER_DEG_LAT,
    lng:  center.lng + eastKm / (KM_PER_DEG_LAT * Math.cos((center.lat * Math.PI) / 180)),
    city: off.city ?? center.city,
  };
}

function toMap(name: string, p: ResolvedPoint | null, center: Scenario['center']): MapPoint {
  if (!p || p.lat === undefined || p.lng === undefined) return { name, city: p?.city ?? null, xKm: null, yKm: null };
  return {
    name,
    city: p.city ?? null,
    yKm:  (p.lat - center.lat) * KM_PER_DEG_LAT,
    xKm:  (p.lng - center.lng) * KM_PER_DEG_LAT * Math.cos((center.lat * Math.PI) / 180),
  };
}

export function resolveWorld(scenario: Scenario): World {
  const c = scenario.center;
  return {
    center: c,
    maxDistanceKm: scenario.settings.maxDistanceKm ?? 15,
    providers: scenario.providers.map((p) => ({
      ...toMap(p.name, resolveLocation(p.location, c), c),
      skills: p.skills, onDuty: p.onDuty, online: p.online, active: p.active,
    })),
    complaints: scenario.complaints.map((x) => ({
      ...toMap(x.name, resolveLocation(x.location, c), c),
      device: x.device, preexisting: !!x.raisedAt,
    })),
  };
}
