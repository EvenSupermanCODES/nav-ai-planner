export interface LatLng {
  lat: number;
  lng: number;
}

export const MAX_GPS_ACCURACY_M = 150;
export const OFF_ROUTE_THRESHOLD_M = 75;

const EARTH_RADIUS_M = 6_371_000;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceM(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function decodePolyline(encoded: string): LatLng[] {
  if (!encoded) return [];
  const points: LatLng[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let b = 0;
    let shift = 0;
    let result = 0;
    do {
      if (index >= encoded.length) return points;
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dLat = (result & 1) !== 0 ? ~(result >>> 1) : result >>> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      if (index >= encoded.length) return points;
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dLng = (result & 1) !== 0 ? ~(result >>> 1) : result >>> 1;
    lng += dLng;

    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }

  return points;
}

export function computeDistanceFromRouteM(
  current: LatLng,
  encodedPolyline: string | null,
  fallbackPoints: LatLng[]
): number {
  const polylinePoints = encodedPolyline ? decodePolyline(encodedPolyline) : [];
  const referencePoints = polylinePoints.length > 0 ? polylinePoints : fallbackPoints;

  if (referencePoints.length === 0) {
    return 0;
  }

  let minDistance = Infinity;
  for (const point of referencePoints) {
    const dist = haversineDistanceM(current, point);
    if (dist < minDistance) {
      minDistance = dist;
    }
  }
  return minDistance;
}
