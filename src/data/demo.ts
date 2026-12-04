import type { Feature, FeatureCollection, Geometry } from 'geojson';

/**
 * DUMMY DEMONSTRATION DATA — Lahore.
 *
 * Coordinates are approximate and were assembled to exercise the tools, not
 * surveyed. Nothing here is an authoritative record of any facility. Replace it
 * with your own data before producing anything for publication or decision-making.
 */

type Row = [name: string, lat: number, lon: number, extra?: Record<string, unknown>];

const point = (r: Row, base: Record<string, unknown>): Feature => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [r[2], r[1]] },
  properties: { name: r[0], ...base, ...(r[3] ?? {}) },
});

const collection = (features: Feature[]):
  FeatureCollection => ({ type: 'FeatureCollection', features });

/* ------------------------- hospitals ------------------------- */

const HOSPITALS: Row[] = [
  ['Mayo Hospital', 31.5725, 74.3095, { tier: 'Tertiary', sector: 'Public', beds: 2300 }],
  ['Jinnah Hospital', 31.4820, 74.2960, { tier: 'Tertiary', sector: 'Public', beds: 1200 }],
  ['Services Hospital', 31.5445, 74.3285, { tier: 'Tertiary', sector: 'Public', beds: 1150 }],
  ['Sir Ganga Ram Hospital', 31.5640, 74.3215, { tier: 'Tertiary', sector: 'Public', beds: 700 }],
  ['Shaukat Khanum Memorial', 31.4690, 74.2690, { tier: 'Specialist', sector: 'Trust', beds: 195 }],
  ['Children’s Hospital', 31.5205, 74.3270, { tier: 'Specialist', sector: 'Public', beds: 1100 }],
  ['Lahore General Hospital', 31.4885, 74.3105, { tier: 'Tertiary', sector: 'Public', beds: 1400 }],
  ['Punjab Institute of Cardiology', 31.5405, 74.3245, { tier: 'Specialist', sector: 'Public', beds: 400 }],
  ['PKLI & Research Centre', 31.4505, 74.4360, { tier: 'Specialist', sector: 'Public', beds: 400 }],
  ['Sheikh Zayed Hospital', 31.4790, 74.2855, { tier: 'Tertiary', sector: 'Public', beds: 600 }],
  ['Doctors Hospital', 31.4845, 74.2805, { tier: 'General', sector: 'Private', beds: 200 }],
  ['National Hospital', 31.4760, 74.4050, { tier: 'General', sector: 'Private', beds: 250 }],
  ['Hameed Latif Hospital', 31.5110, 74.3185, { tier: 'General', sector: 'Private', beds: 220 }],
  ['Fatima Memorial Hospital', 31.5340, 74.3175, { tier: 'Teaching', sector: 'Trust', beds: 550 }],
  ['Omar Hospital', 31.5365, 74.3295, { tier: 'General', sector: 'Private', beds: 120 }],
  ['Surgimed Hospital', 31.5280, 74.3480, { tier: 'General', sector: 'Private', beds: 100 }],
  ['Ittefaq Hospital', 31.4890, 74.3245, { tier: 'Teaching', sector: 'Trust', beds: 350 }],
  ['Jinnah Burn & Reconstructive Centre', 31.4830, 74.2990, { tier: 'Specialist', sector: 'Public', beds: 120 }],
  ['INMOL Cancer Hospital', 31.4910, 74.3130, { tier: 'Specialist', sector: 'Public', beds: 150 }],
  ['Mian Munshi Hospital', 31.5890, 74.3015, { tier: 'General', sector: 'Public', beds: 200 }],
  ['Kot Khawaja Saeed Hospital', 31.5955, 74.3190, { tier: 'Teaching', sector: 'Public', beds: 300 }],
  ['Social Security Hospital', 31.5115, 74.2580, { tier: 'General', sector: 'Public', beds: 300 }],
  ['CMH Lahore', 31.5155, 74.3885, { tier: 'Tertiary', sector: 'Military', beds: 800 }],
  ['Bahria International Hospital', 31.3620, 74.1890, { tier: 'General', sector: 'Private', beds: 150 }],
  ['Rashid Latif Hospital', 31.4455, 74.3215, { tier: 'Teaching', sector: 'Private', beds: 300 }],
  ['Farooq Hospital Westwood', 31.4610, 74.2430, { tier: 'General', sector: 'Private', beds: 110 }],
  ['Mid City Hospital', 31.5560, 74.3350, { tier: 'General', sector: 'Private', beds: 130 }],
  ['Masood Hospital', 31.5190, 74.3430, { tier: 'General', sector: 'Private', beds: 90 }],
  ['Hijaz Hospital', 31.5060, 74.2520, { tier: 'General', sector: 'Trust', beds: 160 }],
  ['Ghurki Trust Teaching Hospital', 31.5880, 74.4350, { tier: 'Teaching', sector: 'Trust', beds: 750 }],
  ['Lady Willingdon Hospital', 31.5760, 74.3130, { tier: 'Specialist', sector: 'Public', beds: 350 }],
  ['Lady Aitchison Hospital', 31.5735, 74.3085, { tier: 'Specialist', sector: 'Public', beds: 250 }],
  ['Gulab Devi Chest Hospital', 31.5075, 74.3315, { tier: 'Specialist', sector: 'Trust', beds: 1800 }],
  ['Akhtar Saeed Trust Hospital', 31.3700, 74.1950, { tier: 'Teaching', sector: 'Trust', beds: 400 }],
  ['Combined Military Hospital Annexe', 31.5230, 74.3960, { tier: 'General', sector: 'Military', beds: 200 }],
];

