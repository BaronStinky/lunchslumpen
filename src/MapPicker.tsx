import { useState } from 'react';
import { Circle, MapContainer, Marker, TileLayer, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
// Leaflets standardikon räknar ut sökvägen från CSS-filen, vilket går sönder i Vite.
// Bilderna importeras därför som moduler och ikonen anges uttryckligen.
import iconUrl from 'leaflet/dist/images/marker-icon.png';
import iconRetinaUrl from 'leaflet/dist/images/marker-icon-2x.png';
import shadowUrl from 'leaflet/dist/images/marker-shadow.png';
import type { LatLon } from './storage';

const markerIcon = L.icon({
  iconUrl,
  iconRetinaUrl,
  shadowUrl,
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  shadowSize: [41, 41],
});

function zoomFor(radius: number): number {
  if (radius <= 500) return 16;
  if (radius <= 1000) return 15;
  return 14;
}

/** Karta i helskärm där man väljer sökplats genom att dra nålen eller trycka på kartan. */
export default function MapPicker({
  start,
  radius,
  onConfirm,
  onCancel,
}: {
  start: LatLon;
  radius: number;
  onConfirm: (location: LatLon) => void;
  onCancel: () => void;
}) {
  const [pos, setPos] = useState<LatLon>(start);
  const center: [number, number] = [pos.lat, pos.lon];

  return (
    <div className="map-overlay" role="dialog" aria-label="Välj sökplats">
      <MapContainer
        className="map"
        center={[start.lat, start.lon]}
        zoom={zoomFor(radius)}
        touchZoom
        scrollWheelZoom
      >
        <TileLayer
          url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution="© OpenStreetMap contributors"
          maxZoom={19}
        />
        <ClickToMove onMove={setPos} />
        <Circle center={center} radius={radius} pathOptions={{ color: '#c8412a', weight: 3 }} />
        <Marker
          position={center}
          icon={markerIcon}
          draggable
          eventHandlers={{
            dragend: (e) => {
              const { lat, lng } = (e.target as L.Marker).getLatLng();
              setPos({ lat, lon: lng });
            },
          }}
        />
      </MapContainer>
      <div className="map-bar">
        <p className="muted small">Dra nålen eller tryck på kartan. Cirkeln visar {radius} m.</p>
        <div className="button-row">
          <button className="btn primary" onClick={() => onConfirm(pos)}>
            Använd den här platsen
          </button>
          <button className="btn" onClick={onCancel}>
            Avbryt
          </button>
        </div>
      </div>
    </div>
  );
}

function ClickToMove({ onMove }: { onMove: (p: LatLon) => void }) {
  useMapEvents({
    click: (e) => onMove({ lat: e.latlng.lat, lon: e.latlng.lng }),
  });
  return null;
}
