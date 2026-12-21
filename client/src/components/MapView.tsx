import { useEffect, useRef, useState } from 'react';
import { importLibrary, setOptions } from '@googlemaps/js-api-loader';
import type { ActiveTrip, DraftPreviewPayload } from '../api';

const ST_JOHNS_CENTER: google.maps.LatLngLiteral = {
  lat: 47.5615,
  lng: -52.7126,
};

export interface MapMarkerPoint {
  lat: number;
  lng: number;
  label: string;
}

interface MapViewProps {
  preview: DraftPreviewPayload | null;
  activeTrip: ActiveTrip | null;
  draftOrigin?: MapMarkerPoint | null;
  draftStops?: MapMarkerPoint[];
  draftDestination?: MapMarkerPoint | null;
}

interface LoadedGoogleMaps {
  mapsLib: google.maps.MapsLibrary;
  geometryLib: google.maps.GeometryLibrary;
}

// Module-level singleton so setOptions + importLibrary execute at most once
let googleMapsPromise: Promise<LoadedGoogleMaps> | null = null;

function loadGoogleMapsOnce(apiKey: string): Promise<LoadedGoogleMaps> {
  if (!googleMapsPromise) {
    setOptions({ key: apiKey, v: 'weekly' });
    googleMapsPromise = Promise.all([
      importLibrary('maps'),
      importLibrary('geometry'),
    ])
      .then(([mapsLib, geometryLib]) => ({ mapsLib, geometryLib }))
      .catch((err) => {
        googleMapsPromise = null;
        throw err;
      });
  }
  return googleMapsPromise;
}

interface ResolvedDisplayRoute {
  source: 'preview' | 'active' | 'draft' | 'idle';
  providerMode?: string;
  encodedPolyline: string | null;
  origin: MapMarkerPoint | null;
  stops: MapMarkerPoint[];
  destination: MapMarkerPoint | null;
}

function resolveDisplayRoute(props: MapViewProps): ResolvedDisplayRoute {
  if (props.preview) {
    return {
      source: 'preview',
      providerMode: props.preview.providerMode,
      encodedPolyline: props.preview.encodedPolyline || null,
      origin: {
        lat: props.preview.origin.lat,
        lng: props.preview.origin.lng,
        label: props.preview.origin.label,
      },
      stops: props.preview.stops.map((s) => ({
        lat: s.lat,
        lng: s.lng,
        label: s.label,
      })),
      destination: {
        lat: props.preview.destination.lat,
        lng: props.preview.destination.lng,
        label: props.preview.destination.label,
      },
    };
  }

  if (props.activeTrip) {
    return {
      source: 'active',
      providerMode: props.activeTrip.providerMode,
      encodedPolyline: props.activeTrip.encodedPolyline || null,
      origin: {
        lat: props.activeTrip.origin.lat,
        lng: props.activeTrip.origin.lng,
        label: props.activeTrip.origin.label,
      },
      stops: props.activeTrip.stops.map((s) => ({
        lat: s.lat,
        lng: s.lng,
        label: s.label,
      })),
      destination: {
        lat: props.activeTrip.destination.lat,
        lng: props.activeTrip.destination.lng,
        label: props.activeTrip.destination.label,
      },
    };
  }

  const hasDraftPoints = Boolean(
    props.draftOrigin || (props.draftStops && props.draftStops.length > 0) || props.draftDestination
  );

  if (hasDraftPoints) {
    return {
      source: 'draft',
      encodedPolyline: null,
      origin: props.draftOrigin ?? null,
      stops: props.draftStops ?? [],
      destination: props.draftDestination ?? null,
    };
  }

  return {
    source: 'idle',
    encodedPolyline: null,
    origin: null,
    stops: [],
    destination: null,
  };
}