/* ------------------------- fast food ------------------------- */

const FASTFOOD: Row[] = [
  ['MM Alam Road cluster', 31.5155, 74.3505, { outlets: 14 }],
  ['Liberty Market', 31.5110, 74.3440, { outlets: 9 }],
  ['Fortress Stadium', 31.5245, 74.3780, { outlets: 11 }],
  ['Packages Mall', 31.4705, 74.3865, { outlets: 18 }],
  ['Emporium Mall', 31.4690, 74.2645, { outlets: 16 }],
  ['DHA Y-Block Commercial', 31.4745, 74.4135, { outlets: 12 }],
  ['Johar Town Shaukat Ali Road', 31.4725, 74.2890, { outlets: 10 }],
  ['Model Town Link Road', 31.4855, 74.3290, { outlets: 7 }],
  ['Township Kashmir Block', 31.4590, 74.3135, { outlets: 6 }],
  ['Iqbal Town Karim Block', 31.5080, 74.2755, { outlets: 8 }],
  ['Faisal Town Akbar Chowk', 31.4815, 74.3115, { outlets: 7 }],
  ['Wapda Town Roundabout', 31.4360, 74.2545, { outlets: 6 }],
  ['Bahria Town Commercial', 31.3650, 74.1830, { outlets: 9 }],
  ['Mall Road / Anarkali', 31.5635, 74.3180, { outlets: 8 }],
  ['Shadman Market', 31.5355, 74.3105, { outlets: 5 }],
  ['Barkat Market Garden Town', 31.5035, 74.3220, { outlets: 9 }],
  ['Cavalry Ground', 31.5035, 74.3745, { outlets: 7 }],
  ['Airport Road Strip', 31.5050, 74.4030, { outlets: 5 }],
  ['Harbanspura Ring Road', 31.5760, 74.4250, { outlets: 4 }],
  ['Ravi Road', 31.5870, 74.3080, { outlets: 4 }],
  ['Shahdara Chowk', 31.6080, 74.2960, { outlets: 3 }],
  ['Thokar Niaz Baig', 31.4680, 74.2290, { outlets: 6 }],
  ['Raiwind Road Adda Plot', 31.4300, 74.2650, { outlets: 4 }],
  ['Valencia Town', 31.4190, 74.2350, { outlets: 5 }],
  ['Askari 10', 31.4950, 74.4200, { outlets: 4 }],
  ['Gulberg Main Market', 31.5195, 74.3410, { outlets: 8 }],
  ['Wahdat Road', 31.5090, 74.2990, { outlets: 5 }],
  ['Samanabad Mor', 31.5370, 74.2880, { outlets: 5 }],
];

