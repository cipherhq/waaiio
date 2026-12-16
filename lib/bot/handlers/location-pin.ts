/**
 * Text the webhook passes for a location pin; the coordinates travel separately. Its own module so that checkout
 * flows can use it without loading the directory search (and its location resolver).
 */
export const LOCATION_PIN_TEXT = '[Location]';