export function MapView(props: MapViewProps) {
  const apiKey = (import.meta.env.VITE_GOOGLE_MAPS_JS_KEY || '').trim();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const polylineRef = useRef<google.maps.Polyline | null>(null);
  const markersRef = useRef<google.maps.Marker[]>([]);

  const [status, setStatus] = useState<'loading' | 'ready' | 'fallback'>(
    apiKey ? 'loading' : 'fallback'
  );
  const [fallbackReason, setFallbackReason] = useState<string>(
    apiKey
      ? ''
      : 'VITE_GOOGLE_MAPS_JS_KEY is not configured. Map visualization is running in fallback status mode.'
  );

  const display = resolveDisplayRoute(props);

  // Initialize Google Maps once
  useEffect(() => {
    if (!apiKey) {
      setStatus('fallback');
      setFallbackReason(
        'VITE_GOOGLE_MAPS_JS_KEY is not configured. Route planning and trip confirmation remain fully functional.'
      );
      return;
    }

    let cancelled = false;

    const win = window as Window & { gm_authFailure?: () => void };
    const previousAuthFailure = win.gm_authFailure;
    win.gm_authFailure = () => {
      if (!cancelled) {
        setStatus('fallback');
        setFallbackReason(
          'Google Maps rejected the browser API key or referrer restriction. Showing route status fallback.'
        );
      }
      if (typeof previousAuthFailure === 'function') {
        previousAuthFailure();
      }
    };

    loadGoogleMapsOnce(apiKey)
      .then(({ mapsLib }) => {
        if (cancelled || !containerRef.current) return;
        if (!mapRef.current) {
          mapRef.current = new mapsLib.Map(containerRef.current, {
            center: ST_JOHNS_CENTER,
            zoom: 12,
            mapTypeControl: false,
            streetViewControl: false,
            fullscreenControl: true,
          });
        }
        setStatus('ready');
      })
      .catch(() => {
        if (!cancelled) {
          setStatus('fallback');
          setFallbackReason(
            'Could not load Google Maps JavaScript API. Check network connectivity or API key configuration.'
          );
        }
      });

    return () => {
      cancelled = true;
      win.gm_authFailure = previousAuthFailure;
    };
  }, [apiKey]);

  // Render polyline + markers whenever route data or map readiness changes
  useEffect(() => {
    if (status !== 'ready' || !mapRef.current || typeof google === 'undefined') {
      return;
    }

    const map = mapRef.current;

    // Clear previous overlays
    if (polylineRef.current) {
      polylineRef.current.setMap(null);
      polylineRef.current = null;
    }
    for (const marker of markersRef.current) {
      marker.setMap(null);
    }
    markersRef.current = [];

    const bounds = new google.maps.LatLngBounds();
    let pointCount = 0;

    // Decode and render route polyline
    if (display.encodedPolyline && google.maps.geometry?.encoding) {
      try {
        const path = google.maps.geometry.encoding.decodePath(display.encodedPolyline);
        if (path.length > 0) {
          const isPreview = display.source === 'preview';
          polylineRef.current = new google.maps.Polyline({
            path,
            geodesic: true,
            strokeColor: isPreview ? '#2563eb' : '#0f766e',
            strokeOpacity: 0.9,
            strokeWeight: 5,
            map,
          });
          for (const latLng of path) {
            bounds.extend(latLng);
            pointCount += 1;
          }
        }
      } catch {
        // Ignore malformed polyline and still draw markers
      }
    }

    const addMarker = (point: MapMarkerPoint, badgeText: string, titlePrefix: string) => {
      const position = { lat: point.lat, lng: point.lng };
      const marker = new google.maps.Marker({
        position,
        map,
        title: `${titlePrefix}: ${point.label}`,
        label: {
          text: badgeText,
          color: '#ffffff',
          fontWeight: '700',
          fontSize: '12px',
        },
      });
      markersRef.current.push(marker);
      bounds.extend(position);
      pointCount += 1;
    };

    if (display.origin) {
      addMarker(display.origin, 'O', 'Origin');
    }

    display.stops.forEach((stop, index) => {
      addMarker(stop, String(index + 1), `Stop ${index + 1}`);
    });

    if (display.destination) {
      addMarker(display.destination, 'D', 'Destination');
    }

    if (pointCount > 1) {
      map.fitBounds(bounds, 56);
    } else if (pointCount === 1) {
      map.setCenter(bounds.getCenter());
      map.setZoom(14);
    } else {
      map.setCenter(ST_JOHNS_CENTER);
      map.setZoom(12);
    }
  }, [
    status,
    display.source,
    display.encodedPolyline,
    display.origin?.lat,
    display.origin?.lng,
    display.origin?.label,
    display.destination?.lat,
    display.destination?.lng,
    display.destination?.label,
    JSON.stringify(display.stops),
  ]);

  if (status === 'fallback') {
    return (
      <div className="map-fallback" role="region" aria-label="Map status fallback">
        <div className="map-fallback-card">
          <div className="map-fallback-header">
            <span className="badge badge-warn">Map Fallback</span>
            {display.providerMode && (
              <span className={`badge ${display.providerMode === 'live' ? 'badge-live' : 'badge-fixture'}`}>
                {display.providerMode.toUpperCase()}
              </span>
            )}
          </div>
          <h2>Interactive Map Unavailable</h2>
          <p className="muted">{fallbackReason}</p>
          <p className="muted small">Default center: St. John&apos;s, NL (47.5615, -52.7126)</p>

          <div className="map-fallback-summary">
            <div className="map-fallback-row">
              <strong>View State:</strong>
              <span>
                {display.source === 'preview'
                  ? 'Route Preview'
                  : display.source === 'active'
                    ? 'Active Trip'
                    : display.source === 'draft'
                      ? 'Draft Selection'
                      : 'Idle'}
              </span>
            </div>
            <div className="map-fallback-row">
              <strong>Origin (O):</strong>
              <span>{display.origin ? display.origin.label : 'Not set'}</span>
            </div>
            <div className="map-fallback-row">
              <strong>Stops:</strong>
              <span>
                {display.stops.length > 0
                  ? display.stops.map((s, i) => `${i + 1}. ${s.label}`).join(' -> ')
                  : 'None'}
              </span>
            </div>
            <div className="map-fallback-row">
              <strong>Destination (D):</strong>
              <span>{display.destination ? display.destination.label : 'Not set'}</span>
            </div>
            <div className="map-fallback-row">
              <strong>Route Polyline:</strong>
              <span>{display.encodedPolyline ? 'Encoded route available' : 'None yet'}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="map-wrapper">
      {status === 'loading' && (
        <div className="map-loading-overlay">Loading Google Maps (St. John&apos;s, NL)...</div>
      )}
      {display.source !== 'idle' && (
        <div className="map-overlay-chip">
          <span>
            {display.source === 'preview'
              ? 'Showing Route Preview'
              : display.source === 'active'
                ? 'Showing Active Trip'
                : 'Showing Selected Waypoints'}
          </span>
          {display.providerMode && (
            <span className={`badge ${display.providerMode === 'live' ? 'badge-live' : 'badge-fixture'}`}>
              {display.providerMode.toUpperCase()}
            </span>
          )}
        </div>
      )}
      <div ref={containerRef} className="map-canvas" />
    </div>
  );
}