/* ------------------------- roads ------------------------- */

type RoadDef = [name: string, cls: string, coords: [number, number][]];

const ROADS: RoadDef[] = [
  ['Ferozepur Road', 'primary', [
    [74.3215, 31.5540], [74.3215, 31.5390], [74.3280, 31.5290], [74.3330, 31.5085],
    [74.3390, 31.4650], [74.3520, 31.4380], [74.3700, 31.4100]]],
  ['Canal Bank Road', 'primary', [
    [74.2300, 31.4660], [74.2730, 31.4760], [74.2890, 31.4830], [74.3010, 31.4930],
    [74.3140, 31.5020], [74.3330, 31.5085], [74.3580, 31.5240], [74.4000, 31.5610], [74.4280, 31.5760]]],
  ['Multan Road', 'primary', [
    [74.3010, 31.5555], [74.2880, 31.5370], [74.2560, 31.5090], [74.2300, 31.4680], [74.1450, 31.3850]]],
  ['Jail Road', 'secondary', [
    [74.3280, 31.5290], [74.3275, 31.5375], [74.3300, 31.5455], [74.3345, 31.5530]]],
  ['The Mall', 'secondary', [
    [74.3280, 31.5590], [74.3195, 31.5670], [74.3130, 31.5705], [74.3085, 31.5720]]],
  ['Lahore Ring Road', 'motorway', [
    [74.2690, 31.5900], [74.2370, 31.5500], [74.2290, 31.4900], [74.2700, 31.4400],
    [74.3400, 31.4200], [74.4100, 31.4350], [74.4500, 31.4800], [74.4600, 31.5300],
    [74.4400, 31.5800], [74.3900, 31.6050]]],
  ['Grand Trunk Road', 'trunk', [
    [74.2970, 31.6090], [74.3030, 31.5950], [74.3140, 31.5880], [74.3810, 31.5880],
    [74.4350, 31.5890], [74.5730, 31.6040]]],
  ['Raiwind Road', 'primary', [
    [74.2300, 31.4670], [74.2200, 31.4330], [74.2050, 31.3900], [74.1800, 31.3300]]],
  ['Bedian Road', 'secondary', [
    [74.4300, 31.4700], [74.4700, 31.4300], [74.5100, 31.3900]]],
  ['Airport / Walton Road', 'secondary', [
    [74.3700, 31.5000], [74.3900, 31.4930], [74.4080, 31.5210]]],
  ['Wahdat Road', 'secondary', [
    [74.2910, 31.5230], [74.2990, 31.5090], [74.3080, 31.4960]]],
  ['Maulana Shaukat Ali Road', 'secondary', [
    [74.2660, 31.4720], [74.2900, 31.4760], [74.3060, 31.4800]]],
  ['Gulberg Main Boulevard', 'primary', [
    [74.3330, 31.5085], [74.3430, 31.5165], [74.3530, 31.5250], [74.3610, 31.5320]]],
  ['Defence Road', 'secondary', [
    [74.2900, 31.4560], [74.3250, 31.4420]]],
  ['College Road Township', 'residential', [
    [74.3000, 31.4650], [74.3180, 31.4720]]],
  ['Allama Iqbal Road', 'secondary', [
    [74.3350, 31.5700], [74.3480, 31.5760]]],
  ['Ravi Road', 'primary', [
    [74.3140, 31.5880], [74.3080, 31.5870], [74.3015, 31.5890]]],
  ['Jinnah Avenue DHA', 'secondary', [
    [74.4050, 31.4760], [74.4135, 31.4745], [74.4300, 31.4700]]],
  ['Barki Road', 'secondary', [
    [74.4000, 31.5150], [74.4500, 31.5050], [74.5000, 31.4950]]],
  ['Sagian Road', 'secondary', [
    [74.2810, 31.6030], [74.3100, 31.6100], [74.3500, 31.6050]]],
];

