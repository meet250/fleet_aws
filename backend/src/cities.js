// Interstate hubs: [lat, lng]. Shared with the frontend via GET /cities.
export const CITIES = {
  Chicago: [41.88, -87.63], Dallas: [32.78, -96.8], Atlanta: [33.75, -84.39],
  Denver: [39.74, -104.99], Seattle: [47.61, -122.33], 'Los Angeles': [34.05, -118.24],
  'New York': [40.71, -74.0], Miami: [25.76, -80.19], Phoenix: [33.45, -112.07],
  Boston: [42.36, -71.06], Houston: [29.76, -95.37], 'Kansas City': [39.1, -94.58],
};
export function km([la1, lo1], [la2, lo2]) {
  const r = (d) => (d * Math.PI) / 180, a =
    Math.sin(r(la2 - la1) / 2) ** 2 +
    Math.cos(r(la1)) * Math.cos(r(la2)) * Math.sin(r(lo2 - lo1) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}
