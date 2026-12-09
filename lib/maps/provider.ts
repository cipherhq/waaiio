/**
 * Server-only maps service for Waaiio Delivery (requirements r3.1 WD-S6, CTO X2 = Google).
 *
 * Fail closed: with no GOOGLE_MAPS_SERVER_KEY there is no provider, no network call and no quote (WD-F12).
 * Turning the key and Google billing on is the Owner's decision at gate G-PILOT. The key is read only on the
 * server and never has a NEXT_PUBLIC_ prefix (AT-1d).
 *
 * Logging rule (WD-S17): never log full coordinates, addresses or place ids.
 */
import { createGoogleMapsProvider } from './google';

export interface LatLng { lat: number; lng: number }

export interface GeocodeResult extends LatLng {
  formattedAddress: string;
  /** ISO 3166-1 alpha-2, upper case; null when Google gave none. */
  countryCode: string | null;
  placeId: string | null;
}

/** Why a maps call gave no answer. Every one of them means "not offered", never a default price. */
export type MapsFailure = 'not_configured' | 'timeout' | 'provider_error' | 'not_found' | 'no_route';

export type MapsResult<T> = { ok: true; value: T } | { ok: false; reason: MapsFailure };

export interface MapsProvider {
  readonly name: 'google';
  geocodePlace(placeId: string): Promise<MapsResult<GeocodeResult>>;
  geocodeAddress(text: string, countryCode: string): Promise<MapsResult<GeocodeResult>>;
  /** Driving distance in metres (no traffic; Routes API Essentials). */
  roadDistanceMetres(from: LatLng, to: LatLng): Promise<MapsResult<number>>;
}

/** A typed drop-off address: the top match and whether it is street-level (WD-F13). */
export interface DropoffGeocode extends GeocodeResult {
  /** false = ambiguous or not street-level: the customer is asked for a pin instead (W-D4). */
  precise: boolean;
}

/** The area searched first for a typed address (the city's service area). */
export interface SearchArea { centre: LatLng; radiusKm: number }

/** Checkout calls (PR-2): typed address biased to the city, and the address of a location pin. */
export interface CheckoutMapsProvider extends MapsProvider {
  geocodeDropoff(text: string, countryCode: string, area: SearchArea): Promise<MapsResult<DropoffGeocode>>;
  reverseGeocode(point: LatLng): Promise<MapsResult<GeocodeResult>>;
}

/** The configured checkout provider, or null (no key → nothing is called). */
export function getCheckoutMapsProvider(env: NodeJS.ProcessEnv = process.env): CheckoutMapsProvider | null {
  const key = env.GOOGLE_MAPS_SERVER_KEY?.trim();
  if (!key) return null;
  return createGoogleMapsProvider(key);
}

/** The configured provider, or null (no key → nothing is called). */
export function getMapsProvider(env: NodeJS.ProcessEnv = process.env): MapsProvider | null {
  const key = env.GOOGLE_MAPS_SERVER_KEY?.trim();
  if (!key) return null;
  return createGoogleMapsProvider(key);
}