/* ------------------------- boundaries ------------------------- */

const DISTRICT: [number, number][] = [
  [74.1400, 31.3400], [74.2200, 31.3200], [74.3200, 31.3300], [74.4200, 31.3700],
  [74.5200, 31.4200], [74.5900, 31.4900], [74.6050, 31.5700], [74.5700, 31.6300],
  [74.4800, 31.6600], [74.3700, 31.6550], [74.2700, 31.6300], [74.1900, 31.5700],
  [74.1500, 31.4900], [74.1400, 31.3400],
];

/** Schematic analysis zones — NOT official administrative boundaries. */
const ZONES: [string, [number, number][]][] = [
  ['Zone A — City Centre', [[74.2900, 31.5400], [74.3500, 31.5400], [74.3500, 31.6000], [74.2900, 31.6000], [74.2900, 31.5400]]],
  ['Zone B — Gulberg / Cantt', [[74.3500, 31.4900], [74.4300, 31.4900], [74.4300, 31.5600], [74.3500, 31.5600], [74.3500, 31.4900]]],
  ['Zone C — Johar / Iqbal Town', [[74.2400, 31.4500], [74.3200, 31.4500], [74.3200, 31.5300], [74.2400, 31.5300], [74.2400, 31.4500]]],
  ['Zone D — DHA / East', [[74.4300, 31.4200], [74.5200, 31.4200], [74.5200, 31.5100], [74.4300, 31.5100], [74.4300, 31.4200]]],
  ['Zone E — South / Raiwind', [[74.1700, 31.3400], [74.3000, 31.3400], [74.3000, 31.4500], [74.1700, 31.4500], [74.1700, 31.3400]]],
  ['Zone F — North / Shahdara', [[74.2600, 31.5900], [74.4000, 31.5900], [74.4000, 31.6500], [74.2600, 31.6500], [74.2600, 31.5900]]],
];


/* ------------------- synthetic street grid ------------------- */

/** Ray-casting point-in-ring test, so the grid can be clipped to the district. */
function inRing(pt: [number, number], ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const hit = yi > pt[1] !== yj > pt[1] &&
      pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

/** Deterministic pseudo-random in [-1, 1], so the demo looks the same every run. */
function wobble(i: number, j: number): number {
  const n = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
  return (n - Math.floor(n)) * 2 - 1;
}

/**
 * A secondary/residential street grid across the built-up area.
 *
 * Entirely synthetic — it exists so the routing engine has a network dense
 * enough to produce realistic service areas in the demo. It is not Lahore's
 * real street layout.
 */
function streetGrid(): Feature[] {
  const out: Feature[] = [];
  const minLon = 74.165, maxLon = 74.535;
  const minLat = 31.355, maxLat = 31.655;
  const stepLon = 0.0072;  // ≈ 685 m
  const stepLat = 0.0064;  // ≈ 710 m
  const jitter = 0.0011;

  const cols = Math.floor((maxLon - minLon) / stepLon);
  const rows = Math.floor((maxLat - minLat) / stepLat);

  const node = (i: number, j: number): [number, number] => [
    minLon + i * stepLon + wobble(i, j) * jitter,
    minLat + j * stepLat + wobble(j, i) * jitter,
  ];

  const keep = (a: [number, number], b: [number, number]): boolean => {
    const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    return inRing(mid, DISTRICT);
  };

  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i < cols; i++) {
      const a = node(i, j);
      const b = node(i + 1, j);
      if (keep(a, b)) {
        out.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [a, b] },
          properties: { name: `E-W ${j}-${i}`, highway: j % 4 === 0 ? 'tertiary' : 'residential', synthetic: true },
        } as Feature);
      }
    }
  }
  for (let i = 0; i <= cols; i++) {
    for (let j = 0; j < rows; j++) {
      const a = node(i, j);
      const b = node(i, j + 1);
      if (keep(a, b)) {
        out.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [a, b] },
          properties: { name: `N-S ${i}-${j}`, highway: i % 4 === 0 ? 'tertiary' : 'residential', synthetic: true },
        } as Feature);
      }
    }
  }
  return out;
}

/** Insert intermediate vertices so long arterial spans can meet the lattice. */
function densify(coords: [number, number][], stepDeg = 0.004): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const [x1, y1] = coords[i];
    const [x2, y2] = coords[i + 1];
    const span = Math.hypot(x2 - x1, y2 - y1);
    const n = Math.max(1, Math.ceil(span / stepDeg));
    for (let k = 0; k < n; k++) {
      out.push([x1 + ((x2 - x1) * k) / n, y1 + ((y2 - y1) * k) / n]);
    }
  }
  out.push(coords[coords.length - 1]);
  return out;
}

/** Move a coordinate onto the nearest lattice node when it is close enough. */
function snapToLattice(p: [number, number]): [number, number] {
  const minLon = 74.165, minLat = 31.355;
  const stepLon = 0.0072, stepLat = 0.0064;
  const jitter = 0.0011;

  const i = Math.round((p[0] - minLon) / stepLon);
  const j = Math.round((p[1] - minLat) / stepLat);
  const node: [number, number] = [
    minLon + i * stepLon + wobble(i, j) * jitter,
    minLat + j * stepLat + wobble(j, i) * jitter,
  ];
  const away = Math.hypot(node[0] - p[0], node[1] - p[1]);
  return away < stepLon * 0.5 ? node : p;
}

/* ------------------------- builder ------------------------- */

export interface DemoLayer {
  name: string;
  data: FeatureCollection;
  style?: Record<string, unknown>;
  visible?: boolean;
}

export function demoLayers(): DemoLayer[] {
  const base = { source: 'DUMMY DEMO DATA — approximate, not surveyed' };

  const hospitals = collection(HOSPITALS.map((r) => point(r, { ...base, category: 'Hospital' })));
  const food = collection(FASTFOOD.map((r) => point(r, { ...base, category: 'Fast food cluster' })));

  // Arterial vertices rarely coincide with lattice nodes, which would leave the
  // two sets of roads as separate components that cannot route between them.
  // Snapping each arterial vertex onto a nearby lattice node stitches them.
  const arterials = ROADS.map(([name, cls, coords]) => ({
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: densify(coords).map(snapToLattice) },
    properties: { name, highway: cls, synthetic: false, ...base },
  } as Feature));
  const roads = collection([...arterials, ...streetGrid()]);

  const district = collection([{
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [DISTRICT] },
    properties: { name: 'Lahore study area', ...base },
  } as Feature]);

  const zones = collection(ZONES.map(([name, ring]) => ({
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [ring] },
    properties: { name, note: 'Schematic analysis zone — not an official boundary', ...base },
  } as Feature)));

  // Draw order: the first entry ends up on top. Styles are chosen so the
  // default view reads as a finished map rather than a palette test.
  return [
    {
      name: 'Hospitals (demo)',
      data: hospitals,
      style: { color: '#ffffff', fillColor: '#2f6b1f', weight: 1.6, radius: 4.5, fillOpacity: 1 },
    },
    {
      name: 'Fast food clusters (demo)',
      data: food,
      style: { color: '#ffffff', fillColor: '#d97706', weight: 1.2, radius: 3.4, fillOpacity: 1 },
      visible: false,
    },
    {
      name: 'Road network (demo)',
      data: roads,
      style: { color: '#2563eb', weight: 1.3, opacity: 0.85, fillOpacity: 0 },
    },
    {
      name: 'Analysis zones (demo)',
      data: zones,
      style: { color: '#4b5563', weight: 1.2, fillOpacity: 0, dashArray: '5 3' },
      visible: false,
    },
    {
      name: 'Study area (demo)',
      data: district,
      style: { color: '#1f2937', weight: 1.8, fillColor: '#ffffff', fillOpacity: 0.04, dashArray: '7 4' },
    },
  ];
}
